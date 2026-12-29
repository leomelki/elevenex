//! Creating, reusing and removing worktrees.

use crate::{
    Exclusive, Head, Oid, Operation, Registered, Repository, Worktree,
    call::Call,
    path::canonical_or_missing,
    refs::{HEADS, REMOTES, missing},
    repository::blocking,
};
use base::{Context, Error, Kind, Result};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

/// What a worktree should be on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    /// A new branch at `start`. It follows no other branch until it is pushed.
    NewBranch { name: String, start: Oid },
    /// An existing local branch.
    Branch(String),
    /// A new local branch `name` that follows a remote one, given by its full
    /// name `refs/remotes/…`.
    Tracking { name: String, remote: String },
    /// A commit without a branch.
    Commit(Oid),
}

/// Why a worktree should not be removed or reused without asking.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Safety {
    pub head: Head,
    /// Changed and new files. Ignored files are not counted.
    pub uncommitted: usize,
    pub conflicts: usize,
    pub operation: Option<Operation>,
    /// Commits no remote branch has, counted up to [`Safety::MOST_UNPUSHED`].
    /// They stay on their branch; without one, removing the worktree loses them.
    pub unpushed: usize,
    pub locked: Option<String>,
}

impl Safety {
    pub const MOST_UNPUSHED: usize = 1000;

    /// Nothing here exists only in this worktree.
    pub fn is_disposable(&self) -> bool {
        self.uncommitted == 0
            && self.operation.is_none()
            && self.locked.is_none()
            && (self.head.branch.is_some() || self.unpushed == 0)
    }
}

/// Writing a large checkout to a slow disk takes minutes.
const CHECKOUT: Duration = Duration::from_secs(45 * 60);
const SHORT: Duration = Duration::from_secs(120);

impl Repository {
    /// Create a worktree at `path`, which must not exist yet or be empty. If
    /// it fails or the caller goes away, clean up only an untouched checkout.
    pub async fn add_worktree(
        &self,
        turn: &Exclusive,
        path: &Path,
        target: Target,
    ) -> Result<Worktree> {
        self.repo.turn.check(turn)?;
        let start = self.check_target(&target, None).await?;
        // A managed allocation can wait for this turn while another client
        // changes repository filters. Check again before populating files.
        self.check_managed_config().await?;
        let folder = path.to_path_buf();
        let path = blocking(move || {
            let empty = match std::fs::read_dir(&folder) {
                Ok(mut entries) => entries.next().is_none(),
                Err(error) => missing(&error),
            };
            if !empty {
                return Err(Error::conflict(format!("“{}” already exists.", folder.display()))
                    .code("path-exists"));
            }
            if let Some(parent) = folder.parent() {
                std::fs::create_dir_all(parent)
                    .context(Kind::Conflict, "The folder for the worktree could not be created.")?;
            }
            Ok(canonical_or_missing(&folder))
        })
        .await?;
        let (repository, turn) = (self.clone(), turn.clone());
        let work = |cancel| async move {
            let _turn = turn;
            let added = repository.add_now(&path, &target, &cancel).await;
            if let Err(error) = &added
                && !error.has_code("branch-exists")
            {
                repository.undo_add(&path, &target, start).await;
            }
            added
        };
        self.repo.host.attend(work).await
    }

    async fn add_now(
        &self,
        path: &Path,
        target: &Target,
        cancel: &CancellationToken,
    ) -> Result<Worktree> {
        let add = ["worktree", "add", "--quiet", "--no-guess-remote"];
        let call = self.change(add, CHECKOUT).config("core.fsmonitor=false");
        let call = match target {
            Target::NewBranch { name, start } => {
                call.args(["--no-track", "-b", name]).arg(path).arg(start.to_string())
            }
            Target::Branch(name) => call.arg(path).arg(name),
            Target::Tracking { name, remote } => {
                call.args(["--track", "-b", name]).arg(path).arg(remote)
            }
            Target::Commit(id) => call.arg("--detach").arg(path).arg(id.to_string()),
        };
        call.settle_ok(cancel, "The worktree could not be created.").await?;
        let listed = self.worktrees().await?;
        let found = listed
            .iter()
            .find(|entry| entry.root == path)
            .ok_or_else(|| Error::internal("Git created a worktree but does not list it."))?;
        let worktree = self.at(found);
        // All files were written within the index's own clock tick, so every
        // scan would read them again until this is saved once.
        if let Err(error) = worktree.warm_index().await {
            tracing::debug!(?error, "the new worktree starts with slow scans");
        }
        Ok(worktree)
    }

