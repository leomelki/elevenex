//! What a person does with a task's branch from the task bar.

use crate::{GitSummary, Work, checkout::pool, task::Row, work::Shared};
use base::{Error, Result, TaskId, Topic};
use git::{Combine, NewCommit, Pick, Worktree};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde::Serialize;
use std::{sync::Arc, time::Duration};

/// What a commit is waiting for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    /// An agent writes the message.
    Writing,
    Committing,
    Pushing,
}

/// Shows a phase for as long as it lives.
pub struct Working {
    work: Work,
    id: TaskId,
    /// Two windows can commit at once; each takes away only its own.
    token: Arc<()>,
}

type Shown = FxHashMap<TaskId, (Phase, Arc<()>)>;
#[derive(Default)]
pub(crate) struct Phases(Mutex<Shown>);

impl Phases {
    pub fn of(&self, id: TaskId) -> Option<Phase> {
        self.0.lock().get(&id).map(|(phase, _)| *phase)
    }
}

impl Working {
    pub fn enter(&self, phase: Phase) {
        self.work.0.phases.0.lock().insert(self.id, (phase, self.token.clone()));
        self.work.0.bus.publish(Topic::Git(self.id));
    }
}
impl Drop for Working {
    fn drop(&mut self) {
        let mut shown = self.work.0.phases.0.lock();
        if shown.get(&self.id).is_some_and(|(_, token)| Arc::ptr_eq(token, &self.token)) {
            shown.remove(&self.id);
        }
        drop(shown);
        self.work.0.bus.publish(Topic::Git(self.id));
    }
}

/// Waiting for the repository, not counting hooks of other commits.
const PATIENCE: Duration = Duration::from_secs(60);
const FETCH: Duration = Duration::from_secs(10 * 60);

/// See [`Work::hold`].
pub struct Hold {
    _shared: Shared,
}

impl Work {
    /// Show what a commit is doing, for steps this crate does not do itself.
    pub fn working(&self, id: TaskId, phase: Phase) -> Working {
        let working = Working { work: self.clone(), id, token: Arc::new(()) };
        working.enter(phase);
        working
    }

    /// Keep a task's checkout in place while something else is changed in it.
    /// Refused while the task is prepared or closed, which waits for the end of
    /// everything that holds it.
    pub fn hold(&self, id: TaskId) -> Result<Hold> {
        self.0.turn(id).share().map(|_shared| Hold { _shared }).ok_or_else(|| {
            Error::unavailable("The workspace is being prepared or closed.").code("task-busy")
        })
    }

    /// A task's checkout for an action. The task cannot be closed meanwhile.
    async fn act(&self, id: TaskId) -> Result<(Worktree, Shared)> {
        let guard = self.0.turn(id).share().ok_or_else(|| {
            Error::unavailable("The workspace is being prepared or closed.").code("task-busy")
        })?;
        let checkout = self.checkout(id).await?;
        Ok((self.0.git.worktree(&checkout.path).await?, guard))
    }

    /// Commit what `commit` describes, and push it if asked to. If only the
    /// push fails, the error is `commit-saved-push-failed`.
    pub async fn commit(&self, id: TaskId, commit: NewCommit, push: bool) -> Result<GitSummary> {
        let work = self.clone();
        self.detached(async move {
            let (worktree, _open) = work.act(id).await?;
            work.commit_in(id, &worktree, commit, push).await?;
            work.git_summary(id).await
        })
        .await
    }

    /// Commit every change in the checkout, staged or not.
    pub async fn commit_all(&self, id: TaskId, message: String, push: bool) -> Result<GitSummary> {
        let work = self.clone();
        self.detached(async move {
            let (worktree, _open) = work.act(id).await?;
            let status = worktree.status().await?;
            if status.is_clean() && status.operation.is_none() {
                return Err(
                    Error::conflict("There is nothing to commit.").code("nothing-to-commit")
                );
            }
            let files =
                status.changes.iter().map(|change| Pick::file(change.path.clone())).collect();
            let commit = NewCommit { message, files, on: status.head.commit };
            work.commit_in(id, &worktree, commit, push).await?;
            work.git_summary(id).await
        })
        .await
    }

    async fn commit_in(
        &self,
        id: TaskId,
        worktree: &Worktree,
        commit: NewCommit,
        push: bool,
    ) -> Result<()> {
        let working = self.working(id, Phase::Committing);
        let turn = worktree.repository().exclusive("committing", PATIENCE).await?;
        let saved = worktree.commit(&turn, commit).await?;
        if !saved.index_updated {
            return Err(Error::conflict(format!(
                "Commit {} was saved, but the index could not be updated. Check staged changes before continuing.",
                saved.id.short()
            )).code("commit-saved-index-failed"));
        }
        drop(turn);
        if push {
            working.enter(Phase::Pushing);
            if let Err(error) = Box::pin(worktree.push()).await {
                let message = format!("The commit was made, but not pushed. {}", error.message());
                return Err(Error::conflict(message)
                    .code("commit-saved-push-failed")
                    .source_error(error));
            }
        }
        Ok(())
    }

    /// Push the current branch where the person's Git settings say.
    pub async fn push(&self, id: TaskId) -> Result<GitSummary> {
        let work = self.clone();
        self.detached(async move {
            let (worktree, _open) = work.act(id).await?;
            let working = work.working(id, Phase::Pushing);
            Box::pin(worktree.push()).await?;
            drop(working);
            work.git_summary(id).await
        })
        .await
    }

    /// Fetch the branch this one follows and combine both. `diverged` means
    /// that a person has to choose how.
    pub async fn sync(&self, id: TaskId, combine: Combine) -> Result<GitSummary> {
        let work = self.clone();
        self.detached(async move {
            let (worktree, _open) = work.act(id).await?;
            // The network first: others need the repository meanwhile.
            worktree.fetch_upstream(FETCH).await?;
            let turn = worktree.repository().exclusive("syncing", PATIENCE).await?;
            let synced = worktree.integrate(&turn, combine).await;
            drop(turn);
            work.0.bus.publish(Topic::Git(id));
            synced?;
            work.git_summary(id).await
        })
        .await
    }

    /// Rename the branch that is checked out, whatever the task began with.
    pub async fn rename_branch(&self, id: TaskId, name: &str) -> Result<GitSummary> {
        let (work, name) = (self.clone(), name.trim().to_owned());
        self.detached(async move {
            let (worktree, _open) = work.act(id).await?;
            let repository = worktree.repository();
            let turn = repository.exclusive("renaming a branch", PATIENCE).await?;
            let from = worktree.head().await?.branch.ok_or_else(|| {
                Error::conflict("The workspace is not on a branch.").code("detached")
            })?;
            let wanted = name.clone();
            let read = work.0.store.read(move |db| {
                let row = Row::load(db, id)?;
                pool::claimant(db, &row.common_dir, &wanted, Some(id))
            });
            if let Some(holder) = read.await? {
                return Err(Error::conflict(format!("The task “{}” uses that name.", holder.name))
                    .code("branch-exists"));
            }
            repository.rename_branch(&turn, &from, &name).await?;
            drop(turn);
            work.0.bus.publish(Topic::Git(id));
            // Also brings the task's row up to date.
            work.git_summary(id).await
        })
        .await
    }
}
