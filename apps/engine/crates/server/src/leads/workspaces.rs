//! A worker can give its checkout back while its session, branch and result
//! remain part of the team. All transitions run under the goal's turn.

use super::{Leads, model::*, repos::SETTLE};
use base::{Error, Result, SessionId, TaskId, TaskResource, Topic};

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