    /// A post-checkout hook can make commits and edit files before failing.
    /// Let Git refuse dirty or locked checkouts and never force-delete a ref.
    async fn undo_add(&self, path: &Path, target: &Target, start: Oid) {
        let Ok(listed) = self.worktrees().await else { return };
        let branch = match target {
            Target::Commit(_) => None,
            Target::NewBranch { name, .. }
            | Target::Tracking { name, .. }
            | Target::Branch(name) => Some(name),
        };
        let ours = listed.iter().any(|entry| {
            !entry.is_main
                && entry.root == path
                && entry.head.commit == Some(start)
                && entry.head.branch.as_ref() == branch
        });
        if !ours {
            return;
        }
        let remove = self.change(["worktree", "remove"], SHORT).arg(path);
        if let Err(error) = remove.bytes("The unfinished checkout could not be removed.").await {
            tracing::warn!(?error, "a worktree that could not be created left files behind");
            return;
        }
        if let Target::NewBranch { name, .. } | Target::Tracking { name, .. } = target {
            let delete = self.change(
                ["update-ref", "--no-deref", "-d", &format!("{HEADS}{name}"), &start.to_string()],
                SHORT,
            );
            let _ = delete.bytes("The unused branch could not be deleted.").await;
        }
    }

    /// Fail early, with a better explanation than Git has.
    async fn check_target(&self, target: &Target, here: Option<&Worktree>) -> Result<Oid> {
        match target {
            Target::NewBranch { name, start } => self.check_new_branch(name).await.map(|()| *start),
            Target::Tracking { name, remote } => {
                let tip = self
                    .find_ref(remote)
                    .await?
                    .filter(|_| remote.starts_with(REMOTES))
                    .ok_or_else(|| {
                        Error::not_found(format!("“{remote}” does not exist.")).code("missing-ref")
                    })?;
                self.check_new_branch(name).await.map(|()| tip)
            }
            Target::Branch(name) => {
                let Some(tip) = self.find_ref(&format!("{HEADS}{name}")).await? else {
                    return Err(Error::not_found(format!("The branch “{name}” does not exist."))
                        .code("missing-ref"));
                };
                let listed = self.worktrees().await?;
                let elsewhere = |entry: &&Registered| {
                    entry.holds.as_ref() == Some(name)
                        && here.is_none_or(|here| here.root != entry.root)
                };
                match listed.iter().find(elsewhere) {
                    None => Ok(tip),
                    Some(entry) => Err(Error::conflict(format!(
                        "“{name}” is checked out in {}.",
                        entry.root.display()
                    ))
                    .code("branch-in-use")),
                }
            }
            Target::Commit(id) => Ok(*id),
        }
    }

    /// Remove a linked worktree and its files, including ignored ones. Refuses
    /// while there is uncommitted work, unless `discard` says that the person
    /// agreed to lose it. Commits and branches stay.
    ///
    /// Either nothing changes, for example because a program has a file open
    /// on Windows, or the worktree is gone. Its files are moved aside first and
    /// deleted after this returns.
    pub async fn remove_worktree(
        &self,
        turn: &Exclusive,
        worktree: &Worktree,
        discard: bool,
    ) -> Result<()> {
        self.repo.turn.check(turn)?;
        worktree.repo().turn.check(turn)?;
        let lead = "The worktree could not be removed.";
        if !worktree.is_linked() {
            return Err(Error::conflict("The repository's own checkout cannot be removed.")
                .code("main-worktree"));
        }
        let safety = worktree.safety().await?;
        if let Some(reason) = safety.locked {
            let reason = if reason.is_empty() { String::new() } else { format!(": {reason}") };
            return Err(Error::conflict(format!("{lead} It is locked{reason}.")).code("locked"));
        }
        if !discard && (safety.uncommitted > 0 || safety.operation.is_some()) {
            return Err(Error::conflict(format!("{lead} It has uncommitted changes."))
                .code("local-changes"));
        }
        let (repository, worktree, turn) = (self.clone(), worktree.clone(), turn.clone());
        let work = |cancel| async move {
            let _turn = turn;
            // Reads end first: their working directory is the one to remove.
            let _alone = worktree.own.in_use.write().await;
            let source = worktree.clone();
            let aside = trash_name(&source.root);
            let to = aside.clone();
            blocking(move || {
                source.verify_location()?;
                move_to(&source.root, &to).map_err(|error| {
                    Error::conflict(format!(
                        "{lead} Some of its files are open in another program."
                    ))
                    .code("files-in-use")
                    .source_error(error)
                })
            })
            .await?;
            // Git deletes only the registration of a worktree that is missing.
            let forget = ["worktree", "remove", "--force"];
            let call = repository.change(forget, SHORT).arg(&worktree.root);
            if let Err(error) = call.settle_ok(&cancel, lead).await
                && !finish_forgetting(&worktree.git_dir, &error).await
            {
                let (root, aside) = (worktree.root.clone(), aside.clone());
                blocking(move || Ok(move_to(&aside, &root)?)).await?;
                return Err(error);
            }
            repository.forget_worktree(&worktree.git_dir);
            // A sibling with a similar name may belong to somebody else, or
            // still be waiting for its own removal to succeed or roll back.
            repository.repo.host.life.spawn_graceful(discard_folder(aside));
            Ok(())
        };
        self.repo.host.finish(work).await
    }

