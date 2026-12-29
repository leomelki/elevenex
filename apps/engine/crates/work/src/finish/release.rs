//! What becomes of the checkout of a task that is closed.

use super::{Work, needs_person};
use crate::{
    checkout::{Found, pool, put_to_rest},
    task::{Row, Step},
};
use base::{Error, Result, SessionId, TaskId};
use git::{Exclusive, Oid, Repository};
use std::{path::Path, time::Duration};
use store::params;

/// Longer than any other task may need to get ready.
const PATIENCE: Duration = Duration::from_secs(2 * 3600);

#[derive(Debug)]
pub(super) enum Fate {
    /// Back in the pool, on this commit.
    Free(Oid),
    /// The folder is gone, or is something else by now.
    Gone,
    /// It stays with the task, for this reason.
    Kept(String),
    /// There was none, or it is a person's own.
    Nothing,
}

impl Work {
    /// Record where the task ends and give its checkout back. Whatever cannot
    /// be told for certain keeps the checkout; it never undoes the closing.
    pub(super) async fn release(&self, row: Row) -> Result<Fate> {
        if row.worktree.is_none() && !row.external {
            return Ok(Fate::Nothing);
        }
        let turn = async {
            let repository = self.open_repository(&row.repo_path, &row.common_dir).await?;
            let purpose = format!("closing “{}”", row.name);
            let turn = repository.exclusive(purpose, PATIENCE).await?;
            Ok::<_, Error>((repository, turn))
        };
        let (repository, turn) = match turn.await {
            Ok(turn) => turn,
            Err(error) => return Ok(Fate::Kept(error.message().to_owned())),
        };
        let Some(path) = row.checkout() else {
            // It was called off before the checkout was in place.
            if let Some(worktree) = row.worktree {
                let slot = self.0.store.read(move |db| pool::slot(db, worktree)).await?;
                self.give_up(&slot, &repository, &turn).await?;
            }
            return Ok(Fate::Nothing);
        };
        match self.find_checkout(path, &row.common_dir).await {
            Found::Ours(worktree) => {
                let worktree = if row.setup.managed {
                    match worktree.managed().await {
                        Ok(tree) => tree,
                        Err(error) => return Ok(Fate::Kept(error.message().to_owned())),
                    }
                } else {
                    worktree
                };
                self.release_checkout(&row, &worktree, &turn).await
            }
            Found::Unclear(error) => Ok(Fate::Kept(error.message().to_owned())),
            Found::Missing | Found::Changed => {
                self.release_lost(&row, path, &repository, &turn).await
            }
        }
    }

    async fn release_checkout(
        &self,
        row: &Row,
        worktree: &git::Worktree,
        turn: &Exclusive,
    ) -> Result<Fate> {
        let status = match worktree.status().await {
            Ok(status) => status,
            Err(error) => return Ok(Fate::Kept(error.message().to_owned())),
        };
        let head = &status.head;
        // An interrupted closing may have detached it already. The row still
        // knows the branch, the checkout does not.
        let recorded = row.step == Some(Step::Releasing)
            && head.branch.is_none()
            && head.commit == row.final_commit;
        if !recorded {
            // In the middle of a rebase the branch is still the task's.
            let branch = match status.operation {
                Some(_) => head.branch.as_ref().or(row.branch.as_ref()),
                None => head.branch.as_ref(),
            };
            self.record_end(row, branch.cloned(), head.commit).await?;
            self.pin_end(row.id, worktree.repository(), head.commit).await;
        }
        self.0.reach("recorded").await;
        if row.external {
            return Ok(Fate::Nothing);
        }
        let locked = match worktree.repository().worktrees().await {
            Ok(listed) => {
                listed.iter().any(|entry| entry.root == worktree.root() && entry.locked.is_some())
            }
            Err(error) => return Ok(Fate::Kept(error.message().to_owned())),
        };
        Ok(match put_to_rest(worktree, turn, &status, locked).await {
            Ok(commit) => Fate::Free(commit),
            Err(reason) => Fate::Kept(reason),
        })
    }

    /// Git still knows what was checked out in a folder that is gone.
    async fn release_lost(
        &self,
        row: &Row,
        path: &Path,
        repository: &Repository,
        turn: &Exclusive,
    ) -> Result<Fate> {
        let listed = repository.worktrees().await.unwrap_or_default();
        if let Some(entry) = listed.iter().find(|entry| entry.root == path) {
            let commit = entry.head.commit.or(row.final_commit);
            self.record_end(row, entry.holds.clone(), commit).await?;
            self.pin_end(row.id, repository, commit).await;
            if row.worktree.is_some()
                && let Err(error) = self.unregister(repository, turn, path).await
            {
                tracing::info!(?error, ?path, "a lost workspace is still registered");
            }
        }
        Ok(Fate::Gone)
    }

    async fn record_end(
        &self,
        row: &Row,
        branch: Option<String>,
        commit: Option<Oid>,
    ) -> Result<()> {
        let (id, common) = (row.id, row.common_dir.clone());
        let commit = commit.map(|commit| commit.to_string());
        let write = self.0.store.write(move |db| {
            pool::note_branch(db, id, &common, branch.as_deref())?;
            db.execute(
                "UPDATE task SET step = 'releasing', final_commit = ?2 WHERE id = ?1",
                params![id.get(), commit],
            )?;
            Ok(())
        });
        write.await
    }

    /// Reopening works even if the branch is deleted meanwhile.
    async fn pin_end(&self, id: TaskId, repository: &Repository, commit: Option<Oid>) {
        let Some(commit) = commit else { return };
        if let Err(error) = repository.pin(&format!("tasks/{id}/finish"), commit).await {
            tracing::warn!(?error, task = %id, "the final commit is not protected");
        }
    }

    /// A conversation may close what it created only if nobody could miss it.
    pub(super) async fn check_temporary(&self, row: &Row, creator: SessionId) -> Result<()> {
        if !row.temporary || row.created_by != Some(creator) || row.finish_request.is_some() {
            return Err(needs_person());
        }
        let checkout = self.checkout(row.id).await?;
        if row.worktree.is_none() {
            return Err(needs_person());
        }
        let worktree = self.0.git.worktree(&checkout.path).await?;
        let status = worktree.status_including_submodules().await?;
        if !status.is_clean() || status.operation.is_some() {
            return Err(Error::conflict(
                "The task has uncommitted changes. Leave it open for a person to look at.",
            )
            .code("local-changes"));
        }
        Ok(())
    }
}
