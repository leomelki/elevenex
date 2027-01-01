//! A worker can give its checkout back while its session, branch and result
//! remain part of the team. All transitions run under the goal's turn.
//!
//! Here is also which other checkouts an agent may use, and how a lead gets to
//! use one that came later.

use super::{Leads, model::*, repos::SETTLE};
use base::{Error, Result, SessionId, TaskId, TaskResource, Topic};
use futures_util::future::join_all;
use session::AgentState;
use std::path::PathBuf;
use store::{Connection, Outcome, Store};
use work::Work;

/// The checkouts beside its own that the agent of this task may build and write in:
/// for a lead where the work of its other repositories comes together, for a verifier at work
/// the copies that were made for it. None for anybody else, and none once the goal is closed.
///
/// A task is enough to ask for. While a goal is open nobody but its lead runs in the lead's
/// checkout, and nobody but the assigned conversation in that of a worker.
pub async fn folders(store: &Store, work: &Work, task: TaskId) -> Result<Vec<PathBuf>> {
    let tasks = store.read(move |db| beside(db, task)).await?;
    let found = join_all(tasks.into_iter().map(async |task| (task, work.checkout(task).await)));
    let mut folders = Vec::new();
    for (task, checkout) in found.await {
        match checkout {
            Ok(checkout) => folders.push(checkout.path),
            // The agent can still work, and its tools say what is wrong with that one.
            Err(error) => tracing::debug!(?error, %task, "an agent starts without this checkout"),
        }
    }
    Ok(folders)
}