    /// Forget one worktree whose folder is gone, so that its branch and path
    /// are free again. Others stay registered, unlike with `worktree prune`.
    pub async fn forget_missing(&self, turn: &Exclusive, root: &Path) -> Result<()> {
        self.repo.turn.check(turn)?;
        let lead = "The missing worktree could not be forgotten.";
        let root = canonical_or_missing(root);
        let listed = self.worktrees().await?;
        let Some(entry) = listed.into_iter().find(|entry| entry.root == root) else {
            return Ok(());
        };
        if !entry.missing || entry.is_main {
            return Err(
                Error::conflict(format!("{lead} Its folder still exists.")).code("worktree-exists")
            );
        }
        if entry.locked.is_some() {
            return Err(Error::conflict(format!("{lead} It is locked.")).code("locked"));
        }
        let call = self.change(["worktree", "remove", "--force"], SHORT).arg(&root);
        let (repository, turn) = (self.clone(), turn.clone());
        let work = |cancel| async move {
            let _turn = turn;
            if let Err(error) = call.settle_ok(&cancel, lead).await
                && !finish_forgetting(&entry.git_dir, &error).await
            {
                return Err(error);
            }
            repository.forget_worktree(&entry.git_dir);
            Ok(())
        };
        self.repo.host.finish(work).await
    }

    /// Keep a commit from being garbage collected, under a name such as
    /// `tasks/12`. Replaces what the name kept before.
    pub async fn pin(&self, name: &str, commit: Oid) -> Result<()> {
        let id = commit.to_string();
        self.change(["update-ref", "--no-deref", &pinned(name), &id], SHORT)
            .bytes("The commit could not be kept.")
            .await
            .map(drop)
    }
    pub async fn unpin(&self, name: &str) -> Result<()> {
        self.change(["update-ref", "--no-deref", "-d", &pinned(name)], SHORT)
            .bytes("The commit could not be released.")
            .await
            .map(drop)
    }
}

fn pinned(name: &str) -> String {
    format!("refs/elevenex/{name}")
}

impl Worktree {
    /// What would be lost or interrupted by removing or reusing this checkout.
    pub async fn safety(&self) -> Result<Safety> {
        let (status, git_dir) = (self.status_including_submodules().await?, self.git_dir.clone());
        let unpushed = match status.head.commit {
            Some(commit) => self.repository().unpushed(commit, Safety::MOST_UNPUSHED).await?,
            None => 0,
        };
        let locked = blocking(move || {
            Ok(crate::refs::read_small(&git_dir.join("locked"))?
                .map(|reason| String::from_utf8_lossy(&reason).trim().to_owned()))
        });
        Ok(Safety {
            head: status.head.clone(),
            uncommitted: status.total,
            conflicts: status.conflicts,
            operation: status.operation,
            unpushed,
            locked: locked.await?,
        })
    }

    /// Put a clean, idle checkout on something else. Git only rewrites the
    /// files that differ, so this is much cheaper than a new worktree.
    ///
    /// Refuses if there is anything uncommitted or unfinished, or if an ignored
    /// file would be overwritten. A failure before files were touched leaves
    /// the checkout as it was; one after that has the code
    /// `checkout-incomplete`, and the checkout should not be used.
    pub async fn switch(&self, turn: &Exclusive, target: Target) -> Result<Head> {
        self.repo().turn.check(turn)?;
        self.repository().check_target(&target, Some(self)).await?;
        let status = self.status_including_submodules().await?;
        if let Some(operation) = status.operation {
            return Err(Error::conflict(format!(
                "The worktree is in the middle of a {}.",
                operation.name()
            ))
            .code("operation-in-progress"));
        }
        if !status.is_clean() {
            return Err(
                Error::conflict("The worktree has uncommitted changes.").code("local-changes")
            );
        }
        let call = self.change(["checkout", "--quiet", "--no-overwrite-ignore"], CHECKOUT).await?;
        let call = match &target {
            Target::NewBranch { name, start } => {
                call.args(["--no-track", "-b", name, &start.to_string()])
            }
            Target::Branch(name) => call.args(["--no-guess", name]),
            Target::Tracking { name, remote } => call.args(["--track", "-b", name, remote]),
            Target::Commit(id) => call.args(["--detach", &id.to_string()]),
        };
        // `--` ends the revision, so a file of the same name is not meant.
        let (worktree, turn, call) = (self.clone(), turn.clone(), call.arg("--"));
        let work = |cancel| async move {
            let _turn = turn;
            worktree.switch_now(call, &target, status.head.branch.is_none(), &cancel).await
        };
        self.repo().host.finish(work).await
    }

