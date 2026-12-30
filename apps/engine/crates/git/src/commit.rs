//! Committing exactly what a person chose.
//!
//! The commit is prepared in a private copy of the index, so other staged
//! changes stay staged and nothing changes if a hook or the signing fails. Git
//! itself makes the commit from that copy: hooks, signing and templates work
//! as in a terminal.

use crate::{
    Change, Entry, Exclusive, FileChange, Oid, Operation, RepoPath, Status, TextDiff, Worktree,
    call::Call, checkouts::move_to, push::hook_error, refs::missing, repository::blocking,
    scan::copy_index,
};
use base::{Context, Error, Kind, Result};
use rustc_hash::{FxHashMap, FxHashSet};
use std::{
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

pub struct NewCommit {
    pub message: String,
    pub files: Vec<Pick>,
    /// The commit the person saw as the last one. If HEAD has moved since,
    /// nothing is committed.
    pub on: Option<Oid>,
}

/// One file to commit.
#[derive(Clone, Debug)]
pub struct Pick {
    path: RepoPath,
    from: Option<RepoPath>,
    what: What,
}

#[derive(Clone, Debug)]
enum What {
    /// The file as it is on disk.
    File,
    /// The same, if it still is what the person saw. `None` means deleted.
    Reviewed(Option<Entry>),
    /// What was staged when the person saw the preview.
    ReviewedStaged(Option<Entry>),
    /// What is in the index, without later edits.
    Staged,
    Edits {
        old: Option<Entry>,
        new: Entry,
        chosen: Vec<usize>,
    },
}

impl Pick {
    /// The file as it is on disk when the commit is made.
    pub fn file(path: RepoPath) -> Self {
        Self { path, from: None, what: What::File }
    }
    /// Only the staged part of a file.
    pub fn staged(path: RepoPath) -> Self {
        Self { path, from: None, what: What::Staged }
    }
    /// A whole change from a [`crate::Comparison`] of the last commit with a
    /// snapshot. Fails with `changes-moved` if the file was edited since.
    pub fn reviewed(change: &FileChange) -> Self {
        let what = What::Reviewed(change.new);
        Self { path: change.path.clone(), from: change.from.clone(), what }
    }
    /// A staged change from a preview. Checked with the index locked.
    pub fn reviewed_staged(change: &FileChange) -> Self {
        let what = What::ReviewedStaged(change.new);
        Self { path: change.path.clone(), from: change.from.clone(), what }
    }
    /// Some of the edits of such a change, by their position in
    /// [`TextDiff::edits`]. The others stay in the file. `None` for a deleted
    /// file or a submodule, which can only be committed whole.
    pub fn edits(change: &FileChange, chosen: Vec<usize>) -> Option<Self> {
        let new = change.new.filter(|entry| !entry.is_submodule())?;
        let what = What::Edits { old: change.old, new, chosen };
        Some(Self { path: change.path.clone(), from: change.from.clone(), what })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Committed {
    pub id: Oid,
    /// False if the commit was made but the index could not be brought in line
    /// with it. Then committed files show up as staged the other way round, and
    /// `git reset` puts it right.
    pub index_updated: bool,
}

/// Includes hooks, which often run linters and tests.
const LONGEST: Duration = Duration::from_secs(20 * 60);
const LARGEST_PARTIAL: u64 = 16 * 1024 * 1024;

impl Worktree {
    /// Commit the chosen files. Once started, this runs to its end even if the
    /// caller goes away. If it fails, neither the index nor any file changed,
    /// except by what a hook did.
    pub async fn commit(&self, turn: &Exclusive, commit: NewCommit) -> Result<Committed> {
        self.repo().turn.check(turn)?;
        if commit.message.trim().is_empty() {
            return Err(Error::invalid("Enter a commit message.").code("empty-message"));
        }
        if commit.files.is_empty() {
            return Err(nothing_chosen());
        }
        let (worktree, turn) = (self.clone(), turn.clone());
        let work = |cancel| async move {
            let _turn = turn;
            let git_dir = worktree.git_dir.clone();
            // From here on no other Git command can stage or commit here.
            let lock = blocking(move || IndexLock::take(&git_dir)).await?;
            let index = worktree.private_folder().await?.join("commit-index");
            let done = worktree.commit_locked(commit, &index, &cancel).await;
            let _ = tokio::fs::remove_file(&index).await;
            drop(lock);
            done
        };
        self.repo().host.finish(work).await
    }

    async fn commit_locked(
        &self,
        commit: NewCommit,
        index: &Path,
        cancel: &CancellationToken,
    ) -> Result<Committed> {
        let status = self.status().await?;
        check_state(&status, &commit)?;
        let plan = Plan::new(&status, &commit.files)?;
        if status.operation == Some(Operation::Merge) && !plan.left_out.is_empty() {
            return Err(Error::conflict("A merge can only be committed with all of its changes.")
                .code("merge-in-progress"));
        }

        let (users, to) = (self.git_dir.join("index"), index.to_path_buf());
        blocking(move || {
            for stale in [to.with_extension("lock"), to.clone()] {
                let _ = std::fs::remove_file(stale);
            }
            if users.exists() { copy_index(&users, &to) } else { Ok(()) }
        })
        .await?;
        let entries =
            plan.left_out.iter().flat_map(|change| undo_staged(change)).collect::<Vec<_>>();
        self.set_entries(index, &entries).await?;
        self.stage_files(index, &plan.from_disk).await?;
        self.check_staged(index, &status, &commit.files, &plan.chosen).await?;
        // Check the whole file against the preview before replacing it with
        // just the chosen edits. Its unchosen content must still be on disk.
        let mut edits = Vec::new();
        for pick in &commit.files {
            if let What::Edits { old, new, chosen } = &pick.what {
                let entry = self.partial_entry(*old, *new, chosen).await?;
                edits.push((pick.path.clone(), Some(entry)));
            }
        }
        self.set_entries(index, &edits).await?;

        let lead = "The commit was not made.";
        let call = self.change(["commit", "--quiet", "--cleanup=whitespace", "--file=-"], LONGEST);
        let call = with_index(call.await?, index).input(commit.message);
        let (ended, _) = call.settle(cancel).await?;
        let head = self.head().await?;
        // The index lock does not prevent an independent update-ref. After
        // a failed command a changed HEAD alone cannot identify our commit.
        if head != status.head && (ended.stopped.is_some() || !ended.exit.success()) {
            return Err(Error::conflict(
                "HEAD moved while Git was committing. Check the latest commit before trying again.",
            )
            .code("commit-unconfirmed"));
        }
        let id = match head.commit.filter(|id| Some(*id) != status.head.commit) {
            Some(id) => id,
            None if ended.stopped.is_some() || ended.exit.success() => {
                ended.check(lead)?;
                return Err(Error::internal(lead));
            }
            // Git always ends with `fatal:`. Without it, a hook said no.
            None if !ended.stderr.lines().any(|line| line.starts_with("fatal: ")) => {
                return Err(hook_error(lead, "commit", &ended.stderr));
            }
            None => {
                ended.check(lead)?;
                return Err(Error::internal(lead));
            }
        };
        let published = self.publish_index(index, &plan.left_out).await;
        if let Err(error) = &published {
            tracing::warn!(?error, "a commit was made but the index was not updated");
        }
        Ok(Committed { id, index_updated: published.is_ok() })
    }

    /// The private index now matches the new commit. Put back what was staged
    /// but not chosen, and make it the worktree's index.
    async fn publish_index(&self, index: &Path, left_out: &[&Change]) -> Result<()> {
        let staged: Vec<_> = left_out.iter().flat_map(|change| redo_staged(change)).collect();
        self.set_entries(index, &staged).await?;
        let (from, to) = (index.to_path_buf(), self.git_dir.join("index"));
        blocking(move || {
            move_to(&from, &to).context(Kind::Conflict, "The index is open in another program.")
        })
        .await
    }

    /// Write entries of a private index directly. `None` removes one.
    async fn set_entries(&self, index: &Path, entries: &[(RepoPath, Option<Entry>)]) -> Result<()> {
        if entries.is_empty() {
            return Ok(());
        }
        let nothing = "0".repeat(if self.repo().sha256 { 64 } else { 40 });
        let mut input = Vec::new();
        // Removals first: a removed file may have become a folder.
        let (added, removed): (Vec<_>, Vec<_>) =
            entries.iter().partition(|(_, entry)| entry.is_some());
        for (path, entry) in removed.into_iter().chain(added) {
            let line = match entry {
                Some(entry) => format!("{:o} {}\t", entry.mode, entry.id),
                None => format!("0 {nothing}\t"),
            };
            input.extend_from_slice(line.as_bytes());
            input.extend_from_slice(path.bytes());
            input.push(0);
        }
        let args = ["update-index", "-z", "--add", "--replace", "--index-info"];
        with_index(self.change(args, LONGEST).await?, index)
            .input(input)
            .bytes("The commit could not be prepared.")
            .await
            .map(drop)
    }

    async fn stage_files(&self, index: &Path, paths: &[&RepoPath]) -> Result<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let input: Vec<u8> =
            paths.iter().flat_map(|path| [path.bytes(), b"\0"]).flatten().copied().collect();
        let args = ["update-index", "-z", "--add", "--remove", "--replace", "--stdin"];
        with_index(self.change(args, LONGEST).await?, index)
            .input(input)
            .bytes("The chosen files could not be read.")
            .await
            .map(drop)
    }

    /// The old file with the chosen edits, stored in the repository.
    async fn partial_entry(
        &self,
        old: Option<Entry>,
        new: Entry,
        chosen: &[usize],
    ) -> Result<Entry> {
        let ids: Vec<Oid> = old.iter().chain([&new]).map(|entry| entry.id).collect();
        let mut found = self.repository().objects(&ids, LARGEST_PARTIAL).await?.into_iter();
        let mut contents = || found.next().flatten().and_then(|object| object.bytes);
        let before = if old.is_some() { contents() } else { Some(bytes::Bytes::new()) };
        let (Some(before), Some(after)) = (before, contents()) else {
            return Err(changes_moved("A file you chose parts of has changed since."));
        };
        let edited = blocking(move || Ok(TextDiff::new(before, after)));
        let text = edited.await?.apply(chosen).ok_or_else(|| {
            Error::invalid("The chosen parts of a file do not exist.").code("invalid-selection")
        })?;
        let lead = "The commit could not be prepared.";
        // Already as Git stores it, so no filter may touch it.
        let args = ["hash-object", "-w", "--no-filters", "--stdin"];
        let id = self.change(args, LONGEST).await?.input(text).text(lead).await?;
        Ok(Entry { mode: new.mode, id: id.parse()? })
    }

    /// Before anything irreversible: is this what the person asked for?
    async fn check_staged(
        &self,
        index: &Path,
        status: &Status,
        picks: &[Pick],
        chosen: &FxHashSet<&RepoPath>,
    ) -> Result<()> {
        let base = status.head.commit.unwrap_or_else(|| self.repository().empty_tree());
        let args = ["diff-index", "--cached", "--raw", "-z", "--no-abbrev", "--no-renames"];
        let call = with_index(self.read(args).arg(base.to_string()), index);
        let mut staged = FxHashMap::default();
        let mut next = None;
        call.records("The commit could not be prepared.", |record| {
            if let Some(entry) = next.take() {
                let path = RepoPath::new(record);
                if !chosen.contains(&path) {
                    return Err(changes_moved(&format!(
                        "The selection would also change “{path}”."
                    )));
                }
                staged.insert(path, entry);
            } else {
                let mut fields = record.split(|byte| *byte == b' ');
                let mode = fields.nth(1).unwrap_or_default();
                let id = fields.nth(1).unwrap_or_default();
                next = Some(Entry::parse(mode, id));
            }
            Ok(())
        })
        .await?;
        for pick in picks {
            let seen = match pick.what {
                What::Reviewed(entry) | What::ReviewedStaged(entry) => entry,
                What::Edits { new, .. } => Some(new),
                _ => continue,
            };
            if staged.get(&pick.path) != Some(&seen)
                || pick.from.as_ref().is_some_and(|from| staged.get(from) != Some(&None))
            {
                return Err(changes_moved(&format!("“{}” has changed since.", pick.path)));
            }
        }
        if staged.is_empty() && status.operation != Some(Operation::Merge) {
            return Err(Error::conflict("The chosen files have no changes to commit.")
                .code("nothing-to-commit"));
        }
        Ok(())
    }
}

/// How the private index gets from the current one to the commit.
struct Plan<'a> {
    /// Staged changes that are not part of the commit.
    left_out: Vec<&'a Change>,
    from_disk: Vec<&'a RepoPath>,
    chosen: FxHashSet<&'a RepoPath>,
}

impl<'a> Plan<'a> {
    fn new(status: &'a Status, picks: &'a [Pick]) -> Result<Self> {
        let changed: FxHashMap<&RepoPath, &Change> =
            status.changes.iter().map(|change| (&change.path, change)).collect();
        let mut chosen: FxHashSet<&RepoPath> = FxHashSet::default();
        let mut from_disk = Vec::new();
        for pick in picks {
            let Some(change) = changed.get(&pick.path) else {
                return Err(changes_moved(&format!("“{}” has no changes any more.", pick.path)));
            };
            chosen.insert(&pick.path);
            // Only unreviewed picks can implicitly include a rename.
            let from = match pick.what {
                What::File | What::Staged => change.from.as_ref(),
                _ => pick.from.as_ref(),
            };
            chosen.extend(from);
            match &pick.what {
                What::Edits { new, .. }
                    if change.staged.is_some() && change.indexed != Some(*new) =>
                {
                    return Err(changes_moved(&format!(
                        "“{}” has a different staged version. Commit or unstage it first.",
                        pick.path
                    )));
                }
                What::File | What::Reviewed(_) | What::Edits { .. } => {
                    from_disk.push(&pick.path);
                    from_disk.extend(from);
                }
                What::Staged | What::ReviewedStaged(_) if change.staged.is_none() => {
                    return Err(changes_moved(&format!("“{}” is not staged.", pick.path)));
                }
                What::Staged | What::ReviewedStaged(_) => {}
            }
        }
        // Where a file became a folder, Git has to see the file's name first.
        from_disk.sort_unstable();
        let left_out = status
            .changes
            .iter()
            .filter(|change| change.staged.is_some() && !chosen.contains(&change.path))
            .collect();
        Ok(Self { left_out, from_disk, chosen })
    }
}

/// Entries as in the last commit.
fn undo_staged(change: &Change) -> Vec<(RepoPath, Option<Entry>)> {
    match &change.from {
        // The last commit has it only under its old name.
        Some(from) => {
            vec![(change.path.clone(), None), (from.clone(), change.committed)]
        }
        None => vec![(change.path.clone(), change.committed)],
    }
}

/// Entries as they were staged.
fn redo_staged(change: &Change) -> Vec<(RepoPath, Option<Entry>)> {
    let renamed = change.staged == Some(crate::ChangeKind::Renamed);
    let from = change.from.clone().filter(|_| renamed).map(|from| (from, None));
    std::iter::once((change.path.clone(), change.indexed)).chain(from).collect()
}

fn check_state(status: &Status, commit: &NewCommit) -> Result<()> {
    if commit.on.is_some() && commit.on != status.head.commit {
        return Err(changes_moved("There is a new commit on this branch."));
    }
    if status.conflicts > 0 {
        return Err(Error::conflict("Resolve the conflicts before committing.").code("conflicts"));
    }
    if status.total > status.changes.len() {
        return Err(Error::too_large("Too many files have changed to commit a selection.")
            .code("too-many-changes"));
    }
    Ok(())
}

fn with_index(call: Call, index: &Path) -> Call {
    call.env("GIT_INDEX_FILE", index).config("core.splitIndex=false")
}

fn nothing_chosen() -> Error {
    Error::invalid("Choose at least one file to commit.").code("nothing-to-commit")
}
fn changes_moved(what: &str) -> Error {
    Error::conflict(format!("{what} Look at the changes again before committing."))
        .code("changes-moved")
}

/// The lock Git itself uses for the index, so that both respect each other.
///
/// The file says who made it, and stays locked by the operating system while
/// this engine lives. A lock file left by a crash can so be told from a real one.
struct IndexLock {
    path: PathBuf,
    file: Option<File>,
}

impl IndexLock {
    const MARK: &str = "elevenex engine\n";
    const PATIENCE: Duration = Duration::from_secs(3);

    /// Blocking.
    fn take(git_dir: &Path) -> Result<Self> {
        let path = git_dir.join("index.lock");
        let started = Instant::now();
        loop {
            match File::create_new(&path) {
                Ok(mut file) => {
                    // Marked only once it is locked, or it could look abandoned.
                    let locked = file.try_lock().is_ok();
                    let marked = locked && file.write_all(Self::MARK.as_bytes()).is_ok();
                    let lock = Self { path, file: Some(file) };
                    return match marked {
                        true => Ok(lock),
                        false => Err(Error::internal("The index could not be locked.")),
                    };
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    if Self::was_abandoned(&path) {
                        let _ = std::fs::remove_file(&path);
                    } else if started.elapsed() > Self::PATIENCE {
                        return Err(Error::conflict(
                            "Another Git command is using this worktree. Try again when it is done.",
                        )
                        .code("git-locked"));
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(error) if missing(&error) => {
                    return Err(Error::not_found("The worktree no longer exists.")
                        .code("missing-directory"));
                }
                Err(error) => {
                    return Err(error).context(Kind::Forbidden, "The index could not be locked.");
                }
            }
        }
    }

    fn was_abandoned(path: &Path) -> bool {
        let Ok(file) = File::options().read(true).write(true).open(path) else { return false };
        if file.try_lock().is_err() {
            return false;
        }
        let mut text = String::new();
        let _ = file.take(64).read_to_string(&mut text);
        text == Self::MARK
    }
}

impl Drop for IndexLock {
    fn drop(&mut self) {
        // Windows deletes a file only once it is closed.
        drop(self.file.take());
        let _ = std::fs::remove_file(&self.path);
    }
}
