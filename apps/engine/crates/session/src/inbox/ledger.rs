//! Transaction-only operations shared by workspace commands, tools and turn callbacks.
use super::{Access, access, invalid_state};
use crate::{NamedBy, row};
use base::{Error, Millis, SessionId, TaskId, clip, digest_hex};
use harness::Selection;
use serde_json::Value;
use store::{Connection, OptionalExtension, Outcome, Transaction, params};

#[derive(Debug, Clone)]
pub(super) struct Work {
    pub id: i64,
    pub project: Option<i64>,
    pub task: TaskId,
    pub owner: SessionId,
    pub parent: Option<i64>,
    pub role: String,
    pub generation: i64,
    pub revision: i64,
    pub state: String,
    pub result: Option<i64>,
}

impl Work {
    pub fn live(&self) -> bool {
        matches!(self.state.as_str(), "active" | "ready")
    }

    pub fn require_live(&self) -> Outcome<()> {
        if self.live() { Ok(()) } else { Err(invalid_state().into()) }
    }
}

pub(super) fn work(db: &Connection, id: i64) -> Outcome<Work> {
    Ok(db.query_row(
        "SELECT id,project_id,task_id,owner_id,parent_id,role,generation,revision,state,result_id
         FROM inbox_outcome WHERE id=?1",
        [id],
        |r| {
            Ok(Work {
                id: r.get(0)?,
                project: r.get(1)?,
                task: TaskId::from_row(r.get(2)?),
                owner: SessionId::from_row(r.get(3)?),
                parent: r.get(4)?,
                role: r.get(5)?,
                generation: r.get(6)?,
                revision: r.get(7)?,
                state: r.get(8)?,
                result: r.get(9)?,
            })
        },
    )?)
}

