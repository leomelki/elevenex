//! The background work between accepting a task and working in it.

use super::{Plan, Setup, occupy::Attempt};
use crate::{
    Work,
    checkout::Found,
    task::{Issue, Row, State, Step},
};
use base::{Error, Millis, Result, TaskId};
use git::{Exclusive, Repository};
use std::time::Duration;
use store::params;

/// Why preparing did not get to the end.
#[derive(Debug)]
pub(crate) enum Halt {
    /// The task is no longer being prepared. Nothing to say.
    Over,
    Issue(Issue),
}
impl From<Issue> for Halt {
    fn from(issue: Issue) -> Self {
        Self::Issue(issue)
    }
}
impl From<Error> for Halt {
    fn from(error: Error) -> Self {
        tracing::warn!(?error, "a task could not be prepared");
        Self::Issue(Issue::other(&error))
    }
}

/// Long enough for a few large checkouts before this one.
const PATIENCE: Duration = Duration::from_secs(2 * 3600);

impl Work {
    /// Prepare a task in the background, if it is waiting for that. Calling it
    /// more often than needed does nothing.
    pub(crate) fn begin(&self, id: TaskId) {
        if self.0.hooks().is_none() {
            return;
        }
        let work = self.clone();
        self.0.life.spawn(async move {
            let turn = work.0.turn(id);
            let _alone = turn.clone().alone().await;
            let mut waiting = turn.called_off.subscribe();
            let called_off = async { drop(waiting.wait_for(|waiting| *waiting > 0).await) };
            tokio::select! {
                biased;
                () = called_off => {}
                outcome = Box::pin(work.prepare(id)) => {
                    if let Err(Halt::Issue(issue)) = outcome {
                        work.fail(id, State::Preparing, issue).await;
                    }
                }
            }
        });
    }

    async fn prepare(&self, id: TaskId) -> Result<(), Halt> {
        let mut row = self.preparing(id).await?;
        if row.start.as_ref().is_some_and(|start| !start.attached) {
            // The conversation that the message is for comes first.
            return Err(Halt::Over);
        }
        let repository = self.open_repository(&row.repo_path, &row.common_dir).await?;
        if let Some(path) = row.checkout() {
            // It was in place before: a crash while conversations were opened,
            // a folder that came back, or files kept from when it was closed.
            match self.find_checkout(path, &row.common_dir).await {
                Found::Ours(_) => return Box::pin(self.settle(&row, &repository)).await,
                Found::Unclear(error) => return Err(error.into()),
                Found::Changed if !row.setup.consent.leave_folder => {
                    let path = path.display().to_string();
                    return Err(Issue::FolderChanged { path }.into());
                }
                Found::Missing | Found::Changed => {
                    let turn = self.turn(&row, &repository).await?;
                    self.leave_folder(&row, &repository, &turn).await?;
                }
            }
            row = self.preparing(id).await?;
        }
        let beside = self.fetch_beside(&row, &repository).await?;
        let known = beside.as_ref().map(|beside| beside.known);
        let plan = Box::pin(self.plan(&row, &repository, known)).await?;
        self.save_plan(&row, &plan).await?;
        self.0.reach("planned").await;
        let turn = self.turn(&row, &repository).await?;
        // It may have waited for hours.
        let row = self.preparing(id).await?;
        self.enter(&row, Step::Checkout).await?;
        Box::pin(Attempt::new(self, row, plan, &repository, turn).await?.run()).await?;
        let mut row = self.preparing(id).await?;
        if let Some(beside) = beside
            && self.keep_up(&row, beside, &repository).await
        {
            row = self.preparing(id).await?;
        }
        Box::pin(self.settle(&row, &repository)).await
    }

    /// The task as it is now, unless something else has been decided about it.
    pub(super) async fn preparing(&self, id: TaskId) -> Result<Row, Halt> {
        match self.row(id).await {
            Ok(row) if row.state == State::Preparing && !row.project_archived => Ok(row),
            Ok(_) => Err(Halt::Over),
            Err(error) if error.has_code("missing-task") => Err(Halt::Over),
            Err(error) => Err(error.into()),
        }
    }

