use super::{Leads, model::*, repos::SETTLE};
use base::{Error, Millis, Result};
use futures_util::future::join_all;
use serde_json::{Value, json};
use work::State as TaskState;

/// A finished repository and where a person wants it published.
type Publish = (Root, String);

impl Leads {
    /// Where each repository would be pushed, home first. None for one that was already, or that
    /// the goal left as it was: an empty branch helps nobody.
    pub(super) async fn destinations(
        &self,
        goal: &Goal,
        publishing: bool,
    ) -> Vec<(Root, Option<String>)> {
        join_all(goal.roots().into_iter().map(async |root| {
            let is_home = root.task == goal.task;
            let published = if is_home {
                goal.published.as_ref()
            } else {
                goal.others()
                    .iter()
                    .find(|r| r.task == root.task)
                    .and_then(|r| r.published.as_ref())
            };
            let done = published.is_some_and(|known| known.candidate == root.candidate);
            let wanted =
                publishing && !done && (is_home || self.changed(&root).await.unwrap_or_default());
            if !wanted {
                return (root, None);
            }
            let remote = match self.tree(root.task).await {
                Ok(tree) => tree.candidate_remote(&root.branch).await.ok(),
                Err(_) => None,
            };
            (root, remote)
        }))
        .await
    }

    fn publishes(
        goal: &Goal,
        remote: Option<&String>,
        remotes: &[Destination],
    ) -> Result<Vec<Publish>> {
        let mut wanted: Vec<Publish> = Vec::new();
        if let Some(remote) = remote {
            wanted.push((goal.root(None)?, remote.clone()));
        }
        for Destination { repo, remote } in remotes {
            let root = goal.root(Some(*repo))?;
            if wanted.iter().any(|(known, _)| known.task == root.task) {
                return Err(Error::invalid("Name one remote for each repository."));
            }
            wanted.push((root, remote.clone()));
        }
        Ok(wanted)
    }

    /// Push one after the other. What was pushed is recorded at once: it cannot be taken back,
    /// whatever happens to the next.
    async fn push_all(&self, goal: &mut Goal, wanted: &[Publish], key: &str) -> Result<()> {
        if wanted.len() > 1 {
            // Find what can be known before anything is published.
            for (root, remote) in wanted {
                let found = self.tree(root.task).await?.candidate_remote(&root.branch).await;
                if !found.as_ref().is_ok_and(|found| found == remote) {
                    let reason = found.err().map_or_else(
                        || "Its destination changed.".to_owned(),
                        |error| error.message().to_owned(),
                    );
                    return Err(Error::conflict(format!(
                        "Nothing was pushed. {}: {reason}",
                        root.name.as_deref().unwrap_or_default()
                    ))
                    .code("push-incomplete"));
                }
            }
        }
        for (at, (root, remote)) in wanted.iter().enumerate() {
            let pushed = async {
                let _open = self.work.hold(root.task)?;
                let _working = self.work.working(root.task, work::Phase::Pushing);
                let tip = git::Oid::from_hex(root.candidate.as_bytes()).ok_or_else(stale)?;
                self.tree(root.task).await?.push_candidate(&root.branch, tip, remote).await
            };
            if let Err(error) = pushed.await {
                if wanted.len() == 1 {
                    return Err(error);
                }
                let names = |some: &[Publish]| {
                    let names = some.iter().filter_map(|(root, _)| root.name.as_deref());
                    names.collect::<Vec<_>>().join(", ")
                };
                let before = match at {
                    0 => "Nothing was pushed.".to_owned(),
                    _ => format!("Pushed: {}.", names(&wanted[..at])),
                };
                let after = match &wanted[at + 1..] {
                    [] => String::new(),
                    rest => format!(" Not tried: {}.", names(rest)),
                };
                return Err(Error::conflict(format!(
                    "{before} Failed: {}. {}{after} The goal is still open.",
                    names(&wanted[at..=at]),
                    error.message()
                ))
                .code("push-incomplete")
                .source_error(error));
            }
            let (candidate, remote) = (root.candidate.clone(), remote.clone());
            goal.publish(root.task, Publication { candidate, remote });
            if wanted.len() > 1 {
                self.record(goal, key.into(), None).await?;
            }
        }
        Ok(())
    }

    pub(super) async fn close_goal(
        &self,
        goal: &mut Goal,
        candidate: String,
        remote: Option<String>,
        remotes: Vec<Destination>,
        key: &str,
    ) -> Result<()> {
        if goal.candidate != candidate
            || goal.question.is_some()
            || !goal.proof.as_ref().is_some_and(|p| p.accepted && goal.is_proven_by(p))
        {
            return Err(Error::conflict(
                "Resolve any question and accept the current result first.",
            ));
        }
        let others = goal.others().iter().map(|other| other.task);
        let team: Vec<_> =
            goal.workers.iter().map(|w| w.task).chain(others).chain([goal.task]).collect();
        // Copies for a check are of no use later. They close with the goal and stay closed.
        let pinned: Vec<_> =
            goal.workers.iter().flat_map(|w| &w.pins).filter_map(|pin| pin.task).collect();
        let mut tasks = Vec::new();
        for task in pinned.iter().chain(&team).copied() {
            if self.workspace_busy(task) {
                return Err(Error::conflict(
                    "Let the team finish and stop running apps and terminals before closing.",
                )
                .code("running-work"));
            }
            if pinned.contains(&task) {
                continue;
            }
            let facts = self.work.task_facts(task).await?;
            if facts.task.state != TaskState::Finished || facts.released_by == Some(goal.session) {
                tasks.push(task);
            }
        }
        if goal.closed.is_none() {
            let wanted = Self::publishes(goal, remote.as_ref(), &remotes)?;
            if !self.standing(goal).await? {
                return Err(stale());
            }
            self.push_all(goal, &wanted, key).await?;
            goal.closed = Some(Closure { tasks, remote, remotes, at: Millis::now().0 });
            // Keep the exact set for Undo before closing anything. In a partial
            // close the user can resume locally, without another push.
            self.record(goal, key.into(), None).await?;
        }
        let closure = goal.closed.as_ref().ok_or_else(stale)?;
        // Close the parent last so a failure stays visible on Desk.
        for task in pinned.iter().chain(&closure.tasks) {
            self.work.finish_task(*task, work::Consent::default()).await?;
            if self.work.settled(*task, SETTLE).await?.state != TaskState::Finished {
                return Err(Error::conflict(format!(
                    "Check task {task} before finishing the close."
                )));
            }
        }
        goal.moment(
            MomentKind::Closed,
            if closure.published() { "Pushed and closed" } else { "Closed locally" }.into(),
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
