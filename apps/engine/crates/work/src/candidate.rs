//! A task's submitted versions live in private engine data. Each is a small
//! immutable Git pack against the task's protected starting commit. A checkout
//! returned to the pool inherits neither the objects nor their lookup path.

use crate::{Hold, State, Work, checkout::Found};
use base::{Error, Result, TaskId};
use git::{Oid, Repository, Snapshot, Worktree};
use std::{
    io::ErrorKind,
    path::{Path, PathBuf},
};
use tokio::{fs, sync::OwnedMutexGuard};

const RETAIN: usize = 8;

/// Keep both checkout and pack in place through a comparison and blob reads.
pub struct CandidateReader {
    repository: Repository,
    _hold: Hold,
    _guard: OwnedMutexGuard<()>,
}

impl CandidateReader {
    pub fn repository(&self) -> &Repository {
        &self.repository
    }
}

impl Work {
    async fn candidate_checkout(&self, id: TaskId) -> Result<(Worktree, Oid)> {
        let row = self.row(id).await?;
        row.check_open()?;
        let Some(path) = row
            .checkout()
            .filter(|_| row.state == State::Ready && row.setup.managed && !row.external)
        else {
            return Err(changed());
        };
        let Found::Ours(tree) = self.find_checkout(path, &row.common_dir).await else {
            return Err(changed());
        };
        Ok((tree, row.start_commit.ok_or_else(changed)?))
    }

    pub async fn managed_candidate(&self, id: TaskId) -> Result<(Oid, Snapshot)> {
        self.capture_candidate(id, true).await
    }

    /// Validate an acceptance without displacing any earlier submitted result.
    pub async fn current_managed_tree(&self, id: TaskId) -> Result<Oid> {
        Ok(self.capture_candidate(id, false).await?.1.tree)
    }

    async fn capture_candidate(&self, id: TaskId, retain: bool) -> Result<(Oid, Snapshot)> {
        let _hold = self.hold(id)?;
        let _guard = self.0.turn(id).candidates.clone().lock_owned().await;
        let (checkout, base) = self.candidate_checkout(id).await?;
        let folder = self.candidate_folder(id, true).await?.ok_or_else(changed)?;
        let pending = folder.join("pending");
        remove(&pending).await?;
        fs::create_dir(&pending).await?;
        let capture = async {
            let scratch = pending.join("scratch");
            fs::create_dir(&scratch).await?;
            let tree = checkout.candidate_store(scratch).await?;
            let snapshot = tree.local_snapshot().await?;
            if !snapshot.skipped.is_empty() {
                return Err(Error::conflict(
                    "Close locked files or reduce oversized changes before presenting this result.",
                ).code("inbox-capture-incomplete"));
            }
            if snapshot.status.conflicts != 0 || snapshot.status.operation.is_some() {
                return Err(Error::conflict(
                    "Resolve the checkout's unfinished Git operation before presenting this result.",
                ).code("inbox-capture-incomplete"));
            }
            let saved = folder.join(snapshot.tree.to_string());
            if retain && !directory(&saved, false).await? {
                let ready = pending.join("ready");
                fs::create_dir(&ready).await?;
                fs::create_dir(ready.join("pack")).await?;
                tree.repository().pack_candidate(base, snapshot.tree, &ready).await?;
                // Trim before installation so even a crash during publication
                // cannot exceed the retained version count.
                make_room(&folder).await?;
                fs::rename(ready, saved).await?;
            }
            Ok((base, snapshot))
        }.await;
        // A crash leaves at most this one unpublished attempt. Its next
        // capture or task close will remove it without using its contents.
        remove(&pending).await?;
        capture
    }

    pub async fn candidate_reader(&self, id: TaskId, tree: Oid) -> Result<CandidateReader> {
        let hold = self.hold(id)?;
        let guard = self.0.turn(id).candidates.clone().lock_owned().await;
        let (checkout, _) = self.candidate_checkout(id).await?;
        let folder = self.candidate_folder(id, false).await?.ok_or_else(expired)?;
        let objects = folder.join(tree.to_string());
        if !directory(&objects, false).await? || !directory(&objects.join("pack"), false).await? {
            return Err(expired());
        }
        let tree = checkout.candidate_store(objects).await?;
        Ok(CandidateReader { repository: tree.repository().clone(), _hold: hold, _guard: guard })
    }

    async fn candidate_folder(&self, id: TaskId, create: bool) -> Result<Option<PathBuf>> {
        let root = self.0.data.join("inbox-candidates");
        let folder = root.join(id.get().to_string());
        if directory(&root, create).await? && directory(&folder, create).await? {
            return Ok(Some(folder));
        }
        Ok(None)
    }

    /// Called only under the task's exclusive finishing turn.
    pub(crate) async fn forget_candidates(&self, id: TaskId) -> Result<()> {
        if let Some(folder) = self.candidate_folder(id, false).await? {
            remove(&folder).await?;
        }
        Ok(())
    }
}

fn changed() -> Error {
    Error::conflict("This isolated checkout is no longer available.").code("managed-task-changed")
}
fn expired() -> Error {
    Error::not_found("This saved candidate expired. Ask the owner for a current result.")
        .code("inbox-candidate-expired")
}

/// Every component below the host's data root is fixed, a trusted task id
/// or a full Git object name. Refuse symlinks and Windows directory junctions.
async fn directory(path: &Path, create: bool) -> Result<bool> {
    if create
        && let Err(error) = fs::create_dir(path).await
        && error.kind() != ErrorKind::AlreadyExists
    {
        return Err(error.into());
    }
    let metadata = match fs::symlink_metadata(path).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    let parent = path.parent().ok_or_else(changed)?;
    let expected = fs::canonicalize(parent).await?.join(path.file_name().ok_or_else(changed)?);
    if !metadata.is_dir() || fs::canonicalize(path).await? != expected {
        return Err(Error::forbidden("The private Inbox storage directory was redirected.")
            .code("inbox-candidate-store"));
    }
    Ok(true)
}

async fn remove(path: &Path) -> Result<()> {
    if directory(path, false).await? {
        fs::remove_dir_all(path).await?;
    }
    Ok(())
}

async fn make_room(folder: &Path) -> Result<()> {
    let mut entries = fs::read_dir(folder).await?;
    let mut saved = Vec::new();
    while let Some(entry) = entries.next_entry().await? {
        if entry.file_name().to_str().and_then(|name| name.parse::<Oid>().ok()).is_some() {
            saved.push((entry.metadata().await?.modified()?, entry.path()));
        }
    }
    saved.sort_unstable();
    let retire = saved.len().saturating_sub(RETAIN - 1);
    for (_, path) in saved.into_iter().take(retire) {
        remove(&path).await?;
    }
    Ok(())
}