    /// Show where preparing is.
    pub(super) async fn enter(&self, row: &Row, step: Step) -> Result<(), Halt> {
        if row.step == Some(step) {
            return Ok(());
        }
        let id = row.id;
        let write = self.0.store.write(move |db| {
            Ok(db
                .prepare_cached("UPDATE task SET step = ?2 WHERE id = ?1 AND state = 'preparing'")?
                .execute(params![id.get(), step.as_str()])?)
        });
        if write.await? == 0 {
            return Err(Halt::Over);
        }
        self.0.announce(id);
        Ok(())
    }

    async fn save_plan(&self, row: &Row, plan: &Plan) -> Result<(), Halt> {
        if row.setup.plan.as_ref() == Some(plan) {
            return Ok(());
        }
        let mut setup = row.setup.clone();
        setup.plan = Some(plan.clone());
        let (id, setup) = (row.id, serde_json::to_string(&setup).map_err(Error::from)?);
        let write = self.0.store.write(move |db| {
            let sql = "UPDATE task SET setup = ?2 WHERE id = ?1 AND state = 'preparing'";
            Ok(db.prepare_cached(sql)?.execute(params![id.get(), setup])?)
        });
        if write.await? == 0 { Err(Halt::Over) } else { Ok(()) }
    }

    /// Wait until nothing else changes the repository, and say so.
    async fn turn(&self, row: &Row, repository: &Repository) -> Result<Exclusive, Halt> {
        let purpose = || format!("preparing “{}”", row.name);
        match repository.exclusive(purpose(), Duration::ZERO).await {
            Ok(turn) => return Ok(turn),
            Err(error) if !error.has_code("repository-busy") => return Err(error.into()),
            Err(_) => {}
        }
        self.enter(row, Step::Waiting).await?;
        Ok(repository.exclusive(purpose(), PATIENCE).await?)
    }

    /// The checkout is in place. Let conversations in, and the task is ready.
    async fn settle(&self, row: &Row, repository: &Repository) -> Result<(), Halt> {
        let id = row.id;
        self.enter(row, Step::Sessions).await?;
        self.0.reach("arrived").await;
        self.resume_resources(id);
        // So that comparing with the start works even after the branch it began
        // from was rewritten and Git has cleaned up.
        let pin = async {
            let Some(commit) = row.start_commit else { return };
            if let Err(error) = repository.pin(&format!("tasks/{id}/start"), commit).await {
                tracing::warn!(?error, task = %id, "the starting commit is not protected");
            }
        };
        let settled = async {
            match self.0.hooks() {
                Some(hooks) => hooks.conversations.settle(id).await,
                None => Ok(()),
            }
        };
        let ((), (), settled) = tokio::join!(pin, self.refollow(id), settled);
        settled?;
        self.0.reach("settled").await;

        let setup = Setup::new(row.setup.start.clone());
        let setup = serde_json::to_string(&setup).map_err(Error::from)?;
        let write = self.0.store.write(move |db| {
            Ok(db.execute(
                "UPDATE task SET state = 'ready', step = NULL, issue = NULL, setup = ?2,
                        updated_at = ?3 WHERE id = ?1 AND state = 'preparing'",
                params![id.get(), setup, Millis::now().0],
            )?)
        });
        if write.await? > 0 {
            self.0.announce(id);
        }
        Ok(())
    }

    /// Record why a task needs a person, unless it has moved on by itself.
    pub(crate) async fn fail(&self, id: TaskId, from: State, issue: Issue) {
        // What fails because the engine is closing continues at the next start.
        if self.0.life.ended() {
            return;
        }
        let write = self.0.store.write(move |db| {
            Ok(db.execute(
                "UPDATE task SET state = 'failed', issue = ?3, updated_at = ?4,
                        step = CASE WHEN ?2 = 'preparing' THEN step END
                 WHERE id = ?1 AND state = ?2",
                params![id.get(), from.as_str(), serde_json::to_string(&issue)?, Millis::now().0],
            )?)
        });
        match write.await {
            Ok(0) => {}
            Ok(_) => self.0.announce(id),
            Err(error) => tracing::error!(?error, task = %id, "a failed task was not recorded"),
        }
    }
}
