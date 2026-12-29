//! Agent intents. Resolve the caller from its token, capture the running attempt,
//! then check both again after any Git work. No agent intent is a user decision.
use super::{
    Action, Intent, check_text,
    commands::{self, Effects, NewWork},
    invalid_state,
    ledger::{self, Operation, Work, actor, event, queue, work},
};
use crate::Sessions;
use base::{Error, ProjectId, Result, SessionId, TaskId, clip};
use serde_json::{Value, json};
use store::{Connection, OptionalExtension, Outcome, Transaction, params};

struct Attempt {
    work: Work,
    prompt: String,
    op: Operation,
    prior: Option<Value>,
}

impl Sessions {
    pub async fn inbox_act(&self, id: SessionId, key: String, action: Action) -> Result<Value> {
        action.validate()?;
        let store = &self.0.store;
        let (attempt, action) = store
            .read(move |db| {
                let w = actor(db, id)?;
                let prompt: String = db.query_row("SELECT id FROM inbox_delivery WHERE session_id=?1 AND state IN ('sending','accepted')", [id.get()], |r| r.get(0))?;
                let key = if key.starts_with("auto:") { format!("{prompt}:{key}") } else { key };
                let op = Operation::new(id.get(), key, &action)?;
                let prior = op.prior(db)?;
                if matches!(action, Action::Delegate { .. }) && prior.is_none() {
                    commands::capacity(db, project(&w)?, Some(w.id))?;
                }
                Ok((Attempt { work: w, prompt, op, prior }, action))
            })
            .await?;
        if let Some(prior) = attempt.prior {
            return Ok(prior);
        }
        let assigned = if let Action::Delegate { title, .. } = &action {
            let from = &attempt.work;
            Some(
                self.0
                    .workplace
                    .managed_task(
                        project(from)?,
                        None,
                        Some(from.task),
                        title.clone(),
                        attempt.op.allocation(),
                    )
                    .await?,
            )
        } else {
            None
        };
        let candidate = if matches!(action, Action::Present { .. }) {
            Some(self.0.workplace.candidate(attempt.work.task).await?)
        } else {
            None
        };
        let result = store
            .write(move |db| {
                let mut effects = Effects::default();
                let from = actor(db, id)?;
                if let Some(prior) = attempt.op.prior(db)? {
                    return Ok((prior, effects));
                }
                let source = db.query_row(
                    "SELECT event_id FROM inbox_delivery WHERE id=?1 AND session_id=?2 AND state IN ('sending','accepted')",
                    params![attempt.prompt, id.get()], |row| row.get::<_, i64>(0),
                ).optional()?.ok_or_else(invalid_state)?;
                if from.id != attempt.work.id
                    || from.revision != attempt.work.revision
                    || from.generation != attempt.work.generation
                {
                    return Err(invalid_state().into());
                }
                let receipt = match action {
                    Action::Delegate { title, brief } => delegate(db, &from, assigned.ok_or_else(invalid_state)?, title, brief, &mut effects)?,
                    Action::Send { target, intent, text, reply_to } => send(db, &from, target, intent, &text, reply_to)?,
                    Action::Record { subject, finding, evidence, depends_on, update_brief } => record(db, &from, &subject, &finding, &evidence, &depends_on, update_brief)?,
                    Action::Ask { question, choices, recommendation, affected } => ask(db, &from, &question, &choices, &recommendation, &affected)?,
                    Action::ResumeWhen { target, after, cancel, timeout_seconds } => subscribe(db, &from, target, after, cancel, timeout_seconds)?,
                    Action::Present { output, evidence, gaps, based_on } => present(db, &from, Submission {
                        source,
                        output: &output,
                        evidence: &evidence,
                        gaps: &gaps,
                        inputs: &based_on,
                        candidate: candidate.ok_or_else(invalid_state)?,
                    }, &mut effects)?,
                    Action::Handoff { brief } => {
                        db.execute("UPDATE inbox_delivery SET handoff=?2 WHERE id=?1", params![attempt.prompt, brief])?;
                        let e = event(db, &from, "activity", Some(id), &brief, None)?;
                        json!({"checkpoint":e,"generation":from.generation,"status":"Fresh owner after this turn ends. No further writes by this owner."})
                    }
                };
                attempt.op.save(db, from.id, &receipt)?;
                Ok((receipt, effects))
            })
            .await;
        if result.is_err()
            && let Some(task) = assigned
        {
            self.0.workplace.release_managed_task(task).await?;
        }
        let (receipt, effects) = result?;
        effects.publish(self);
        Ok(receipt)
    }
}