/// An MCP token identifies a session, never the right to overwrite a newer instruction.
/// Verify the active attempt again in the committing transaction, after slow operations.
pub(super) fn actor(db: &Connection, id: SessionId) -> Outcome<Work> {
    if !matches!(access(db, id)?, Some(Access::Lead | Access::Worker)) {
        return Err(Error::forbidden("This session has no active Inbox grant.").into());
    }
    let outcome = db
        .query_row(
            "SELECT d.outcome_id FROM inbox_delivery d JOIN inbox_outcome o ON o.id=d.outcome_id
         WHERE d.session_id=?1 AND d.state IN ('sending','accepted') AND d.generation=o.generation
         AND d.revision=o.revision AND d.handoff IS NULL",
            [id.get()],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(invalid_state)?;
    work(db, outcome)
}

pub(super) struct Operation {
    pub actor: i64,
    pub key: String,
    digest: String,
}

impl Operation {
    pub fn new(actor: i64, key: String, data: &impl serde::Serialize) -> base::Result<Self> {
        if !(1..=128).contains(&key.len())
            || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_:.".contains(&b))
        {
            return Err(Error::invalid("Invalid Inbox operation id."));
        }
        let input = serde_json::to_vec(data)?;
        Ok(Self { actor, key, digest: digest_hex([input.as_slice()]) })
    }

    /// The worktree allocation has its own durable idempotency key. A lost
    /// HTTP response or a restart during preparation cannot reserve two tasks.
    pub fn allocation(&self) -> String {
        crate::prompt::derived_id(["inbox", &self.actor.to_string(), &self.key]).to_string()
    }

    pub fn prior(&self, db: &Connection) -> Outcome<Option<Value>> {
        let saved: Option<(String, String)> = db
            .query_row(
                "SELECT digest,receipt FROM inbox_operation WHERE actor=?1 AND request_id=?2",
                params![self.actor, self.key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((digest, receipt)) = saved else { return Ok(None) };
        if digest != self.digest {
            return Err(Error::conflict("That request id was used for different input.")
                .code("inbox-id-reused")
                .into());
        }
        Ok(Some(serde_json::from_str(&receipt)?))
    }

    pub fn save(&self, db: &Transaction<'_>, outcome: i64, receipt: &Value) -> Outcome<()> {
        db.execute(
            "INSERT INTO inbox_operation(actor, request_id, digest, outcome_id, receipt)
                    VALUES(?1,?2,?3,?4,?5)",
            params![self.actor, self.key, self.digest, outcome, serde_json::to_string(receipt)?],
        )?;
        Ok(())
    }
}

pub(super) fn event(
    db: &Transaction<'_>,
    w: &Work,
    kind: &str,
    author: Option<SessionId>,
    text: &str,
    source: Option<i64>,
) -> Outcome<i64> {
    let now = Millis::now().0;
    db.execute(
        "INSERT INTO inbox_event(outcome_id, kind, author_id, revision, at, text, source_id, project_id)
                VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![w.id, kind, author.map(SessionId::get), w.revision, now, text, source, w.project],
    )?;
    let id = db.last_insert_rowid();
    // Private coordination is available in Activity. It cannot replace a personal reply.
    db.execute(
        "UPDATE inbox_outcome SET updated_at=?2, headline=coalesce(?3,headline) WHERE id=?1",
        params![
            w.id,
            now,
            (!matches!(kind, "activity" | "finding")).then_some(clip(text, 420).text)
        ],
    )?;
    Ok(id)
}

pub(super) fn queue(db: &Transaction<'_>, w: &Work, event: i64, purpose: &str) -> Outcome<()> {
    w.require_live()?;
    if matches!(purpose, "wake" | "return") {
        let changed = db.execute(
            "UPDATE inbox_delivery SET event_id=?2 WHERE outcome_id=?1
                    AND state='waiting' AND purpose=?3 AND revision=?4",
            params![w.id, event, purpose, w.revision],
        )?;
        if changed != 0 {
            return Ok(());
        }
    }
    let pending: i64 = db.query_row(
        "SELECT count(*) FROM inbox_delivery WHERE outcome_id=?1 AND state='waiting'",
        [w.id],
        |r| r.get(0),
    )?;
    // Reserve one coalesced wake per purpose and a checkpoint in addition
    // to the bounded user queue. Backpressure must never undo a result.
    if pending >= 32 && !matches!(purpose, "wake" | "return" | "handoff" | "resume") {
        return Err(Error::conflict(
            "This owner has 32 messages waiting. Pause or let the queue clear.",
        )
        .code("inbox-capacity")
        .into());
    }
    db.execute(
        "INSERT INTO inbox_delivery(id,outcome_id,session_id,generation,revision,event_id,purpose,created_at)
                VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![base::uuid(), w.id, w.owner.get(), w.generation, w.revision, event, purpose, Millis::now().0],
    )?;
    Ok(())
}

pub(super) fn create_owner(
    db: &Transaction<'_>,
    task: TaskId,
    role: &str,
    title: &str,
    selection: Selection,
) -> Outcome<SessionId> {
    let name = match role {
        "main" => "Main".to_owned(),
        "lead" => "Project lead".to_owned(),
        _ => format!("Owner · {title}"),
    };
    if role != "main"
        && db.query_row(
            "SELECT EXISTS(SELECT 1 FROM session s WHERE task_id=?1
            AND NOT EXISTS(SELECT 1 FROM inbox_member m WHERE m.session_id=s.id AND m.role='main') AND
            (running_since IS NOT NULL OR EXISTS (SELECT 1 FROM prompt p WHERE p.session_id=s.id AND state IN ('queued','pending'))))",
            [task.get()],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Err(Error::conflict("Another session still owns this checkout. Wait for it to stop.").code("inbox-writer").into());
    }
    row::insert(
        db,
        &row::NewRow {
            task,
            name: Some(name),
            named_by: NamedBy::Person,
            harness: "codex".into(),
            selection,
            permission_mode: Some("acceptEdits".into()),
            plan: false,
            near: None,
            delegated_by: None,
        },
    )
}

pub(super) fn bind(db: &Transaction<'_>, w: &Work) -> Outcome<()> {
    db.execute(
        "INSERT INTO inbox_member(session_id,outcome_id,generation,role) VALUES(?1,?2,?3,?4)",
        params![w.owner.get(), w.id, w.generation, w.role],
    )?;
    Ok(())
}

pub(super) fn replace(db: &Transaction<'_>, w: &mut Work, brief: &str) -> Outcome<i64> {
    let blocked: bool = db.query_row(
        "SELECT t.state<>'ready' OR p.archived_at IS NOT NULL OR
        (o.paused_by IS NOT NULL AND o.paused_by<>o.id) FROM inbox_outcome o JOIN task t ON t.id=o.task_id
        JOIN repo r ON t.repo_id=r.id JOIN project p ON r.project_id=p.id WHERE o.id=?1",
        [w.id],
        |r| r.get(0),
    )?;
    if blocked {
        return Err(invalid_state().into());
    }
    let (title, selection): (String, String) = db.query_row("SELECT o.title,s.selection FROM inbox_outcome o JOIN session s ON s.id=o.owner_id WHERE o.id=?1", [w.id], |r| Ok((r.get(0)?, r.get(1)?)))?;
    let new_owner = create_owner(db, w.task, &w.role, &title, serde_json::from_str(&selection)?)?;
    db.execute("UPDATE inbox_member SET active=0 WHERE outcome_id=?1", [w.id])?;
    db.execute("UPDATE inbox_outcome SET owner_id=?2,generation=generation+1,state='active',paused_by=NULL,resume_turn=0 WHERE id=?1", params![w.id, new_owner.get()])?;
    *w = work(db, w.id)?;
    bind(db, w)?;
    // Only undispatched mail changes hands. Never replay a claimed prompt.
    db.execute(
        "UPDATE inbox_delivery SET session_id=?2,generation=?3,revision=?4
        WHERE outcome_id=?1 AND state='waiting'",
        params![w.id, w.owner.get(), w.generation, w.revision],
    )?;
    let source = event(db, w, "control", None, brief, None)?;
    queue(db, w, source, "handoff")?;
    Ok(source)
}

pub(super) fn open_decisions(db: &Connection, id: i64) -> Outcome<i64> {
    Ok(db.query_row("SELECT count(*) FROM inbox_decision WHERE outcome_id=?1 AND answer_id IS NULL AND superseded=0", [id], |r| r.get(0))?)
}
