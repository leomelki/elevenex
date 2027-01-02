//! The record of work handed from one conversation to another.
//!
//! A row is one assignment and what is owed back for it. Its outcome is owed to
//! the caller from the moment `settled_at` is set until `reported_at` is. Both
//! are written in the transaction of the event itself, so an outcome is told
//! once or, if a crash comes first, still owed.

use crate::{
    Envelope, Update,
    envelope::{Outcome as Told, UPDATES},
    prompt::{self, Request},
};
use base::{Error, Millis, SessionId, clip};
use rustc_hash::FxHashSet;
use store::{Connection, OptionalExtension, Outcome, Transaction, params};

/// Kept of a final reply. Read the conversation for the rest.
pub(crate) const RESULT_BYTES: usize = 16_000;
/// Shared by all replies in one message.
const NEWS_BYTES: usize = 8_000;
/// A lead gets this much of each, so that it does not have to read the conversation,
const LEAD_REPLY: usize = 6_000;
/// and this much of all together.
const LEAD_NEWS: usize = 48_000;
/// What the plan says of a worker that ended, was reminded and ended again.
const NOT_HANDED_IN: &str = "Stopped without handing in";
/// What the engine writes on work that it cut off itself by stopping.
pub(crate) const LOST: &str = "Elevenex stopped while this was in progress.";
pub(crate) const DOUBT: &str = "Elevenex stopped before the agent confirmed this message.";
/// A lead can go on meanwhile, and only the person can answer.
const ASKS: &str = "It waits for the person, who was asked on the Desk. You cannot decide it. Go on with what does not need it, or end your turn. Its result wakes you.";
/// Assignments one conversation may have outstanding.
const OUTSTANDING: i64 = 64;

pub(crate) fn open(
    db: &Transaction<'_>,
    child: SessionId,
    prompt: &str,
    request: &Request,
) -> Outcome<()> {
    let caller = request.caller.get();
    let owed: i64 = db
        .prepare_cached(
            "SELECT count(*) FROM delegation WHERE caller_id = ?1 AND reported_at IS NULL",
        )?
        .query_row([caller], |row| row.get(0))?;
    if owed >= OUTSTANDING {
        return Err(Error::conflict(
            "Too much delegated work is outstanding. Collect results before assigning more.",
        )
        .code("too-many-assignments")
        .into());
    }
    db.prepare_cached(
        "INSERT INTO delegation (child_id, caller_id, request_id, digest, prompt_id, assignment,
                                 notify, state, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, 'starting', ?7)",
    )?
    .execute(params![
        child.get(),
        caller,
        request.id,
        request.digest,
        prompt,
        clip(&request.text, 1000).text,
        Millis::now().0,
    ])?;
    Ok(())
}

/// One piece of delegated work and what became of it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Assignment {
    pub id: i64,
    pub child: SessionId,
    /// `None` once the caller is deleted.
    pub caller: Option<SessionId>,
    pub prompt: String,
    /// The beginning of what was asked.
    pub text: String,
    /// `None` until the child has the assignment and is finished with it.
    pub outcome: Option<Told>,
    /// The child's final reply or why it failed, at most 16 KB, and the
    /// transcript item it is from.
    pub result: Option<String>,
    pub item: Option<String>,
    pub created_at: Millis,
    pub settled_at: Option<Millis>,
    /// When the caller learned of the outcome.
    pub reported_at: Option<Millis>,
}

/// The assignment an earlier call with this request id made. The same id with
/// other inputs is a mistake of the caller.
pub(crate) fn requested(
    db: &Connection,
    caller: SessionId,
    request: &str,
    digest: &str,
) -> Outcome<Option<Assignment>> {
    let found =
        select(db, "WHERE caller_id = ?1 AND request_id = ?2", params![caller.get(), request])?;
    let Some(found) = found.into_iter().next() else { return Ok(None) };
    let same: bool = db
        .prepare_cached("SELECT digest = ?2 FROM delegation WHERE id = ?1")?
        .query_row(params![found.id, digest], |row| row.get(0))?;
    if !same {
        return Err(Error::conflict("This requestId was already used with different inputs.")
            .code("request-conflict")
            .into());
    }
    Ok(Some(found))
}