fn project(w: &Work) -> Result<ProjectId> {
    w.project
        .and_then(ProjectId::new)
        .ok_or_else(|| Error::forbidden("This owner has no project grant."))
}

impl Action {
    fn validate(&self) -> Result<()> {
        let optional = |s: &str| if s.is_empty() { Ok(()) } else { check_text(s, 4096) };
        let links = |ids: &[i64]| {
            if ids.len() <= 16 && ids.iter().all(|id| *id > 0) {
                Ok(())
            } else {
                Err(Error::invalid("Use at most 16 source ids."))
            }
        };
        match self {
            Self::Delegate { title, brief } => {
                check_text(title, 100)?;
                check_text(brief, 16384)
            }
            Self::Send { intent, text, reply_to, .. } => {
                if (*intent == Intent::Reply) != reply_to.is_some() {
                    return Err(Error::invalid("Only replies need a question id."));
                }
                check_text(text, 16384)
            }
            Self::Record { subject, finding, evidence, depends_on, .. } => {
                check_text(subject, 240)?;
                check_text(finding, 16384)?;
                optional(evidence)?;
                links(depends_on)
            }
            Self::Ask { question, choices, recommendation, affected } => {
                if choices.len() > 8 {
                    return Err(Error::invalid("Offer at most eight choices."));
                }
                for item in choices {
                    check_text(item, 512)?;
                }
                check_text(question, 4096)?;
                check_text(recommendation, 4096)?;
                check_text(affected, 4096)
            }
            Self::ResumeWhen { after, timeout_seconds, .. }
                if *after < 0 || timeout_seconds.is_some_and(|t| !(1..=604800).contains(&t)) =>
            {
                Err(Error::invalid("Use a positive cursor and a checkpoint within seven days."))
            }
            Self::ResumeWhen { .. } => Ok(()),
            Self::Present { output, evidence, gaps, based_on } => {
                check_text(output, 16384)?;
                optional(evidence)?;
                optional(gaps)?;
                links(based_on)?;
                if evidence.is_empty() && gaps.is_empty() {
                    return Err(Error::invalid(
                        "Give supporting observations, or say what remains unverified in gaps.",
                    ));
                }
                Ok(())
            }
            Self::Handoff { brief } => check_text(brief, 4096),
        }
    }
}

fn peer(db: &Connection, w: &Work, target: i64) -> Outcome<Work> {
    let other = work(db, target)?;
    if other.project != w.project || other.id == w.id || other.state == "stopped" {
        return Err(Error::forbidden("Choose another current owner in this project.").into());
    }
    Ok(other)
}

fn delegate(
    db: &Transaction<'_>,
    w: &Work,
    task: TaskId,
    title: String,
    brief: String,
    effects: &mut Effects,
) -> Outcome<Value> {
    let selection: String =
        db.query_row("SELECT selection FROM session WHERE id=?1", [w.owner.get()], |r| r.get(0))?;
    let spec = NewWork {
        task,
        project: Some(project(w)?),
        parent: Some(w.id),
        title,
        goal: brief,
        selection: serde_json::from_str(&selection)?,
    };
    let (child, source) = commands::create(db, spec, effects)?;
    event(
        db,
        w,
        "activity",
        Some(w.owner),
        &format!("Delegated to outcome {} in isolated task {}.", child.id, child.task),
        Some(source),
    )?;
    Ok(
        json!({"outcome":child.id,"owner":child.owner,"task":child.task,"returnTo":w.id,"event":source,
        "status":"Assigned in a separate checkout. Results return here. Inspect the pinned candidate before integrating."}),
    )
}

fn check_cycle(db: &Connection, from: i64, to: i64) -> Outcome<()> {
    let cycle: bool = db.query_row(
        "WITH RECURSIVE edges(a,b) AS (SELECT watcher,target FROM inbox_watch UNION ALL
            SELECT sender,recipient FROM inbox_question_link WHERE reply IS NULL),
         path(id) AS (VALUES(?1) UNION SELECT b FROM edges JOIN path ON a=path.id LIMIT 129)
         SELECT EXISTS(SELECT 1 FROM path WHERE id=?2)",
        params![to, from],
        |r| r.get(0),
    )?;
    if cycle {
        return Err(Error::conflict(
            "That owner is waiting on you. Reply to their question or share a passive finding.",
        )
        .code("inbox-cycle")
        .into());
    }
    Ok(())
}

