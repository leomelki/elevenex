//! Starting a person's first message from what is here, while the remote is
//! asked for more.
//!
//! Fetching takes as long as the network does, and the checkout can be made
//! meanwhile. When both are done and the base has moved on, the new branch moves
//! with it: nobody has worked on it yet, and only the files that differ are
//! written. A machine that has not asked its remote for a while may be far
//! behind, so only then the checkout waits a moment for the answer.

use super::{Halt, Start, start::REMOTES};
use crate::{
    Work,
    task::{Row, path_text},
};
use base::{Millis, Result};
use git::{Oid, Repository};
use std::time::{Duration, SystemTime};
use store::params;
use tokio::task::JoinHandle;

/// Asked the remote this recently: what is known is good enough to go on with.
const LATELY: Duration = Duration::from_secs(3600);
/// How much longer than the checkout the answer of a remote may take otherwise.
const PATIENCE: Duration = Duration::from_secs(3);
/// Something else that changes the repository is not worth a longer wait.
const BUSY: Duration = Duration::from_secs(2);

pub(super) struct Beside {
    /// `refs/remotes/…`
    base: String,
    /// Where it was before it was fetched.
    pub known: Oid,
    fetch: JoinHandle<Option<Result<()>>>,
}

impl Work {
    /// Fetch the base of a first message in the background, if it can begin
    /// without. `None` if there is nothing to gain or nothing to begin with.
    pub(super) async fn fetch_beside(
        &self,
        row: &Row,
        repository: &Repository,
    ) -> Result<Option<Beside>, Halt> {
        let setup = &row.setup;
        let Start::New { base, .. } = &setup.start else { return Ok(None) };
        if row.start.is_none() || setup.plan.is_some() || setup.consent.saved.is_some() {
            return Ok(None);
        }
        let base = match base.clone().or_else(|| row.base_ref.clone()) {
            Some(base) => Some(base),
            None => repository.default_base().await?,
        };
        let Some(base) = base.filter(|base| base.starts_with(REMOTES)) else { return Ok(None) };
        let Some(known) = repository.find_ref(&base).await? else { return Ok(None) };
        let (work, source, name) = (self.clone(), repository.clone(), base.clone());
        let fetch = self.0.life.spawn(async move { work.refresh(&source, &name).await });
        Ok(Some(Beside { base, known, fetch }))
    }

    /// Move the new branch to where its base is by now. True if it moved. What
    /// goes wrong leaves it where it began, which is a good start as well.
    pub(super) async fn keep_up(&self, row: &Row, beside: Beside, repository: &Repository) -> bool {
        let Beside { base, known, mut fetch } = beside;
        if !fetch.is_finished() {
            let lately = self.asked_lately(repository, &base).await;
            let patience = if lately { Duration::ZERO } else { PATIENCE };
            match tokio::time::timeout(patience, &mut fetch).await {
                Ok(Ok(Some(Err(error)))) => {
                    tracing::info!(?error, %base, "a base was not fetched beside a start");
                }
                Ok(_) => {}
                // It goes on, for whoever needs the base next.
                Err(_) => return false,
            }
        }
        match self.move_on(row, &base, known, repository).await {
            Ok(moved) => moved,
            Err(error) => {
                tracing::warn!(?error, task = %row.id, "a start stays where it began");
                false
            }
        }
    }

    /// By this engine, or by the person: their Git touches `FETCH_HEAD` with
    /// every fetch, also one that brings nothing. Ours leaves it alone.
    async fn asked_lately(&self, repository: &Repository, base: &str) -> bool {
        let common = repository.common_dir();
        if self.0.fresh.is_fresh(&(common.to_path_buf(), base.to_owned()), LATELY) {
            return true;
        }
        let theirs = async {
            let file = tokio::fs::metadata(common.join("FETCH_HEAD")).await;
            let at = file.and_then(|file| file.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
            at.elapsed().is_ok_and(|age| age < LATELY)
        };
        let moved = async {
            let saved = repository.saved(base).await.ok().flatten();
            let at = saved.and_then(|saved| saved.updated_at);
            let age = at.map(|at| Millis::now().0.saturating_sub(at.0));
            age.and_then(|age| u64::try_from(age).ok())
                .is_some_and(|age| Duration::from_millis(age) < LATELY)
        };
        theirs.await || moved.await
    }

    async fn move_on(
        &self,
        row: &Row,
        base: &str,
        known: Oid,
        repository: &Repository,
    ) -> Result<bool> {
        let (Some(now), Some(path), Some(branch)) =
            (repository.find_ref(base).await?, row.checkout(), row.branch.as_deref())
        else {
            return Ok(false);
        };
        // A history that was rewritten is for the person to look at.
        if now == known || repository.divergence(known, now).await?.ahead > 0 {
            return Ok(false);
        }
        // Only now, because others may use the repository while this one waits.
        let turn = repository.exclusive(format!("preparing “{}”", row.name), BUSY).await?;
        let worktree = self.0.git.worktree(path).await?;
        worktree.combine_candidate(&turn, branch, known, now).await?;
        let (id, path, now) = (row.id, path_text(path)?, now.to_string());
        let write = self.0.store.write(move |db| {
            Ok(db.execute(
                "UPDATE task SET start_commit = ?3, updated_at = ?4
                 WHERE id = ?1 AND path = ?2 AND state = 'preparing'",
                params![id.get(), path, now, Millis::now().0],
            )?)
        });
        Ok(write.await? > 0)
    }
}