/// What a child was given, by anyone or by one caller. Newest first, at most 32.
pub(crate) fn assignments(
    db: &Connection,
    child: SessionId,
    caller: Option<SessionId>,
) -> Outcome<Vec<Assignment>> {
    select(
        db,
        "WHERE child_id = ?1 AND (?2 IS NULL OR caller_id = ?2) ORDER BY id DESC LIMIT 32",
        params![child.get(), caller.map(SessionId::get)],
    )
}

fn select(
    db: &Connection,
    filter: &str,
    params: impl store::rusqlite::Params,
) -> Outcome<Vec<Assignment>> {
    let sql = format!(
        "SELECT id, child_id, caller_id, prompt_id, assignment, state, result, result_item,
                created_at, settled_at, reported_at FROM delegation {filter}"
    );
    let read = |row: &store::Row<'_>| {
        let settled_at = row.get::<_, Option<i64>>(9)?.map(Millis);
        Ok(Assignment {
            id: row.get(0)?,
            child: SessionId::from_row(row.get(1)?),
            caller: row.get::<_, Option<i64>>(2)?.map(SessionId::from_row),
            prompt: row.get::<_, Option<String>>(3)?.unwrap_or_default(),
            text: row.get(4)?,
            outcome: settled_at.is_some().then_some(told(&row.get::<_, String>(5)?)),
            result: row.get(6)?,
            item: row.get(7)?,
            created_at: Millis(row.get(8)?),
            settled_at,
            reported_at: row.get::<_, Option<i64>>(10)?.map(Millis),
        })
    };
    Ok(db.prepare_cached(&sql)?.query_map(params, read)?.collect::<Result<_, _>>()?)
}

/// How an assignment came to its end without a word of the agent about it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ended {
    /// For a person, in a line.
    pub why: String,
    /// The agent did not do it. False if the engine stopped and cut it off.
    pub failed: bool,
}