fn send(
    db: &Transaction<'_>,
    w: &Work,
    target: i64,
    intent: Intent,
    text: &str,
    reply: Option<i64>,
) -> Outcome<Value> {
    let other = peer(db, w, target)?;
    let wakes = intent != Intent::Inform;
    if wakes {
        other.require_live()?;
    }
    if intent == Intent::Question {
        check_cycle(db, w.id, target)?;
        let existing: Option<i64> = db
            .query_row(
                "SELECT q.event_id FROM inbox_question_link q JOIN inbox_event e ON e.id=q.event_id
            WHERE q.sender=?1 AND q.recipient=?2 AND e.text=?3 AND q.reply IS NULL",
                params![w.id, target, text],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(id) = existing {
            return Ok(json!({"event":id,"alreadyWaiting":true}));
        }
    }
    let source = event(db, &other, "activity", Some(w.owner), text, reply)?;
    if let Some(question) = reply {
        if db.execute("UPDATE inbox_question_link SET reply=?4 WHERE event_id=?1 AND recipient=?2 AND sender=?3 AND reply IS NULL", params![question, w.id, target, source])? != 1 {
            return Err(invalid_state().into());
        }
    } else if intent == Intent::Question {
        db.execute(
            "INSERT INTO inbox_question_link(event_id,sender,recipient) VALUES(?1,?2,?3)",
            params![source, w.id, target],
        )?;
    }
    event(
        db,
        w,
        "activity",
        Some(w.owner),
        &format!("Sent {intent:?} to outcome {target}."),
        Some(source),
    )?;
    if wakes {
        queue(db, &other, source, if intent == Intent::Question { "question" } else { "reply" })?;
    }
    Ok(json!({"event":source,"owner":other.owner,"wakes":wakes,"replyTo":reply}))
}

fn ask(
    db: &Transaction<'_>,
    w: &Work,
    question: &str,
    choices: &[String],
    recommendation: &str,
    affected: &str,
) -> Outcome<Value> {
    let prior: Option<i64> = db
        .query_row(
            "SELECT event_id FROM inbox_decision WHERE outcome_id=?1 AND question=?2
        AND answer_id IS NULL AND superseded=0",
            params![w.id, question],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(id) = prior {
        return Ok(json!({"decision":id,"alreadyOpen":true}));
    }
    if ledger::open_decisions(db, w.id)? >= 8 {
        return Err(Error::conflict("Eight decisions are open. Combine related questions.").into());
    }
    let id = event(db, w, "decision", Some(w.owner), question, None)?;
    db.execute(
        "INSERT INTO inbox_decision(event_id,outcome_id,question,choices,recommendation,affected)
         VALUES(?1,?2,?3,?4,?5,?6)",
        params![id, w.id, question, serde_json::to_string(choices)?, recommendation, affected],
    )?;
    db.execute("UPDATE inbox_outcome SET state='active' WHERE id=?1", [w.id])?;
    notify(db, w, id, false)?;
    Ok(
        json!({"decision":id,"affected":affected,"status":"Open. Continue independent work. Only a user answer resolves this question."}),
    )
}

fn record(
    db: &Transaction<'_>,
    w: &Work,
    subject: &str,
    finding: &str,
    evidence: &str,
    depends: &[i64],
    update_brief: bool,
) -> Outcome<Value> {
    let text = format!("{subject}\n{finding}");
    let id = event(db, w, "finding", Some(w.owner), &text, None)?;
    db.execute(
        "UPDATE inbox_event SET evidence=nullif(?2,''),subject=?3 WHERE id=?1",
        params![id, evidence, subject],
    )?;
    if update_brief {
        db.execute(
            "UPDATE inbox_outcome SET brief=?2 WHERE id=?1",
            params![w.id, clip(&text, 4096).text],
        )?;
    }
    for target in depends {
        let input = peer(db, w, *target)?;
        link(db, id, &input, input.result.unwrap_or(0))?;
    }
    let mut stmt = db.prepare(
        "SELECT e.id,e.outcome_id FROM inbox_event e JOIN inbox_outcome o ON o.id=e.outcome_id
        WHERE e.project_id=?1 AND o.project_id=?1 AND o.state<>'stopped'
          AND e.kind='finding' AND e.stale=0 AND e.id<>?2 AND e.subject=?3
        ORDER BY e.id DESC LIMIT 8",
    )?;
    let related = stmt
        .query_map(params![w.project, id, subject], |r| {
            Ok(json!({"event":r.get::<_,i64>(0)?,"outcome":r.get::<_,i64>(1)?}))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    notify(db, w, id, false)?;
    Ok(
        json!({"event":id,"revision":w.revision,"relatedClaims":related,"dependsOn":depends,"passive":true}),
    )
}

fn link(db: &Transaction<'_>, event: i64, input: &Work, source: i64) -> Outcome<()> {
    db.execute("INSERT OR IGNORE INTO inbox_dependency(event_id,input_id,revision,source_id) VALUES(?1,?2,?3,?4)", params![event, input.id, input.revision, source])?;
    Ok(())
}

pub(super) struct Submission<'a> {
    pub source: i64,
    pub output: &'a str,
    pub evidence: &'a str,
    pub gaps: &'a str,
    pub inputs: &'a [i64],
    pub candidate: super::Candidate,
}

pub(super) fn present(
    db: &Transaction<'_>,
    w: &Work,
    submission: Submission<'_>,
    effects: &mut Effects,
) -> Outcome<Value> {
    let Submission { source, output, evidence, gaps, inputs, candidate } = submission;
    if ledger::open_decisions(db, w.id)? > 0 {
        return Err(Error::conflict("This outcome has an unanswered decision. Share an interim finding or present independent work in its own outcome.").code("decision-open").into());
    }
    let id = event(db, w, "result", Some(w.owner), output, Some(source))?;
    for source in inputs {
        let input: i64 = db
            .query_row(
                "SELECT e.outcome_id FROM inbox_event e JOIN inbox_outcome o ON o.id=e.outcome_id
            WHERE e.id=?1 AND e.id<?2 AND o.project_id=?3 AND e.stale=0 AND o.state<>'stopped'
            AND (e.kind='finding' OR (e.kind='result' AND o.result_id=e.id AND
                (o.parent_id=?4 OR o.id=?4 OR ?5='lead')))",
                params![source, id, w.project, w.id, w.role],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(invalid_state)?;
        let input = work(db, input)?;
        if input.id != w.id {
            link(db, id, &input, *source)?;
        }
        db.execute(
            "INSERT OR IGNORE INTO inbox_dependency(event_id,input_id,revision,source_id)
                    SELECT ?1,input_id,revision,source_id FROM inbox_dependency WHERE event_id=?2 AND input_id<>?3",
            params![id, source, w.id],
        )?;
    }
    let super::Candidate { base, tree, .. } = candidate;
    db.execute("UPDATE inbox_event SET evidence=nullif(?2,''),gaps=nullif(?3,''),base_commit=?4,candidate=?5 WHERE id=?1", params![id, evidence, gaps, base, tree])?;
    if w.result.is_some() {
        invalidate(db, w, id, false, effects)?;
    }
    db.execute(
        "UPDATE inbox_outcome SET state='ready',result_id=?2 WHERE id=?1",
        params![w.id, id],
    )?;
    // The owner may have inspected and integrated a returned result in its
    // current turn. Do not spend another turn telling it what it just used.
    // Keep an outstanding wake if any contributor is still unaccounted for.
    db.execute(
        "UPDATE inbox_delivery SET state='cancelled' WHERE outcome_id=?1
        AND state='waiting' AND purpose='return'
        AND EXISTS(SELECT 1 FROM inbox_event e JOIN inbox_dependency d ON d.source_id=e.source_id
                   WHERE e.id=inbox_delivery.event_id AND d.event_id=?2)
        AND NOT EXISTS(SELECT 1 FROM inbox_outcome child WHERE child.parent_id=?1
           AND child.state<>'stopped' AND NOT EXISTS(SELECT 1 FROM inbox_dependency d
               WHERE d.event_id=?2 AND d.source_id=child.result_id))",
        params![w.id, id],
    )?;
    notify(db, w, id, true)?;
    Ok(
        json!({"result":id,"revision":w.revision,"base":base,"candidate":tree,"evidence":"agent-reported","gaps":gaps,
        "status":"Available for the user to try. This is not a release."}),
    )
}

/// Invalidate dependency edges, not every conclusion on an unrelated commit.
/// Only subscribed/affected owners are eligible for a private wake.
pub(super) fn invalidate(
    db: &Transaction<'_>,
    w: &Work,
    source: i64,
    correction: bool,
    effects: &mut Effects,
) -> Outcome<()> {
    if correction {
        db.execute("UPDATE inbox_event SET stale=1 WHERE outcome_id=?1 AND kind IN ('result','finding') AND stale=0", [w.id])?;
    }
    let mut stmt = db.prepare(
        "SELECT DISTINCT e.outcome_id FROM inbox_dependency d JOIN inbox_event e ON e.id=d.event_id
        WHERE d.input_id=?1 AND e.stale=0 AND e.outcome_id<>?1 AND (?2 OR d.source_id=?3) LIMIT 128",
    )?;
    let targets = stmt
        .query_map(params![w.id, correction, w.result], |r| r.get(0))?
        .collect::<Result<Vec<_>, _>>()?;
    db.execute(
        "UPDATE inbox_event SET stale=1 WHERE id IN (SELECT event_id FROM inbox_dependency
        WHERE input_id=?1 AND (?2 OR source_id=?3))",
        params![w.id, correction, w.result],
    )?;
    for target in targets {
        let mut other = work(db, target)?;
        if other.state == "stopped" {
            continue;
        }
        let stale: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM inbox_event WHERE id=?1 AND stale=1)",
            [other.result],
            |r| r.get(0),
        )?;
        if stale && matches!(other.state.as_str(), "ready" | "accepted") {
            other.state = "active".into();
        }
        // A result already being prepared against the earlier input may
        // finish late. Revoke that attempt before offering the new context.
        effects.interrupt(db, &other)?;
        other.revision += 1;
        db.execute(
            "UPDATE inbox_outcome SET revision=?2,state=?3,
                    resume_turn=CASE WHEN state='paused' THEN 1 ELSE resume_turn END WHERE id=?1",
            params![other.id, other.revision, other.state],
        )?;
        db.execute(
            "UPDATE inbox_delivery SET revision=?2 WHERE outcome_id=?1 AND state='waiting'",
            params![other.id, other.revision],
        )?;
        let notice = event(
            db,
            &other,
            "activity",
            None,
            &format!(
                "Input from outcome {} changed. Recheck the affected evidence before presenting.",
                w.id
            ),
            Some(source),
        )?;
        if other.live() {
            queue(db, &other, notice, "wake")?;
        }
    }
    Ok(())
}

fn subscribe(
    db: &Transaction<'_>,
    w: &Work,
    target: i64,
    after: i64,
    cancel: bool,
    timeout: Option<i64>,
) -> Outcome<Value> {
    peer(db, w, target)?;
    db.execute("DELETE FROM inbox_watch WHERE watcher=?1 AND target=?2", params![w.id, target])?;
    if cancel {
        return Ok(json!({"cancelled":true}));
    }
    let latest: i64 = db.query_row(
        "SELECT coalesce(max(id),0) FROM inbox_event WHERE outcome_id=?1 AND kind IN
        ('finding','decision','result','answer','correction','recovery')",
        [target],
        |r| r.get(0),
    )?;
    if latest > after {
        return Ok(json!({"satisfied":true,"event":latest,"target":target}));
    }
    check_cycle(db, w.id, target)?;
    let deadline = timeout.map(|s| base::Millis::now().0 + s * 1000);
    db.execute(
        "INSERT INTO inbox_watch(watcher,target,after_event,deadline) VALUES(?1,?2,?3,?4)",
        params![w.id, target, after, deadline],
    )?;
    Ok(
        json!({"satisfied":false,"target":target,"after":after,"deadline":deadline,"status":"Subscribed once. No polling needed."}),
    )
}

pub(super) fn notify(db: &Transaction<'_>, w: &Work, source: i64, returns: bool) -> Outcome<()> {
    let mut stmt = db.prepare("SELECT watcher FROM inbox_watch WHERE target=?1 AND after_event<?2 ORDER BY watcher LIMIT 128")?;
    let mut ids =
        stmt.query_map(params![w.id, source], |r| r.get(0))?.collect::<Result<Vec<i64>, _>>()?;
    db.execute(
        "DELETE FROM inbox_watch WHERE target=?1 AND after_event<?2",
        params![w.id, source],
    )?;
    if returns
        && let Some(parent) = w.parent
        && !ids.contains(&parent)
    {
        ids.push(parent);
    }
    for id in ids {
        let to = work(db, id)?;
        if to.state == "stopped" {
            continue;
        }
        let text = if returns && w.parent == Some(id) {
            let (kind, body): (String, String) = db.query_row(
                "SELECT kind,substr(text,1,1600) FROM inbox_event WHERE id=?1",
                [source],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            format!(
                "Outcome {} returned {kind} (event {source}). Check the candidate and dependencies.\n{body}",
                w.id
            )
        } else {
            format!("Outcome {} changed (event {source}). Check the current context.", w.id)
        };
        let notice = event(db, &to, "activity", Some(w.owner), &text, Some(source))?;
        if to.live() {
            queue(
                db,
                &to,
                notice,
                if returns && w.parent == Some(id) { "return" } else { "wake" },
            )?;
        } else if to.state == "paused" {
            db.execute("UPDATE inbox_outcome SET resume_turn=1 WHERE id=?1", [to.id])?;
        }
    }
    Ok(())
}