fn beside(db: &Connection, task: TaskId) -> Outcome<Vec<TaskId>> {
    let mut select = db.prepare_cached(
        "SELECT json_extract(r.value,'$.task')
           FROM lead l, json_each(l.plan,'$.repos') r
           WHERE l.task_id=?1 AND json_extract(l.plan,'$.closed') IS NULL
             AND json_extract(r.value,'$.task')!=?1
         UNION ALL
         SELECT json_extract(p.value,'$.task')
           FROM lead_member m JOIN lead l ON l.task_id=m.lead_id,
             json_each(l.plan,'$.workers') w, json_each(w.value,'$.pins') p
           WHERE m.task_id=?1 AND m.held=0 AND json_extract(l.plan,'$.closed') IS NULL
             AND json_extract(w.value,'$.task')=?1
             AND json_extract(w.value,'$.role')='verifier'
             AND json_extract(w.value,'$.state')='assigned'
             AND json_extract(p.value,'$.task') IS NOT NULL
         LIMIT 64",
    )?;
    let rows = select.query_map([task.get()], |row| row.get(0).map(TaskId::from_row))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

impl Leads {
    pub(super) fn workspace_busy(&self, task: TaskId) -> bool {
        self.sessions.running(task) + self.terminals.running(task) + self.apps.running(task) > 0
    }

    pub(super) async fn release_after_turn(&self, goal: &Goal, worker: &Worker) {
        let mut events = self.bus.subscribe();
        if !self.workspace_busy(worker.task) {
            self.release_worker(goal, worker).await;
            return;
        }
        // A report is an MCP call from inside the turn. Stopping that agent
        // now would lose its final reply and the wake-up for its lead.
        let (lead, task, revision) = (goal.task, worker.task, worker.changed);
        let service = self.clone();
        self.life.spawn(async move {
            while service.workspace_busy(task) {
                let change = events
                    .wait(|topic| match topic {
                        Topic::Session(id, _)
                        | Topic::Terminals(id)
                        | Topic::Apps(id)
                        | Topic::Task(id) => id == task,
                        _ => false,
                    })
                    .await;
                if change.is_none_or(|c| c.topic == Topic::Task(task))
                    && !service
                        .work
                        .task(task)
                        .await
                        .is_ok_and(|t| t.temporary && t.state == work::State::Ready)
                {
                    return;
                }
            }
            let _turn = service.coordination.enter(lead).await;
            if let Ok(goal) = service.read(lead).await
                && goal.closed.is_none()
                && let Ok(current) = goal.worker(task)
                && current.changed == revision
            {
                service.release_worker(&goal, current).await;
            }
        });
    }

    /// An agent is given its folders when it starts, whichever it is. When a repository joins
    /// while the lead's is running, it starts again as soon as it rests and goes on with the
    /// same conversation. Nothing it does is cut off.
    pub(super) async fn renew_after_turn(&self, goal: &Goal) {
        let (lead, session) = (goal.task, goal.session);
        if !self.coordination.outdate(lead) {
            return;
        }
        let mut events = self.bus.subscribe();
        if self.renew(lead).await {
            return;
        }
        let service = self.clone();
        self.life.spawn(async move {
            loop {
                while !service.sessions.is_idle(session) {
                    events.wait(|topic| topic == Topic::Session(lead, session)).await;
                }
                let _turn = service.coordination.enter(lead).await;
                if service.renew(lead).await {
                    return;
                }
            }
        });
    }

    /// False if the lead is at work, so that it has to be tried again.
    async fn renew(&self, lead: TaskId) -> bool {
        let renewed = self.try_renew(lead).await.unwrap_or_else(|error| {
            // It works on as before, and gets its folders with the next start.
            tracing::warn!(?error, %lead, "could not start the agent of a lead again");
            true
        });
        if renewed {
            self.coordination.renewed(lead);
        }
        renewed
    }

    async fn try_renew(&self, lead: TaskId) -> Result<bool> {
        let goal = self.read(lead).await?;
        let before = self.sessions.snapshot(goal.session).await?;
        // Without an agent there is nothing to do. That of a paused goal has left.
        if goal.paused || goal.closed.is_some() || before.agent == AgentState::Off {
            return Ok(true);
        }
        if !self.sessions.is_idle(goal.session) {
            return Ok(false);
        }
        // Nothing may begin between the next look and the end of the process.
        self.sessions.hold_after_report(lead);
        let idle = self.sessions.is_idle(goal.session);
        let left = if idle { self.sessions.reserve_checkout(lead, None).await } else { Ok(()) };
        self.sessions.reserve_checkout(lead, Some(goal.session)).await?;
        left?;
        // A message that was accepted just before is kept, but the queue then waits for a person.
        if !before.paused && self.sessions.snapshot(goal.session).await?.paused {
            self.sessions.resume(goal.session).await?;
        }
        // It looks again at what waits, and the next message finds an agent that is ready.
        self.sessions.prewarm(goal.session).await?;
        Ok(idle)
    }

    async fn release_worker(&self, goal: &Goal, worker: &Worker) {
        // A cleanup failure must never turn a recorded result into a failed
        // assignment. Work rechecks temporary ownership, idle and clean state.
        match self.try_release(goal, worker).await {
            Ok(true) => self.release_pins(goal, &worker.pins).await,
            Ok(false) => {}
            Err(error) => {
                tracing::debug!(?error, task = %worker.task, "leaving worker checkout in place");
            }
        }
    }

    async fn try_release(&self, goal: &Goal, worker: &Worker) -> Result<bool> {
        let task = self.work.task(worker.task).await?;
        if !task.temporary || task.state != work::State::Ready {
            return Ok(false);
        }
        let session = self.sessions.row(worker.session).await?;
        if !matches!(session.status, session::Status::Done | session::Status::Unseen)
            || session.commands != 0
        {
            return Ok(false);
        }
        // The temporary close checks the full working tree under its write
        // lock. Only check the identity here, avoiding a second file scan.
        let expected = worker.tip.as_ref().unwrap_or(&worker.base);
        let head = self.tree(worker.task).await?.head().await?;
        if head.branch.as_deref().unwrap_or_default() != worker.branch
            || head.commit.is_none_or(|tip| tip.to_string() != *expected)
        {
            return Ok(false);
        }
        self.work.finish_temporary(worker.task, goal.session).await?;
        self.work.settled(worker.task, SETTLE).await?;
        Ok(true)
    }

    /// Its checkout, and for a verifier the copies of the other repositories.
    pub(super) async fn restore_worker(&self, owner: SessionId, worker: &Worker) -> Result<()> {
        let pinned = worker.pins.iter().filter_map(|pin| pin.task);
        for task in std::iter::once(worker.task).chain(pinned) {
            self.restore_checkout(owner, task).await?;
        }
        Ok(())
    }

    async fn restore_checkout(&self, owner: SessionId, task: TaskId) -> Result<()> {
        let facts = self.work.task_facts(task).await?;
        if facts.released_by != Some(owner) {
            return Ok(());
        }
        // A restarted engine has no in-memory writer fence for a closed task.
        self.sessions.reserve_checkout(task, None).await?;
        self.work.reopen_temporary(task, owner).await?;
        let ready = self.work.settled(task, SETTLE).await?;
        if ready.state != work::State::Ready {
            let reason =
                ready.setup_issue.map_or_else(|| "Setup is incomplete.".into(), |i| i.message);
            return Err(Error::conflict(format!("Could not restore task {task}. {reason}")));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    /// Goal 1 with repositories at tasks 1, 2 and 3, a verifier in 4 with copies in 5 and 6 and
    /// a builder in 7. Goal 8 has the other repository at task 9.
    async fn goals(state: &str, closed: Value) -> (tempfile::TempDir, Store) {
        let plan = json!({"closed":closed,"repos":[{"task":1},{"task":2},{"task":3}],"workers":[
            {"task":4,"role":"verifier","state":state,"pins":[{"task":5},{"repo":3},{"task":6}]},
            {"task":7,"role":"builder","state":"assigned"}]});
        let other = json!({"closed":null,"repos":[{"task":8},{"task":9}],"workers":[]});
        let held = state != "assigned";
        let folder = testkit::folder().unwrap();
        let store = Store::open(&folder.path().join("engine.db")).await.unwrap();
        store
            .write(move |db| {
                db.execute_batch(
                    "INSERT INTO project (name, created_at, updated_at) VALUES ('p', 0, 0);
                     INSERT INTO repo (project_id, name, path, common_dir, created_at)
                       VALUES (1, 'r', '/r', '/r/.git', 0);",
                )?;
                for task in 1..10 {
                    db.execute(
                        "INSERT INTO task (repo_id, name, branch, state, setup, position, created_at, updated_at)
                         VALUES (1, ?1, ?1, 'ready', '{}', ?1, 0, 0)",
                        [task],
                    )?;
                    db.execute(
                        "INSERT INTO session (task_id, harness, created_at, updated_at)
                         VALUES (?1, 'claude', 0, 0)",
                        [task],
                    )?;
                }
                for (lead, plan) in [(1, plan), (8, other)] {
                    db.execute(
                        "INSERT INTO lead (task_id, revision, plan, card, priority, asked_at)
                         VALUES (?1, 1, ?2, '{}', 0, 0)",
                        store::params![lead, plan.to_string()],
                    )?;
                }
                for task in 1..10 {
                    let (lead, held) = (if task < 8 { 1 } else { 8 }, held && task == 4);
                    db.execute(
                        "INSERT INTO lead_member (task_id, lead_id, session_id, held)
                         VALUES (?1, ?2, ?1, ?3)",
                        store::params![task, lead, held],
                    )?;
                }
                Ok(())
            })
            .await
            .unwrap();
        (folder, store)
    }

    async fn given(store: &Store, task: i64) -> Vec<i64> {
        let task = TaskId::from_row(task);
        let tasks = store.read(move |db| beside(db, task)).await.unwrap();
        tasks.into_iter().map(TaskId::get).collect()
    }

    #[tokio::test]
    async fn only_a_lead_and_its_verifier_at_work_use_other_checkouts() {
        let (_folder, store) = goals("assigned", Value::Null).await;
        assert_eq!(given(&store, 1).await, [2, 3]);
        assert_eq!(given(&store, 4).await, [5, 6]);
        assert_eq!(given(&store, 8).await, [9]);
        for task in [2, 3, 5, 6, 7, 9] {
            assert!(given(&store, task).await.is_empty(), "{task}");
        }
    }

    #[tokio::test]
    async fn they_end_with_the_assignment_and_with_the_goal() {
        for state in ["planned", "blocked", "checked", "failed", "held"] {
            let (_folder, store) = goals(state, Value::Null).await;
            assert!(given(&store, 4).await.is_empty(), "{state}");
            assert_eq!(given(&store, 1).await, [2, 3], "the lead goes on");
        }
        let (_folder, store) = goals("assigned", json!({"at":1,"tasks":[]})).await;
        assert!(given(&store, 1).await.is_empty() && given(&store, 4).await.is_empty());
        assert_eq!(given(&store, 8).await, [9], "another goal is still open");
    }
}
