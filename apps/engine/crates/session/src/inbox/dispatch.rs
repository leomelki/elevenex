//! The outbox starts only on a committed wake. A crash moves *all* unfinished
//! deliveries to recovery, including those for which no prompt was recorded.
use super::{
    actions,
    commands::Effects,
    context,
    ledger::{self, event, work},
};
use crate::{Draft, Mode, Sessions, hub::Hub};
use base::{Millis, Result, SessionId, Topic, clip};
use std::{sync::Arc, time::Duration};
use store::{OptionalExtension, Outcome, Transaction, params};

pub(crate) async fn recover(hub: &Arc<Hub>) -> Result<()> {
    let deadline = hub
        .store
        .write(|db| {
            let reason = "Work was interrupted. Check the conversation and files before resuming. No prompt was replayed.";
            let now = Millis::now().0;
            db.execute(
                "INSERT INTO inbox_event(outcome_id,project_id,kind,revision,at,text)
            SELECT id,project_id,'recovery',revision+1,?1,?2 FROM inbox_outcome WHERE state IN ('active','ready')
            AND id IN (SELECT outcome_id FROM inbox_delivery WHERE state IN ('waiting','sending','accepted'))",
                params![now, reason],
            )?;
            db.execute(
                "UPDATE inbox_outcome SET state='recovery',revision=revision+1,headline=?1,updated_at=?2
            WHERE state IN ('active','ready') AND id IN
            (SELECT outcome_id FROM inbox_delivery WHERE state IN ('waiting','sending','accepted'))",
                params![reason, now],
            )?;
            db.execute(
                "UPDATE inbox_outcome SET resume_turn=1 WHERE state='paused' AND id IN (
            SELECT d.outcome_id FROM inbox_delivery d WHERE d.state IN ('waiting','sending','accepted'))",
                [],
            )?;
            db.execute(
                "UPDATE inbox_delivery SET state=CASE WHEN state='waiting' THEN 'cancelled' ELSE 'uncertain' END
            WHERE state IN ('waiting','sending','accepted')",
                [],
            )?;
            // A missed checkpoint while the engine was offline is a recovery
            // item, never an invitation to start a model on opening a window.
            due(db, now, true)?;
            deadline_at(db)
        })
        .await?;
    let weak = Arc::downgrade(hub);
    let signal = hub.inbox.clone();
    hub.life.spawn(async move {
        let mut next = deadline;
        loop {
            if let Some(at) = next {
                let delay = Duration::from_millis((at - Millis::now().0).max(0) as u64);
                tokio::select! {
                    ()=signal.notified()=>{},
                    ()=tokio::time::sleep(delay)=>{},
                }
            } else {
                signal.notified().await;
            }
            let Some(hub) = weak.upgrade() else { break };
            if next.is_some_and(|at| at <= Millis::now().0) {
                match hub.store.write(|db| due(db, Millis::now().0, false)).await {
                    Ok(true) => hub.bus.publish(Topic::Inbox),
                    Ok(false) => {}
                    Err(error) => {
                        tracing::error!(?error, "Inbox checkpoint failed");
                        next = None;
                        continue;
                    }
                }
            }
            loop {
                match hub.store.write(claim).await {
                    Ok(Some(job)) => {
                        let sessions = Sessions(hub.clone());
                        hub.life.spawn(async move {
                            job.send(&sessions).await;
                        });
                    }
                    Ok(None) => break,
                    Err(error) => {
                        tracing::error!(?error, "Inbox dispatch failed");
                        break;
                    }
                }
            }
            next = match hub.store.read(deadline_at).await {
                Ok(at) => at,
                Err(error) => {
                    tracing::error!(?error, "Inbox checkpoint read failed");
                    None
                }
            };
        }
    });
    Ok(())
}

fn deadline_at(db: &store::Connection) -> Outcome<Option<i64>> {
    Ok(db.query_row(
        "SELECT min(deadline) FROM inbox_watch WHERE deadline IS NOT NULL",
        [],
        |r| r.get(0),
    )?)
}