/// Why nothing more comes of what a conversation was given under this request. `None` while it
/// runs or waits, and if somebody stopped it, who says what it does next. All of this is on
/// disk, so the answer is the same after a restart. What is asked and what runs in the
/// background is only known to [`crate::Sessions::is_idle`].
pub fn ended(db: &Connection, child: SessionId, request: &str) -> Outcome<Option<Ended>> {
    // The turn before may have failed, which holds up what waits behind it, this included.
    let read = "SELECT CASE WHEN d.settled_at IS NULL THEN 'failed' ELSE d.state END,
                coalesce(CASE WHEN d.settled_at IS NULL THEN s.completed_error ELSE d.result END, ''),
                s.queue_paused, s.completed_kind
         FROM delegation d JOIN session s ON s.id = d.child_id
         WHERE d.child_id = ?1 AND d.request_id = ?2
           AND (d.settled_at IS NOT NULL OR (d.state = 'starting' AND s.queue_paused = 1
             AND s.completed_kind = 'failed'))
           AND s.running_since IS NULL AND (s.queue_paused = 1 OR NOT EXISTS (
             SELECT 1 FROM prompt p WHERE p.session_id = s.id AND p.body IS NOT NULL
               AND p.state IN ('queued', 'pending')))
         ORDER BY d.id DESC LIMIT 1";
    let row = db
        .prepare_cached(read)?
        .query_row(params![child.get(), request], |row| {
            Ok((
                told(&row.get::<_, String>(0)?),
                row.get::<_, String>(1)?,
                row.get::<_, bool>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })
        .optional()?;
    let Some((outcome, result, paused, turn)) = row else { return Ok(None) };
    let cut_off = turn.as_deref() == Some("interrupted");
    let (why, failed) = match outcome {
        Told::Done if cut_off => (LOST.to_owned(), false),
        // A person who stops a turn pauses what follows it.
        Told::Done if paused => return Ok(None),
        Told::Done => (NOT_HANDED_IN.to_owned(), true),
        Told::Failed => {
            let line = result.split_whitespace().collect::<Vec<_>>().join(" ");
            let why = if line.is_empty() { "The agent failed." } else { clip(&line, 400).text };
            (why.to_owned(), ![LOST, DOUBT].contains(&&*result))
        }
        Told::Cancelled | Told::Decision => return Ok(None),
    };
    Ok(Some(Ended { why, failed }))
}

/// The agent has the assignment.
pub(crate) fn begin(db: &Transaction<'_>, child: SessionId, prompt: &str) -> Outcome<()> {
    db.prepare_cached(
        "UPDATE delegation SET state = 'running'
         WHERE child_id = ?1 AND prompt_id = ?2 AND state = 'starting'",
    )?
    .execute(params![child.get(), prompt])?;
    Ok(())
}

/// The assignment never reached the agent, or nobody can tell. Returns whom to
/// tell; `knows` caused this and is not told.
pub(crate) fn refuse(
    db: &Transaction<'_>,
    child: SessionId,
    prompt: &str,
    outcome: Told,
    why: &str,
    knows: Option<SessionId>,
) -> Outcome<Vec<SessionId>> {
    let mut statement = db.prepare_cached(
        "UPDATE delegation SET state = ?3, result = ?4, settled_at = ?5,
                reported_at = CASE WHEN caller_id = ?6 THEN ?5 END
         WHERE child_id = ?1 AND prompt_id = ?2 AND state = 'starting' RETURNING caller_id",
    )?;
    let knows = knows.map(SessionId::get);
    let now = Millis::now().0;
    let mut told =
        callers(&mut statement, params![child.get(), prompt, state(outcome), why, now, knows])?;
    told.retain(|caller| Some(caller.get()) != knows);
    Ok(told)
}

/// A failed assignment is tried again and will have a new outcome.
pub(crate) fn retry(db: &Transaction<'_>, child: SessionId, prompt: &str) -> Outcome<()> {
    db.prepare_cached(
        "UPDATE delegation SET state = 'starting', result = NULL, settled_at = NULL,
                reported_at = NULL, reported_in = NULL
         WHERE child_id = ?1 AND prompt_id = ?2 AND state = 'failed'",
    )?
    .execute(params![child.get(), prompt])?;
    Ok(())
}

/// The child is blocked on this decision, or on none any more.
pub(crate) fn block(
    db: &Transaction<'_>,
    child: SessionId,
    ask: Option<&str>,
) -> Outcome<Vec<SessionId>> {
    let mut statement = db.prepare_cached(
        "UPDATE delegation SET state = CASE WHEN ?2 IS NULL THEN 'running' ELSE 'waiting' END,
                ask_id = ?2
         WHERE child_id = ?1 AND state IN ('running', 'waiting') AND ask_id IS NOT ?2
         RETURNING caller_id",
    )?;
    let told = callers(&mut statement, params![child.get(), ask])?;
    Ok(if ask.is_some() { told } else { vec![] })
}

/// What the child said while background work keeps it from being finished.
pub(crate) fn note(
    db: &Transaction<'_>,
    child: SessionId,
    reply: &(String, String),
) -> Outcome<()> {
    db.prepare_cached(
        "UPDATE delegation SET result_item = ?2, result = ?3
         WHERE child_id = ?1 AND state IN ('running', 'waiting')",
    )?
    .execute(params![child.get(), reply.0, kept(&reply.1)])?;
    Ok(())
}

/// The child goes on with this assignment although its end was settled before. The turn that
/// runs, or the one that is about to begin, settles it again.
pub(crate) fn reopen(db: &Transaction<'_>, child: SessionId, request: &str) -> Outcome<()> {
    db.prepare_cached(
        "UPDATE delegation SET state = 'running', settled_at = NULL, reported_at = NULL,
                reported_in = NULL, result = CASE state WHEN 'done' THEN result END
         WHERE child_id = ?1 AND request_id = ?2 AND state IN ('done', 'failed', 'cancelled')",
    )?
    .execute(params![child.get(), request])?;
    Ok(())
}

/// The child is finished with everything it was given. Returns whom to tell;
/// `knows` caused this and is not told.
pub(crate) fn settle(
    db: &Transaction<'_>,
    child: SessionId,
    outcome: Told,
    reply: Option<&(String, String)>,
    knows: Option<SessionId>,
) -> Outcome<Vec<SessionId>> {
    let mut statement = db.prepare_cached(
        "UPDATE delegation SET state = ?2, ask_id = NULL, reported_in = NULL, settled_at = ?5,
                result_item = coalesce(?3, result_item), result = coalesce(?4, result),
                reported_at = CASE WHEN caller_id = ?6 THEN ?5 END
         WHERE child_id = ?1 AND state IN ('running', 'waiting') RETURNING caller_id",
    )?;
    let mut told = callers(
        &mut statement,
        params![
            child.get(),
            state(outcome),
            reply.map(|(item, _)| item).filter(|item| !item.is_empty()),
            reply.map(|(_, text)| kept(text)),
            Millis::now().0,
            knows.map(SessionId::get),
        ],
    )?;
    told.retain(|caller| Some(*caller) != knows);
    Ok(told)
}

/// Collect news for a caller and mark it as told in this prompt. Children in
/// `except` are left out: a call is waiting for them and will return it.
pub(crate) fn news(
    db: &Transaction<'_>,
    caller: SessionId,
    except: &FxHashSet<SessionId>,
    prompt: &str,
) -> Outcome<Option<Envelope>> {
    let leads: bool = db
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM lead_member WHERE session_id = ?1 AND task_id = lead_id)",
        )?
        .query_row([caller.get()], |row| row.get(0))?;
    let mut found: Vec<(Update, Option<String>)> = Vec::new();
    // Assignments of a worker that a later one of the same lead took the place of.
    let mut replaced: Vec<i64> = Vec::new();
    {
        // A worker that goes on with a later assignment has not returned to its lead.
        let mut statement = db.prepare_cached(
            "SELECT d.id, d.child_id, s.name, d.state, d.result, d.ask_id
             FROM delegation d JOIN session s ON s.id = d.child_id
             WHERE d.caller_id = ?1 AND d.reported_at IS NULL AND d.notify = 1
               AND (d.settled_at IS NOT NULL OR (d.ask_id IS NOT NULL AND d.ask_id IS NOT d.ask_told
                 AND NOT (?2 AND d.ask_told IS NOT NULL)))
               AND NOT (?2 AND d.state = 'done' AND s.queue_paused = 0 AND EXISTS (
                 SELECT 1 FROM delegation later WHERE later.child_id = d.child_id
                   AND later.caller_id = d.caller_id AND later.id > d.id AND later.settled_at IS NULL))
             ORDER BY d.id",
        )?;
        let mut rows = statement.query(params![caller.get(), leads])?;
        while let Some(row) = rows.next()? {
            let child = SessionId::from_row(row.get(1)?);
            if except.contains(&child) {
                continue;
            }
            let outcome = told(&row.get::<_, String>(3)?);
            let reply = match outcome {
                // It hears of the first one only: a worker can ask for every command.
                Told::Decision if leads => Some(ASKS.to_owned()),
                Told::Decision => None,
                _ => row.get::<_, Option<String>>(4)?,
            };
            let update = Update {
                session: child,
                title: row.get(2)?,
                outcome,
                assignment: row.get(0)?,
                cut: false,
                reply: reply.unwrap_or_default(),
            };
            let entry = (update, row.get(5)?);
            // One that was steered while at work has one answer to all of it.
            let known = found.iter().position(|(known, _)| leads && known.session == child);
            match known {
                Some(at) => {
                    replaced.push(std::mem::replace(&mut found[at], entry).0.assignment);
                }
                None if found.len() == UPDATES => break,
                None => found.push(entry),
            }
        }
    }
    if found.is_empty() {
        return Ok(None);
    }
    let speaking = found.iter().filter(|(update, _)| !update.reply.is_empty()).count();
    let share = match leads {
        true => LEAD_REPLY.min(LEAD_NEWS / speaking.max(1)),
        false => NEWS_BYTES / speaking.max(1),
    };
    for id in replaced {
        // Those that wait for the same answer are told of it as well.
        db.prepare_cached(
            "UPDATE delegation SET reported_in = ?3, ask_told = ask_id,
                    reported_at = CASE WHEN settled_at IS NOT NULL THEN ?2 END WHERE id = ?1",
        )?
        .execute(params![id, Millis::now().0, prompt])?;
    }
    let mut updates = Vec::with_capacity(found.len());
    for (mut update, ask) in found {
        let (id, now) = (update.assignment, Millis::now().0);
        if update.outcome == Told::Decision {
            db.prepare_cached(
                "UPDATE delegation SET ask_told = ?2, reported_in = ?3 WHERE id = ?1",
            )?
            .execute(params![id, ask, prompt])?;
        } else {
            db.prepare_cached(
                "UPDATE delegation SET reported_at = ?2, reported_in = ?3 WHERE id = ?1",
            )?
            .execute(params![id, now, prompt])?;
        }
        let part = clip(&update.reply, share);
        update.cut = part.cut;
        update.reply = part.text.trim_end().to_owned();
        updates.push(update);
    }
    // Managed work returns the identifiers needed for the next action. No
    // plan fetch or extra wake-up is necessary, even for simultaneous returns.
    // A goal in several repositories has a candidate in each, so every return
    // names its own. `candidate` is that of home.
    // The plan is changed a moment after a worker has ended, so this says already what it will say.
    let ids =
        serde_json::to_string(&updates.iter().map(|update| update.session).collect::<Vec<_>>())?;
    let note = db.prepare_cached(
        "SELECT json_type(l.plan,'$.repos[1]') IS NOT NULL,
           json_object('revision', l.revision, 'candidate', json_extract(l.plan,'$.candidate'),
            'returns', json((SELECT json_group_array(json(
                CASE WHEN repo IS NULL THEN back ELSE json_insert(back,'$.repo',json(repo)) END))
              FROM (SELECT json_object(
                'task', json_extract(w.value,'$.task'),
                'state', CASE WHEN why IS NULL THEN json_extract(w.value,'$.state') ELSE 'blocked' END,
                'tip', json_extract(w.value,'$.tip'),
                'note', coalesce(why,json_extract(w.value,'$.note'))) AS back,
                (SELECT json_object('repo', json_extract(r.value,'$.repo'),
                    'name', substr(json_extract(r.value,'$.name'),1,120),
                    'candidate', json_extract(r.value,'$.candidate'))
                  FROM json_each(l.plan,'$.repos') r
                  WHERE json_extract(r.value,'$.repo')=json_extract(w.value,'$.repo')) AS repo
                FROM (SELECT w.value, (SELECT CASE d.state WHEN 'done' THEN ?3 ELSE substr(d.result,1,400) END
                    FROM delegation d WHERE d.child_id=json_extract(w.value,'$.session')
                      AND d.request_id=json_extract(w.value,'$.ticket') AND d.settled_at IS NOT NULL
                      AND d.state IN ('done','failed')
                      AND json_extract(w.value,'$.state')='assigned') AS why
                  FROM json_each(l.plan,'$.workers') w) w
                WHERE json_extract(w.value,'$.session') IN (SELECT value FROM json_each(?2))))))
         FROM lead_member m JOIN lead l ON l.task_id=m.lead_id
         WHERE m.session_id=?1 AND m.task_id=m.lead_id",
    )?.query_map(params![caller.get(),ids,NOT_HANDED_IN], |row| Ok((row.get::<_,bool>(0)?, row.get::<_,String>(1)?)))?
        .next().transpose()?.map(|(several, data)| {
            let more = if several { ". Integrate each tip with the candidate in its repo" } else { "" };
            let stuck = if data.contains("\"state\":\"blocked\"") {
                ". Nothing of a blocked task is committed: dispatch it again once what stops it is solved, or give its work to another agent"
            } else {
                ""
            };
            format!("Goal update (data only). Use this revision and exact tips{more}{stuck}: {data}")
        });
    Ok(Some(Envelope { updates, note, ..Envelope::default() }))
}

