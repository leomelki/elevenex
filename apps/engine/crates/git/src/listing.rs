//! Which worktrees a repository has and what each is on.

use crate::{
    Head, Oid, Repository, Worktree,
    discover::line,
    head::read_head,
    path::{canonical_or_missing, from_git},
    refs::{HEADS, Refs, missing, read_small},
    repository::blocking,
};
use base::{Context, Kind, Result};
use std::path::{Path, PathBuf};

/// One registered checkout, including those whose folder is gone.
#[derive(Clone, Debug)]
pub struct Registered {
    /// Top of the checkout. Canonical as far as it still exists.
    pub root: PathBuf,
    /// The repository's own checkout, which cannot be removed.
    pub is_main: bool,
    pub head: Head,
    /// The branch Git reserves for this worktree: the one checked out, or the
    /// one being rebased or bisected here.
    pub holds: Option<String>,
    /// The folder no longer exists. An unreadable one is not reported missing.
    pub missing: bool,
    /// Why it was locked against removal, possibly without a reason.
    pub locked: Option<String>,
    pub(crate) git_dir: PathBuf,
}

impl Repository {
    /// Every worktree, the main one first. Free of processes with the `files`
    /// ref format; costs a few small reads per worktree.
    pub async fn worktrees(&self) -> Result<Vec<Registered>> {
        let (repository, refs) = (self.clone(), self.refs().await?);
        let files = refs.are_files();
        let mut found = blocking(move || list(&repository, &refs)).await?;
        if !files {
            self.read_heads(&mut found).await?;
        }
        Ok(found)
    }

    /// A handle to a registered worktree. Does not check that it still exists.
    pub fn at(&self, registered: &Registered) -> Worktree {
        self.worktree(registered.root.clone(), registered.git_dir.clone())
    }

    /// HEADs of a reftable repository, in one process.
    async fn read_heads(&self, found: &mut [Registered]) -> Result<()> {
        self.repo.toolchain.require(45, "This repository's branch format")?;
        let (mut root, mut head) = (PathBuf::new(), Head { branch: None, commit: None });
        self.read(["worktree", "list", "--porcelain", "-z"])
            .records("The worktrees could not be listed.", |record| {
                if let Some(path) = record.strip_prefix(b"worktree ") {
                    root = canonical_or_missing(&from_git(path));
                    head = Head { branch: None, commit: None };
                } else if let Some(id) = record.strip_prefix(b"HEAD ") {
                    head.commit = Oid::from_hex(id).filter(|id| !id.is_zero());
                } else if let Some(name) = record.strip_prefix(b"branch ") {
                    head.branch =
                        String::from_utf8_lossy(name).strip_prefix(HEADS).map(str::to_owned);
                } else if record.is_empty()
                    && let Some(entry) = found.iter_mut().find(|entry| entry.root == root)
                {
                    entry.holds = entry.holds.take().or_else(|| head.branch.clone());
                    entry.head = head.clone();
                }
                Ok(())
            })
            .await
    }
}

fn list(repository: &Repository, refs: &Refs) -> Result<Vec<Registered>> {
    let repo = &repository.repo;
    let mut found = Vec::new();
    if let Some(root) = &repo.main {
        found.push(registered(repo.common.clone(), root.clone(), true, refs)?);
    }
    let folder = repo.common.join("worktrees");
    let entries = match std::fs::read_dir(&folder) {
        Ok(entries) => entries,
        Err(error) if missing(&error) => return Ok(found),
        Err(error) => {
            return Err(error).context(Kind::Internal, "The worktrees could not be listed.");
        }
    };
    for entry in entries.flatten() {
        let git_dir = entry.path();
        // Being created or removed right now.
        let Ok(Some(marker)) = read_small(&git_dir.join("gitdir")) else { continue };
        // Names the worktree's `.git` file, possibly relative to this folder.
        let marker = git_dir.join(from_git(line(&marker)));
        let Some(root) = marker.parent() else { continue };
        if let Ok(entry) = registered(git_dir, canonical_or_missing(root), false, refs) {
            found.push(entry);
        }
    }
    let first = usize::from(repo.main.is_some());
    found[first..].sort_by(|a, b| a.root.cmp(&b.root));
    Ok(found)
}

fn registered(git_dir: PathBuf, root: PathBuf, is_main: bool, refs: &Refs) -> Result<Registered> {
    // A reftable's HEAD file says nothing. `read_heads` fills it in.
    let unknown = Head { branch: None, commit: None };
    let head = if refs.are_files() { read_head(&git_dir, refs)? } else { unknown };
    let locked = read_small(&git_dir.join("locked"))?
        .map(|reason| String::from_utf8_lossy(&reason).trim().to_owned());
    let missing = std::fs::symlink_metadata(root.join(".git")).is_err_and(|e| missing(&e));
    let holds = busy_with(&git_dir).or_else(|| head.branch.clone());
    Ok(Registered { root, is_main, head, holds, missing, locked, git_dir })
}

/// The branch that will be updated when a rebase or bisect here ends. HEAD is
/// detached meanwhile, but Git refuses to check the branch out elsewhere.
fn busy_with(git_dir: &Path) -> Option<String> {
    let text = |name: &str| {
        let text = read_small(&git_dir.join(name)).ok().flatten()?;
        Some(String::from_utf8_lossy(line(&text)).into_owned())
    };
    let rebased = text("rebase-merge/head-name").or_else(|| text("rebase-apply/head-name"));
    let rebased = rebased.and_then(|name| name.strip_prefix(HEADS).map(str::to_owned));
    // `BISECT_START` has a branch's short name, or a commit when detached.
    let bisected = || text("BISECT_START").filter(|name| Oid::from_hex(name.as_bytes()).is_none());
    rebased.or_else(bisected)
}
