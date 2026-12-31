use super::{Leads, model::*};
use base::{Error, Millis, Result, TaskResource};
use serde_json::{Value, json};
use std::time::Duration;
use work::State as TaskState;

const SETTLE: Duration = Duration::from_secs(90);

impl Leads {
    pub(super) async fn close_goal(
        &self,
        goal: &mut Goal,
        candidate: String,
        remote: Option<String>,
        key: &str,
    ) -> Result<()> {
        if goal.candidate != candidate
            || goal.question.is_some()
            || !goal
                .proof
                .as_ref()
                .is_some_and(|p| p.accepted && !p.stale && p.candidate == candidate)
        {
            return Err(Error::conflict(
                "Resolve any question and accept the current result first.",
            ));
        }
        let id = goal.task;
        let mut tasks = Vec::new();
        for task in goal.workers.iter().map(|w| w.task).chain([id]) {
            if self.sessions.running(task) + self.terminals.running(task) + self.apps.running(task)
                > 0
            {
                return Err(Error::conflict(
                    "Let the team finish and stop running apps and terminals before closing.",
                )
                .code("running-work"));
            }
            if self.work.task(task).await?.state != TaskState::Finished {
                tasks.push(task);
            }
        }
        if goal.closed.is_none() {
            let _open = self.work.hold(id)?;
            if self.clean(id, &goal.branch).await? != candidate {
                return Err(stale());
            }
            if let Some(remote) = &remote {
                let _working = self.work.working(id, work::Phase::Pushing);
                let tip = git::Oid::from_hex(candidate.as_bytes()).ok_or_else(stale)?;
                self.tree(id).await?.push_candidate(&goal.branch, tip, remote).await?;
                goal.published =
                    Some(Publication { candidate: candidate.clone(), remote: remote.clone() });
            }
            goal.closed = Some(Closure { tasks, remote, at: Millis::now().0 });
            // Keep the exact set for Undo before closing anything. In a partial
            // close the user can resume locally, without another push.
            self.record(goal, key.into(), None).await?;
        }
        let closure = goal.closed.as_ref().ok_or_else(stale)?;
        // Close the parent last so a failure stays visible on Desk.
        for task in &closure.tasks {
            self.work.finish_task(*task, work::Consent::default()).await?;
            if self.work.settled(*task, SETTLE).await?.state != TaskState::Finished {
                return Err(Error::conflict(format!(
                    "Check task {task} before finishing the close."
                )));
            }
        }
        goal.moment(
            MomentKind::Closed,
            if closure.remote.is_some() { "Pushed and closed" } else { "Closed locally" }.into(),
            None,
        );
        Ok(())
    }

    pub(super) async fn reopen_goal(&self, goal: &mut Goal) -> Result<()> {
        let closure = goal.closed.as_ref().ok_or_else(stale)?;
        for task in &closure.tasks {
            let writer = (*task == goal.task).then_some(goal.session);
            self.sessions.reserve_checkout(*task, writer).await?;
            let work = self.work.reopen_task(*task).await?;
            if work.state != TaskState::Ready
                && self.work.settled(*task, SETTLE).await?.state != TaskState::Ready
            {
                return Err(Error::conflict(format!(
                    "Check task {task} before reopening the rest of the goal."
                )));
            }
        }
        goal.closed = None;
        goal.moment(MomentKind::Reopened, "Reopened locally".into(), None);
        Ok(())
    }
}

pub(super) fn recent(db: &store::Connection) -> store::Outcome<Vec<Value>> {
    let mut statement = db.prepare_cached(
        "SELECT t.id,t.name,l.revision,json_extract(l.card,'$.session'),json_extract(l.card,'$.published'),p.id
         FROM lead l JOIN task t ON t.id=l.task_id JOIN repo r ON r.id=t.repo_id JOIN project p ON p.id=r.project_id
         WHERE json_extract(l.card,'$.closed') IS NOT NULL AND t.finished_at IS NOT NULL AND p.archived_at IS NULL
         ORDER BY json_extract(l.card,'$.closed') DESC LIMIT 5")?;
    let rows = statement.query_map([], |row| Ok(json!({"task":row.get::<_,i64>(0)?, "title":row.get::<_,String>(1)?,
        "revision":row.get::<_,u32>(2)?, "session":row.get::<_,i64>(3)?, "published":row.get::<_,bool>(4)?, "project":row.get::<_,i64>(5)?})))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}