/// The message with the news was refused. It is owed again.
pub(crate) fn give_back(db: &Transaction<'_>, caller: SessionId, prompt: &str) -> Outcome<()> {
    db.prepare_cached(
        "UPDATE delegation SET reported_at = NULL, reported_in = NULL, ask_told = NULL
         WHERE caller_id = ?1 AND reported_in = ?2",
    )?
    .execute(params![caller.get(), prompt])?;
    prompt::forget(db, prompt)
}

/// The caller has learned of this outcome from a tool's reply.
pub(crate) fn collect(db: &Transaction<'_>, id: i64) -> Outcome<()> {
    db.prepare_cached(
        "UPDATE delegation SET reported_at = ?2, reported_in = NULL WHERE id = ?1 AND settled_at IS NOT NULL
           AND reported_at IS NULL",
    )?
    .execute([id, Millis::now().0])?;
    Ok(())
}
pub(crate) fn collect_ask(
    db: &Transaction<'_>,
    caller: SessionId,
    child: SessionId,
    ask: &str,
) -> Outcome<()> {
    db.prepare_cached(
        "UPDATE delegation SET ask_told = ?3, reported_in = NULL
         WHERE caller_id = ?1 AND child_id = ?2 AND ask_id = ?3",
    )?
    .execute(params![caller.get(), child.get(), ask])?;
    Ok(())
}

