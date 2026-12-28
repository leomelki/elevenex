//! Taking checkouts from the pool and giving them back.

use super::{Found, Look, debris, look, make_folder, pool, pool::Slot};
use crate::{
    Work,
    setup::{Halt, Start},
    task::{Issue, Row, path_text},
};
use base::{Error, Millis, Result, WorktreeId, digest_hex};
use git::{Exclusive, Oid, Registered, Repository, Status, Target, Worktree};
use std::{
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use store::params;

/// Keeps paths short on Windows, where many tools stop at 260 characters.
const LONGEST_NAME: usize = 32;

/// Leave a checkout without a branch, for whichever task comes next. The error
/// is why it must stay as it is.
///
/// `status` may be a moment old: switching looks again, and refuses.
pub(crate) async fn put_to_rest(
    worktree: &Worktree,
    turn: &Exclusive,
    status: &Status,
    locked: bool,
) -> Result<Oid, String> {
    if status.total > 0 {
        let files = if status.total == 1 { "file is" } else { "files are" };
        return Err(format!("{} {files} not committed.", status.total));
    }
    if let Some(operation) = status.operation {
        return Err(format!("A {} is in progress.", operation.name()));
    }
    if locked {
        return Err("The workspace is locked.".to_owned());
    }
    let Some(commit) = status.head.commit else {
        return Err("Its branch has no commit yet.".to_owned());
    };
    // Also when it is detached already, because that looks for edits again.
    match worktree.switch(turn, Target::Commit(commit)).await {
        Ok(_) => Ok(commit),
        Err(error) => Err(error.message().to_owned()),
    }
}

impl Work {
    /// Free checkouts that are exactly as their last task left them. On the
    /// way, forgets those whose folder was deleted.
    pub(crate) async fn free_slots(
        &self,
        row: &Row,
        repository: &Repository,
        turn: &Exclusive,
        listed: &[Registered],
    ) -> Result<Vec<Slot>> {
        let common = row.common_dir.clone();
        let mut free = Vec::new();
        for slot in self.0.store.read(move |db| pool::unowned(db, &common)).await? {
            let real = listed.iter().find(|entry| entry.root == slot.path);
            let as_left = |entry: &Registered| {
                entry.head.branch.is_none()
                    && entry.head.commit == slot.rest
                    && slot.rest.is_some()
                    && entry.locked.is_none()
            };
            match real {
                Some(entry) if !entry.missing && !slot.building => {
                    // Otherwise somebody works there without telling us.
                    if as_left(entry) {
                        free.push(slot);
                    }
                }
                Some(entry) if entry.locked.is_some() && !slot.building => {}
                // Deleted, never finished, or not known to Git any more. If one
                // of them cannot be cleaned up, that is no reason to stop here.
                _ => {
                    if let Err(error) = self.give_up(&slot, repository, turn).await {
                        tracing::warn!(?error, path = ?slot.path, "a workspace was not cleaned up");
                    }
                }
            }
        }
        Ok(free)
    }

    /// Whether the files are those of the commit a task's checkout was just put
    /// on. Git reports success even if it could not replace some of them, for
    /// example because a program has one open on Windows, and the task would
    /// begin with another task's file. Files somebody edited since the checkout
    /// was reserved are not leftovers, but theirs, and stay.
    pub(crate) async fn is_complete(&self, worktree: &Worktree, slot: &Slot) -> Result<bool> {
        let status = worktree.status().await?;
        if status.is_clean() {
            return Ok(true);
        }
        if slot.building {
            return Ok(false);
        }
        let (root, reserved) = (worktree.root().to_path_buf(), slot.used_at);
        let looked = tokio::task::spawn_blocking(move || {
            status.changes.iter().any(|change| {
                let file = change.path.within(&root);
                let found = file.and_then(|file| std::fs::symlink_metadata(file).ok());
                let changed = found.and_then(|found| found.modified().ok());
                let changed = changed.and_then(|at| at.duration_since(UNIX_EPOCH).ok());
                changed.is_some_and(|at| at.as_millis() > u128::from(reserved.0.unsigned_abs()))
            })
        });
        looked
            .await
            .map_err(|error| Error::internal("A look at files stopped.").source_error(error))
    }

    /// What is in this checkout is only what Git could not replace.
    pub(crate) async fn scrap(
        &self,
        slot: Slot,
        repository: &Repository,
        turn: &Exclusive,
    ) -> Result<()> {
        let id = slot.id;
        let write = self.0.store.write(move |db| {
            db.execute("UPDATE worktree SET building = 1 WHERE id = ?1", [id.get()])?;
            Ok(())
        });
        write.await?;
        self.give_up(&Slot { building: true, ..slot }, repository, turn).await
    }

    /// A task does not need this checkout after all, or no task ever did. It
    /// goes back to the pool if it is clean. If not, it stays on disk and is
    /// not tried again. What is left of one that was never finished, or
    /// was deleted, is cleaned up.
    pub(crate) async fn give_up(
        &self,
        slot: &Slot,
        repository: &Repository,
        turn: &Exclusive,
    ) -> Result<()> {
        let common = path_text(repository.common_dir())?;
        let rest = match self.find_checkout(&slot.path, &common).await {
            _ if slot.building => match debris::clear(repository.common_dir(), &slot.path).await {
                Ok(()) => return self.drop_slot(slot.id).await,
                // A program has a file open. It is still marked as unfinished,
                // so the next task tries again.
                Err(error) => {
                    tracing::warn!(?error, path = ?slot.path, "an unfinished workspace remains");
                    slot.rest
                }
            },
            Found::Ours(worktree) => {
                let status = worktree.status().await?;
                // Commits somebody made without a branch must stay findable.
                let known = status.head.branch.is_some() || status.head.commit == slot.rest;
                match known {
                    true => put_to_rest(&worktree, turn, &status, false).await.ok(),
                    false => None,
                }
            }
            Found::Missing | Found::Changed => {
                match self.unregister(repository, turn, &slot.path).await {
                    Ok(()) => return self.drop_slot(slot.id).await,
                    // Still registered. The row says it is ours to forget later.
                    Err(error) => {
                        tracing::info!(?error, path = ?slot.path, "a workspace was not forgotten");
                        slot.rest
                    }
                }
            }
            Found::Unclear(_) => slot.rest,
        };
        let (id, rest) = (slot.id, rest.map(|commit| commit.to_string()));
        let write = self.0.store.write(move |db| {
            db.execute("UPDATE task SET worktree_id = NULL WHERE worktree_id = ?1", [id.get()])?;
            db.execute(
                "UPDATE worktree SET rest_commit = ?2, used_at = ?3 WHERE id = ?1",
                params![id.get(), rest, Millis::now().0],
            )?;
            Ok(())
        });
        write.await
    }

    /// The folder is gone, or is not this checkout any more. Its branch is free
    /// for others once Git knows that.
    pub(crate) async fn unregister(
        &self,
        repository: &Repository,
        turn: &Exclusive,
        path: &Path,
    ) -> Result<()> {
        match look(path).await {
            Look::Missing => repository.forget_missing(turn, path).await,
            _ => debris::forget(repository.common_dir(), path).await,
        }
    }

    pub(crate) async fn drop_slot(&self, id: WorktreeId) -> Result<()> {
        let write = self.0.store.write(move |db| {
            db.execute("DELETE FROM worktree WHERE id = ?1", [id.get()])?;
            Ok(())
        });
        write.await
    }

    /// Choose a folder for a new checkout and write it down before it exists.
    pub(crate) async fn new_slot(
        &self,
        row: &Row,
        repository: &Repository,
        listed: &[Registered],
    ) -> Result<Slot> {
        let (home, name) = self.home(row, repository).await?;
        for number in 1u32.. {
            let path = home.join(format!("{name}-{number}"));
            let registered = listed.iter().any(|entry| entry.root == path);
            // Anything there, even an unreadable link, is somebody else's.
            let exists = !matches!(
                tokio::fs::symlink_metadata(&path).await,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound
            );
            if registered || exists {
                continue;
            }
            let (common, text) = (row.common_dir.clone(), path_text(&path)?);
            let write = self.0.store.write(move |db| {
                if pool::is_known(db, &text)? {
                    return Ok(None);
                }
                db.execute(
                    "INSERT INTO worktree (common_dir, path, building, created_at, used_at)
                     VALUES (?1, ?2, 1, ?3, ?3)",
                    params![common, text, Millis::now().0],
                )?;
                Ok(Some(WorktreeId::from_row(db.last_insert_rowid())))
            });
            if let Some(id) = write.await? {
                return Ok(Slot { id, path, building: true, rest: None, used_at: Millis::now() });
            }
        }
        Err(Error::internal("No folder was free for a workspace."))
    }

    /// `.worktrees/<repository>` next to the repository: on the same disk, not
    /// inside it, where tools would find every file twice, and short.
    async fn home(&self, row: &Row, repository: &Repository) -> Result<(PathBuf, String)> {
        let top = repository.main_root().unwrap_or(repository.common_dir()).to_path_buf();
        let name = folder_name(&row.repo_name);
        let beside = top.parent().map(|parent| parent.join(".worktrees").join(&name));
        let digest = digest_hex([row.common_dir.as_bytes()]);
        let ours = self.0.data.join("worktrees").join(format!("{name}-{}", &digest[..8]));
        let made = tokio::task::spawn_blocking(move || -> Result<PathBuf> {
            let home = match beside {
                Some(beside) if make_folder(&beside)? => beside,
                _ if make_folder(&ours)? => ours,
                _ => {
                    return Err(Error::conflict(format!(
                        "{} cannot be written, so there is no place for a workspace.",
                        ours.display()
                    ))
                    .code("no-workspace-folder"));
                }
            };
            Ok(git::canonical(&home)?)
        });
        let home = made.await.map_err(|error| {
            Error::internal("A folder could not be prepared.").source_error(error)
        })??;
        Ok((home, name))
    }

    /// Give up a folder that is gone or is not the task's checkout any more,
    /// and go back to the branch or commit it was on.
    pub(crate) async fn leave_folder(
        &self,
        row: &Row,
        repository: &Repository,
        turn: &Exclusive,
    ) -> Result<(), Halt> {
        let Some(path) = row.checkout() else { return Ok(()) };
        self.unfollow(row.id).await;
        let listed = repository.worktrees().await?;
        let entry = listed.iter().find(|entry| entry.root == path);
        // Git remembers what was checked out there, also after a person or an
        // agent switched to something else.
        let start = match entry.map(|entry| (&entry.holds, entry.head.commit)) {
            Some((Some(branch), _)) => Start::Branch(format!("refs/heads/{branch}")),
            Some((None, Some(commit))) => Start::Snapshot(commit.to_string()),
            _ => Start::back(row),
        };
        if let (Some(entry), Some(_)) = (entry, row.worktree) {
            if entry.missing && entry.locked.is_some() {
                let branch = entry.holds.clone().unwrap_or_default();
                let path = path.display().to_string();
                return Err(Issue::Unreachable { branch, path }.into());
            }
            self.unregister(repository, turn, path).await?;
        }
        let mut setup = row.setup.clone();
        setup.start = start;
        setup.plan = None;
        let setup = serde_json::to_string(&setup).map_err(Error::from)?;
        let (id, worktree) = (row.id, row.worktree.map(WorktreeId::get));
        let write = self.0.store.write(move |db| {
            db.execute("DELETE FROM worktree WHERE id = ?1", [worktree])?;
            db.execute(
                "UPDATE task SET worktree_id = NULL, external = 0, path = NULL, setup = ?2
                 WHERE id = ?1",
                params![id.get(), setup],
            )?;
            Ok(())
        });
        Ok(write.await?)
    }
}

/// A repository's name as a short folder name that needs no quotes anywhere.
fn folder_name(name: &str) -> String {
    let mut short = String::new();
    for c in name.chars().flat_map(char::to_lowercase) {
        if short.len() >= LONGEST_NAME {
            break;
        }
        match c {
            'a'..='z' | '0'..='9' | '.' | '_' | '-' => short.push(c),
            _ if !short.ends_with('-') => short.push('-'),
            _ => {}
        }
    }
    // Windows drops a dot at the end, and one at the start hides the folder.
    let short = short.trim_matches(['-', '.']);
    if short.is_empty() { "repository".to_owned() } else { short.to_owned() }
}

#[cfg(test)]
mod tests {
    use super::folder_name;

    #[test]
    fn makes_short_folder_names() {
        for (name, folder) in [
            ("elevenex", "elevenex"),
            ("My Project (old)", "my-project-old"),
            (".config", "config"),
            ("日本語", "repository"),
        ] {
            assert_eq!(folder_name(name), folder);
        }
        assert!(folder_name(&"long-name-".repeat(9)).len() <= 32);
    }
}