fn due(db: &Transaction<'_>, now: i64, recovering: bool) -> Outcome<bool> {
    let mut batch = db.prepare(
        "SELECT watcher,target FROM inbox_watch WHERE deadline<=?1 ORDER BY deadline LIMIT 64",
    )?;
    let mut changed = false;
    loop {
        let ready = batch
            .query_map([now], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        if ready.is_empty() {
            break;
        }
        changed = true;
        for (watcher, target) in ready {
            db.execute(
                "DELETE FROM inbox_watch WHERE watcher=?1 AND target=?2",
                params![watcher, target],
            )?;
            let mut w = work(db, watcher)?;
            if w.state == "stopped" {
                continue;
            }
            let text = format!(
                "The checkpoint for outcome {target} arrived before a new update. Reconcile its current state."
            );
            if w.live() && recovering {
                w.revision += 1;
                db.execute(
                    "UPDATE inbox_outcome SET state='recovery',revision=?2 WHERE id=?1",
                    params![watcher, w.revision],
                )?;
                event(db, &w, "recovery", None, &text, None)?;
            } else {
                let id = event(db, &w, "activity", None, &text, None)?;
                if w.live() {
                    ledger::queue(db, &w, id, "wake")?;
                } else if w.state == "paused" {
                    db.execute("UPDATE inbox_outcome SET resume_turn=1 WHERE id=?1", [watcher])?;
                }
            }
        }
        if !recovering {
            break;
        }
    }
    Ok(changed)
}

pub(super) fn wake(hub: &Hub) {
    hub.inbox.notify_one();
}

struct Job {
    id: String,
    owner: SessionId,
    outcome: i64,
    source: i64,
    purpose: String,
}

/// One active delivery per session. Give projects with fewer running turns
/// first choice, and reserve the last two slots for user direction or recovery.
fn claim(db: &Transaction<'_>) -> Outcome<Option<Job>> {
    let count: i64 = db.query_row(
        "SELECT count(*) FROM inbox_delivery WHERE state IN ('sending','accepted')",
        [],
        |r| r.get(0),
    )?;
    if count >= 8 {
        return Ok(None);
    }
    let job = db
        .query_row(
            "SELECT d.id,d.session_id,d.outcome_id,d.event_id,d.purpose FROM inbox_delivery d
         JOIN inbox_outcome o ON o.id=d.outcome_id
         WHERE d.state='waiting' AND o.state IN ('active','ready') AND o.owner_id=d.session_id
           AND o.revision=d.revision AND o.generation=d.generation
           AND (?1<6 OR d.purpose IN ('user','resume','handoff'))
           AND NOT EXISTS(SELECT 1 FROM inbox_delivery running WHERE running.session_id=d.session_id
                          AND running.state IN ('sending','accepted'))
         ORDER BY (d.purpose IN ('user','resume','handoff')) DESC, o.priority DESC,
            (SELECT count(*) FROM inbox_delivery x JOIN inbox_outcome p ON p.id=x.outcome_id
             WHERE p.project_id IS o.project_id AND x.state IN ('sending','accepted')),d.created_at,d.rowid LIMIT 1",
            [count],
            |r| Ok(Job { id: r.get(0)?, owner: SessionId::from_row(r.get(1)?), outcome: r.get(2)?, source: r.get(3)?, purpose: r.get(4)? }),
        )
        .optional()?;
    if let Some(job) = &job {
        db.execute("UPDATE inbox_delivery SET state='sending' WHERE id=?1", [&job.id])?;
    }
    Ok(job)
}

impl Job {
    async fn send(self, sessions: &Sessions) {
        let Self { id, owner, outcome, source, purpose } = self;
        let result = async {
            let delivery = id.clone();
            let envelope = sessions
                .0
                .store
                .read(move |db| {
                    let w = work(db, outcome)?;
                    w.require_live()?;
                    context::prompt(db, &w, source, &purpose, &delivery)
                })
                .await?;
            let draft =
                Draft { id: id.as_str().into(), envelope, mode: Mode::Queue, images: vec![] };
            sessions.send_managed(owner, draft).await
        }
        .await;
        if let Err(error) = result {
            ended(&sessions.0, owner, &id, None, Some(error.message())).await;
        }
    }
}

pub(crate) async fn started(hub: &Arc<Hub>, id: SessionId, prompt: &str) {
    let prompt = prompt.to_owned();
    let result = hub.store.write(move |db| Ok(db.execute("UPDATE inbox_delivery SET state='accepted' WHERE id=?1 AND session_id=?2 AND state='sending'", params![prompt, id.get()])?)).await;
    match result {
        Ok(0) => {}
        Ok(_) => hub.bus.publish(Topic::Inbox),
        Err(error) => tracing::error!(?error, "Inbox acceptance could not be recorded"),
    }
}

pub(crate) async fn ended(
    hub: &Arc<Hub>,
    id: SessionId,
    prompt: &str,
    answer: Option<&str>,
    error: Option<&str>,
) {
    settle(hub, id, prompt, answer, error, false).await;
}

pub(crate) async fn uncertain(hub: &Arc<Hub>, id: SessionId, prompt: &str, reason: &str) {
    settle(hub, id, prompt, None, Some(reason), true).await;
}

/// A direct final answer can accompany a single isolated change without
/// forcing a tool sequence. A question, a team in flight or an untouched
/// checkout is not evidence that a deliverable exists.
fn capture_task(db: &store::Connection, prompt: &str) -> Outcome<Option<base::TaskId>> {
    Ok(db
        .query_row(
            "SELECT o.task_id FROM inbox_delivery d JOIN inbox_outcome o ON o.id=d.outcome_id
             JOIN inbox_event e ON e.id=d.event_id
             WHERE d.id=?1 AND d.state='accepted' AND d.handoff IS NULL AND e.kind='goal'
             AND o.role<>'main' AND o.state='active' AND o.result_id IS NULL
             AND o.revision=d.revision AND o.generation=d.generation
             AND NOT EXISTS(SELECT 1 FROM inbox_decision WHERE outcome_id=o.id AND answer_id IS NULL AND superseded=0)
             AND NOT EXISTS(SELECT 1 FROM inbox_outcome WHERE parent_id=o.id AND state<>'stopped')",
            [prompt],
            |r| Ok(base::TaskId::from_row(r.get(0)?)),
        )
        .optional()?)
}

async fn capture(hub: &Hub, prompt: String) -> Result<Option<super::Candidate>> {
    let task = hub.store.read(move |db| capture_task(db, &prompt)).await?;
    let Some(task) = task else { return Ok(None) };
    let candidate = hub.workplace.candidate(task).await?;
    Ok(candidate.changed.then_some(candidate))
}

async fn settle(
    hub: &Arc<Hub>,
    id: SessionId,
    prompt: &str,
    answer: Option<&str>,
    error: Option<&str>,
    uncertain: bool,
) {
    let prompt = prompt.to_owned();
    let answer = answer.map(|s| clip(s, 48_000).text.to_owned());
    let error = error.map(|s| clip(s, 4096).text.to_owned());
    let candidate = if error.is_none() && answer.as_deref().is_some_and(|s| !s.trim().is_empty()) {
        capture(hub, prompt.clone()).await
    } else {
        Ok(None)
    };
    let recovery_id = prompt.clone();
    let result = hub
        .store
        .write(move |db| {
            let mut effects = Effects::default();
            let row = db
                .query_row(
                    "SELECT outcome_id,generation,revision,event_id,purpose,handoff FROM inbox_delivery
             WHERE session_id=?1 AND id=?2 AND state IN ('sending','accepted')",
                    params![id.get(), prompt],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, String>(4)?, r.get::<_, Option<String>>(5)?)),
                )
                .optional()?;
            let Some((outcome, generation, revision, source, purpose, handoff)) = row else { return Ok(None) };
            let mut w = work(db, outcome)?;
            let eligible = candidate.as_ref().is_ok_and(Option::is_some) && capture_task(db, &prompt)? == Some(w.task);
            let state = if uncertain {
                "uncertain"
            } else if error.is_some() {
                "failed"
            } else {
                "done"
            };
            db.execute("UPDATE inbox_delivery SET state=?2 WHERE id=?1", params![prompt, state])?;
            if w.owner != id || w.generation != generation || w.revision != revision || !w.live() {
                let text = answer.as_deref().unwrap_or("The previous attempt ended after the work changed.");
                let e = event(db, &w, "activity", Some(id), text, Some(source))?;
                db.execute("UPDATE inbox_event SET stale=1 WHERE id=?1", [e])?;
            } else if let Some(error) = error {
                w.revision += 1;
                let reason = if uncertain { format!("Delivery uncertain. Check the conversation before continuing. {error}") } else { error };
                db.execute("UPDATE inbox_outcome SET state='recovery',revision=?2 WHERE id=?1", params![outcome, w.revision])?;
                db.execute("UPDATE inbox_delivery SET state='cancelled' WHERE outcome_id=?1 AND state='waiting'", [outcome])?;
                let failed = event(db, &w, "recovery", None, &reason, Some(source))?;
                actions::notify(db, &w, failed, true)?;
            } else if let Some(note) = handoff {
                ledger::replace(db, &mut w, &note)?;
                effects.listed.push((w.task, w.owner));
            } else if let Some(text) = answer.as_deref().filter(|s| !s.trim().is_empty()) {
                let repeats: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM inbox_event WHERE id=?1 AND text=?2 AND id>?3)", params![w.result, text, source], |r| r.get(0))?;
                if eligible && let Ok(Some(snapshot)) = candidate {
                    actions::present(db, &w, actions::Submission {
                        source, output: text, evidence: "", inputs: &[], candidate: snapshot,
                        gaps: "This snapshot accompanies the agent’s final answer. Checks in the answer are agent-reported.",
                    }, &mut effects)?;
                } else if !repeats {
                    // A submitted result already answers that request. Keep
                    // the agent's sign-off available without a second card.
                    // An explicit question still gets its personal reply.
                    let delivered: bool = db.query_row(
                        "SELECT EXISTS(SELECT 1 FROM inbox_event e JOIN inbox_event origin ON origin.id=e.source_id
                            WHERE e.id=?1 AND e.source_id=?2 AND origin.kind<>'message')",
                        params![w.result,source], |row| row.get(0))?;
                    let kind = if purpose == "user" && !delivered { "reply" } else { "activity" };
                    let e = event(db, &w, kind, Some(id), text, Some(source))?;
                    if let Err(error) = candidate {
                        event(db, &w, "activity", None, &format!("No snapshot was saved. {}", error.message()), Some(e))?;
                    }
                    if purpose == "assignment" && w.result.is_none() && ledger::open_decisions(db, w.id)? == 0 {
                        actions::notify(db, &w, e, true)?;
                    }
                }
            } else if matches!(purpose.as_str(), "user" | "assignment") && w.result.is_none() && ledger::open_decisions(db, w.id)? == 0 {
                event(db, &w, "activity", Some(id), "Turn ended without an answer or result.", Some(source))?;
            }
            Ok(Some(effects))
        })
        .await;
    match result {
        Ok(Some(effects)) => effects.publish(&Sessions(hub.clone())),
        Ok(None) => {}
        Err(error) => {
            tracing::error!(?error, "Inbox outcome could not be recorded");
            let result = hub
                .store
                .write(move |db| {
                    let outcome = db
                        .query_row(
                            "UPDATE inbox_delivery SET state='uncertain'
                    WHERE id=?1 AND state IN ('sending','accepted') RETURNING outcome_id",
                            [recovery_id],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if let Some(outcome) = outcome {
                        let mut w = work(db, outcome)?;
                        if w.live() && w.owner == id {
                            w.revision += 1;
                            db.execute("UPDATE inbox_outcome SET state='recovery',revision=?2 WHERE id=?1", params![w.id, w.revision])?;
                            event(db, &w, "recovery", None, "The turn ended but its result was not confirmed. Inspect the conversation and files before continuing.", None)?;
                        }
                    }
                    Ok(())
                })
                .await;
            if let Err(error) = result {
                tracing::error!(?error, "Could not record Inbox recovery");
            }
            hub.bus.publish(Topic::Inbox);
            wake(hub);
        }
    }
}