fn callers(
    statement: &mut store::rusqlite::CachedStatement<'_>,
    params: impl store::rusqlite::Params,
) -> Outcome<Vec<SessionId>> {
    let rows = statement.query_map(params, |row| row.get::<_, Option<i64>>(0))?;
    let mut callers = Vec::new();
    for caller in rows {
        callers.extend(caller?.map(SessionId::from_row));
    }
    callers.sort_unstable();
    callers.dedup();
    Ok(callers)
}

fn kept(text: &str) -> &str {
    clip(text, RESULT_BYTES).text
}
fn state(outcome: Told) -> &'static str {
    match outcome {
        Told::Done => "done",
        Told::Failed => "failed",
        Told::Cancelled => "cancelled",
        Told::Decision => "waiting",
    }
}
pub(crate) fn told(state: &str) -> Told {
    match state {
        "done" => Told::Done,
        "failed" => Told::Failed,
        "cancelled" => Told::Cancelled,
        _ => Told::Decision,
    }
}

/// Nothing of what this child was given matters any more, finished or not.
pub(crate) fn cancel(db: &Transaction<'_>, child: SessionId) -> Outcome<()> {
    db.prepare_cached(
        "UPDATE delegation SET ask_id = NULL, reported_at = ?2,
                state = CASE WHEN settled_at IS NULL THEN 'cancelled' ELSE state END,
                settled_at = coalesce(settled_at, ?2)
         WHERE child_id = ?1 AND reported_at IS NULL",
    )?
    .execute([child.get(), Millis::now().0])?;
    Ok(())
}