    async fn switch_now(
        &self,
        call: Call,
        target: &Target,
        was_detached: bool,
        cancel: &CancellationToken,
    ) -> Result<Head> {
        let (ended, _) = call.settle(cancel).await?;
        let failed = ended.check("The worktree could not be switched.");
        if ended.stopped.is_some() {
            // Killed, so its lock may be left. Nobody else works here.
            let lock = self.git_dir.join("index.lock");
            let _ = tokio::fs::remove_file(lock).await;
        }
        let head = self.head().await?;
        let arrived = match target {
            Target::Commit(id) => head.branch.is_none() && head.commit == Some(*id),
            Target::Branch(name)
            | Target::NewBranch { name, .. }
            | Target::Tracking { name, .. } => head.branch.as_ref() == Some(name),
        };
        // Git can move HEAD and exit successfully despite failing to replace
        // an open file on Windows. The index refresh already checks the files.
        if arrived && ended.stopped.is_none() {
            if self.warm_index().await? {
                return Ok(head);
            }
            // A pooled checkout must not tie up the requested branch. Detach
            // at its current tip without touching the index or any files.
            if was_detached
                && head.branch.is_some()
                && let Some(commit) = head.commit
            {
                let id = commit.to_string();
                self.change(["update-ref", "--no-deref", "HEAD", &id, &id], SHORT)
                    .await?
                    .bytes("The incomplete checkout could not release its branch.")
                    .await?;
            }
            return Err(Error::conflict("Some files do not match the requested checkout.")
                .code("checkout-incomplete"));
        }
        let error = match failed {
            Err(error) => error,
            Ok(()) => Error::internal("Git did not switch the worktree."),
        };
        if self.status().await.is_ok_and(|status| status.is_clean()) {
            return Err(error);
        }
        Err(Error::conflict(format!("{} Some files may already have changed.", error.message()))
            .code("checkout-incomplete")
            .source_error(error))
    }
}

/// Next to the worktree, so that moving there is instant and all or nothing.
fn trash_name(root: &Path) -> PathBuf {
    let mut name = root.as_os_str().to_owned();
    name.push(".removed-");
    name.push(base::hex_token(4));
    name.into()
}

/// Virus scanners and closing programs hold files for a moment. Blocking.
fn patiently(mut attempt: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    let mut wait = Duration::from_millis(20);
    loop {
        match attempt() {
            Err(error) if !missing(&error) && wait < Duration::from_secs(1) => {
                std::thread::sleep(wait);
                wait *= 2;
            }
            outcome => return outcome,
        }
    }
}

/// Blocking.
pub(crate) fn move_to(from: &Path, to: &Path) -> std::io::Result<()> {
    patiently(|| std::fs::rename(from, to))
}

/// Does not follow links or junctions out of the folder. Blocking.
fn remove_folder(path: &Path) -> std::io::Result<()> {
    match patiently(|| std::fs::remove_dir_all(path)) {
        Err(error) if missing(&error) => Ok(()),
        outcome => outcome,
    }
}

/// Git deletes the registration of a worktree file by file, and another program
/// can make Windows refuse one of them. Once a part is gone there is no way back:
/// a checkout returned to it would be broken. True if it was finished here.
async fn finish_forgetting(registration: &Path, error: &Error) -> bool {
    let intact = ["HEAD", "commondir", "gitdir"].map(|file| registration.join(file).is_file());
    if intact == [true; 3] {
        return false;
    }
    tracing::warn!(?error, "finishing what Git left of a worktree");
    discard_folder(registration.to_owned()).await;
    true
}

/// Shared with `clone`, which also owns the folder it creates.
pub(crate) async fn discard_folder(path: PathBuf) {
    let removed = blocking(move || Ok(remove_folder(&path)?));
    if let Err(error) = removed.await {
        tracing::warn!(?error, "an unfinished folder could not be removed");
    }
}
