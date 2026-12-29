//! Freezing a checkout as a tree object.
//!
//! A snapshot costs one status scan plus work for the files that differ from
//! the index and changed since the previous snapshot:
//!
//! 1. The scan names those files. It is shared with whoever else asks.
//! 2. If the same files have the same times and sizes as last time, the last
//!    tree is still right and nothing runs.
//! 3. Otherwise they are added to a private copy of the index. The copy
//!    remembers what it has seen, so unchanged files are not read again.
//! 4. Git writes the tree. Its index knows the trees of untouched folders, so
//!    only the folders above changed files are new.
//!
//! With few changes, steps 3 and 4 do without the copy: see [`overlay`](crate::overlay).
//!
//! On 300 000 files the scan dominates (about a second on a laptop's disk);
//! steps 3 and 4 read and write an index of about 35 MB, a few tenths of a
//! second, and only when something changed.
//!
//! Git applies the user's line-ending, encoding and LFS filters in step 3, so
//! a snapshot holds exactly what a commit would.
//!
//! The user's index, HEAD, refs, files and object store are not written. New
//! objects go to a store of our own, because thousands of loose objects would
//! make the user's next command start a garbage collection.

use crate::{
    ChangeKind, Entry, Oid, RepoPath, Repository, Status, Worktree, call::Call, discover::line,
    overlay::Edits, refs::Stamp, repository::blocking, scan::copy_index,
};
use base::{Error, Result, hex_token};
use rustc_hash::FxHashMap;
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

/// The state of a checkout at one moment.
#[derive(Clone, Debug)]
pub struct Snapshot {
    /// Every tracked and new file, without ignored ones. Pass it to
    /// [`Repository::compare`]. Kept for at least [`Snapshot::KEPT`].
    pub tree: Oid,
    /// The status it was made from.
    pub status: Arc<Status>,
    /// Changed files that were left as they are in the index, because they are
    /// larger than [`Snapshot::LARGEST_FILE`] or another program has them open.
    pub skipped: Vec<RepoPath>,
}

impl Snapshot {
    pub const KEPT: Duration = Duration::from_secs(3 * 24 * 3600);
    pub const LARGEST_FILE: u64 = 64 * 1024 * 1024;
}

/// The private index and what is in it.
#[derive(Default)]
pub(crate) struct Shelf {
    /// Which version of the user's index it was copied from, and when.
    source: Option<(Option<Stamp>, Instant)>,
    /// Files added on top, as they were then. `None` for a deleted one.
    applied: FxHashMap<RepoPath, Option<Stamp>>,
    tree: Option<Oid>,
    overlay: Overlay,
}

/// Instead of an index, for few changes among many files.
#[derive(Default)]
struct Overlay {
    /// When its oldest object was written.
    since: Option<Instant>,
    /// Files as they were read from disk, and how the index had them then.
    read: FxHashMap<RepoPath, (Stamp, Option<Entry>, Option<Entry>)>,
    /// The last tree, and what it was made of.
    last: Option<(Oid, Edits, Oid)>,
}

/// Start over after this long, so that no object in use gets old enough to be
/// swept.
const SHELF_LIFE: Duration = Duration::from_secs(12 * 3600);
const SWEEP_EVERY: Duration = Duration::from_secs(24 * 3600);

/// One local scan for both an early file list and its eventual exact tree.
/// Only the originating checkout can finish it, and only once.
pub struct PendingSnapshot {
    worktree: Worktree,
    status: Arc<Status>,
}

impl PendingSnapshot {
    /// Local changes only. Tracking counts are not computed for reviews.
    pub fn status(&self) -> &Arc<Status> {
        &self.status
    }

    pub async fn finish(self) -> Result<Snapshot> {
        let Self { worktree, mut status } = self;
        for attempt in 0..3 {
            if attempt != 0 {
                status = worktree.local_status().await?;
            }
            let (tree, skipped) = worktree.write_snapshot(&status).await?;
            // A commit in between would pair the new files with the old HEAD.
            if worktree.head().await?.commit == status.head.commit {
                return Ok(Snapshot { tree, status, skipped });
            }
        }
        Err(Error::conflict("The worktree is changing too quickly. Try again.").code("git-locked"))
    }
}

impl Worktree {
    /// Start a review without waiting for upstream history or file contents.
    pub async fn prepare_snapshot(&self) -> Result<PendingSnapshot> {
        Ok(PendingSnapshot { worktree: self.clone(), status: self.local_status().await? })
    }

    /// Freeze just the checkout. Comparing an agent's edits does not need
    /// the tracking branch or its ahead/behind counts.
    pub async fn local_snapshot(&self) -> Result<Snapshot> {
        self.prepare_snapshot().await?.finish().await
    }

    /// Freeze the checkout as it is now.
    pub async fn snapshot(&self) -> Result<Snapshot> {
        let mut snapshot = self.local_snapshot().await?;
        self.add_tracking(&mut snapshot.status).await?;
        Ok(snapshot)
    }

    /// The index as a tree: what is staged. Fails while there are conflicts.
    pub async fn staged_tree(&self) -> Result<Oid> {
        let _reading = self.own.in_use.read().await;
        if let Some(commit) = self.head().await?.commit
            && self.has_many_files().await?
        {
            match self.staged_overlay(commit).await {
                Err(error) if error.has_code("missing-objects") => {}
                tree => return tree,
            }
        }
        let index = self.private_folder().await?.join(format!("staged-{}", hex_token(4)));
        let (from, to) = (self.git_dir.join("index"), index.clone());
        let copied = blocking(move || match Stamp::read(&from) {
            Some(_) => copy_index(&from, &to).map(|()| true),
            None => Ok(false),
        });
        if !copied.await? {
            return Ok(self.repository().empty_tree());
        }
        let tree = self.write_tree(&index).await;
        let _ = tokio::fs::remove_file(&index).await;
        tree
    }

    async fn write_snapshot(&self, status: &Status) -> Result<(Oid, Vec<RepoPath>)> {
        if status.total > status.changes.len() {
            return Err(Error::too_large(format!(
                "{} files have changed here, which is too many to compare. Folders with generated files may be missing from .gitignore.",
                status.total
            ))
            .code("too-many-changes"));
        }
        let _reading = self.own.in_use.read().await;
        let mut shelf = self.own.shelf.lock().await;
        if let Some(commit) = status.head.commit
            && self.prefers_overlay(status).await?
        {
            // Put back only when complete.
            let mut overlay = std::mem::take(&mut shelf.overlay);
            match self.overlay_snapshot(&mut overlay, commit, status).await {
                // The complete index does not need the last commit.
                Err(error) if error.has_code("missing-objects") => {}
                Err(error) => return Err(error),
                Ok(found) => {
                    shelf.overlay = overlay;
                    return Ok(found);
                }
            }
        }
        let index = self.private_folder().await?.join("snapshot-index");
        // Put back only when complete: a cancelled or failed attempt leaves
        // the private index in an unknown state, and the next one starts over.
        let mut state = std::mem::take(&mut *shelf);

        let users = self.git_dir.join("index");
        let source = blocking(move || Ok(Stamp::read(&users))).await?;
        let (files, skipped) = self.edited_files(status).await?;

        // A newly skipped file may still have its previous version in the
        // private index. Restore it from the real index, never from disk.
        let current = matches!(state.source, Some((from, at))
            if from == source && at.elapsed() < SHELF_LIFE && index.is_file())
            && !skipped.iter().any(|path| state.applied.contains_key(path));
        if !current {
            let (from, to) = (self.git_dir.join("index"), index.clone());
            blocking(move || {
                let mut lock = to.clone().into_os_string();
                lock.push(".lock");
                // Left behind if Git was killed. Nobody else uses this index.
                for stale in [Path::new(&lock), &to] {
                    let _ = std::fs::remove_file(stale);
                }
                if source.is_some() { copy_index(&from, &to) } else { Ok(()) }
            })
            .await?;
            state = Shelf { source: Some((source, Instant::now())), ..Shelf::default() };
        }

        // Also what is no longer listed: it went back to how the index has it.
        let settled = |path: &RepoPath, now: Option<&Option<Stamp>>| {
            let same = now.is_some() && now == state.applied.get(path);
            same && !now.copied().flatten().is_some_and(|stamp| stamp.is_fresh())
        };
        let gone = state.applied.keys().filter(|path| !files.contains_key(*path));
        let mut paths: Vec<&RepoPath> =
            files.keys().chain(gone).filter(|path| !settled(path, files.get(*path))).collect();
        // Where a file became a folder, Git has to see the file's name first.
        paths.sort_unstable();
        let tree = match state.tree {
            Some(tree) if paths.is_empty() => tree,
            _ => {
                if !paths.is_empty() {
                    self.add_to(&index, &paths).await?;
                }
                self.write_tree(&index).await?
            }
        };
        *shelf = Shelf { applied: files, tree: Some(tree), ..state };
        Ok((tree, skipped))
    }

    /// Files that differ from the index, as they are now, and those that are left out.
    async fn edited_files(
        &self,
        status: &Status,
    ) -> Result<(FxHashMap<RepoPath, Option<Stamp>>, Vec<RepoPath>)> {
        let root = self.root.clone();
        let wanted: Vec<RepoPath> = status
            .changes
            .iter()
            .filter(|change| change.unstaged.is_some() && !change.is_nested_repository())
            .flat_map(|change| {
                let moved = change.unstaged == Some(ChangeKind::Renamed);
                std::iter::once(change.path.clone()).chain(change.from.clone().filter(|_| moved))
            })
            .collect();
        blocking(move || {
            let (mut files, mut skipped) = (FxHashMap::default(), Vec::new());
            for path in wanted {
                match look_at(&root, &path) {
                    Some(found) => drop(files.insert(path, found)),
                    None => skipped.push(path),
                }
            }
            Ok((files, skipped))
        })
        .await
    }

    /// Put the changed files into the last commit's tree.
    async fn overlay_snapshot(
        &self,
        overlay: &mut Overlay,
        commit: Oid,
        status: &Status,
    ) -> Result<(Oid, Vec<RepoPath>)> {
        if overlay.since.is_none_or(|since| since.elapsed() > SHELF_LIFE) {
            *overlay = Overlay { since: Some(Instant::now()), ..Overlay::default() };
        }
        let (files, skipped) = self.edited_files(status).await?;
        let mut edits = Edits::new();
        for change in &status.changes {
            if change.staged == Some(ChangeKind::Renamed)
                && let Some(from) = &change.from
            {
                edits.insert(from.clone(), None);
            }
        }
        // What the index has, where that is not what is in the file.
        let kept = status.changes.iter().filter(|change| !change.is_nested_repository());
        edits.extend(kept.map(|change| (change.path.clone(), change.indexed)));

        let mut unread = Vec::new();
        let mut read = FxHashMap::default();
        for (path, stamp) in &files {
            let Some(stamp) = stamp else {
                edits.insert(path.clone(), None);
                continue;
            };
            let indexed = edits.get(path).copied().flatten();
            let same = |(seen, of, entry): &&(Stamp, Option<Entry>, Option<Entry>)| {
                // A submodule's folder does not tell which commit it is on.
                let is_file = !entry.is_some_and(|entry| entry.is_submodule());
                seen == stamp && *of == indexed && is_file && !stamp.is_fresh()
            };
            match overlay.read.get(path).filter(same) {
                Some(known) => drop(read.insert(path.clone(), *known)),
                None => unread.push((path, indexed)),
            }
        }
        for (path, entry) in self.entries_on_disk(&unread).await? {
            // Files that Git found inside one that became a folder have no stamp.
            if let Some(Some(stamp)) = files.get(&path) {
                let indexed = edits.get(&path).copied().flatten();
                read.insert(path, (*stamp, indexed, entry));
            }
        }
        edits.extend(read.iter().map(|(path, (_, _, entry))| (path.clone(), *entry)));
        overlay.read = read;
        let tree = match &overlay.last {
            Some((of, with, tree)) if *of == commit && *with == edits => *tree,
            _ => self.edited_tree(commit, &edits).await?,
        };
        overlay.last = Some((commit, edits, tree));
        Ok((tree, skipped))
    }

    /// Update entries of a private index from the files on disk.
    pub(crate) async fn add_to(&self, index: &Path, paths: &[&RepoPath]) -> Result<()> {
        let mut input = Vec::new();
        for path in paths {
            input.extend_from_slice(path.bytes());
            input.push(0);
        }
        let args = ["update-index", "-z", "--add", "--remove", "--replace", "--stdin"];
        let mut call = self.privately(self.read(args), index).await?;
        if paths.len() >= PACKED {
            // Git writes files above this size straight into a pack. One pack
            // instead of thousands of small files is about five times faster.
            // Files that need conversion are still written one by one.
            call = call.config("core.bigFileThreshold=1");
        }
        call.input(input)
            .deadline(Duration::from_secs(600))
            .bytes("The state of the worktree could not be saved.")
            .await
            .map(drop)
    }

    async fn write_tree(&self, index: &Path) -> Result<Oid> {
        let lead = "The state of the worktree could not be saved.";
        let call = self.privately(self.read(["write-tree"]), index).await?;
        let (ended, tree) = call.output(1024).await?;
        if ended.stderr.contains("unmerged") {
            return Err(Error::conflict("Resolve the conflicts first.").code("conflicts"));
        }
        ended.check(lead)?;
        Oid::from_hex(line(&tree)).ok_or_else(|| Error::internal(lead))
    }

    /// Point a call at a private index and at our own object store.
    pub(crate) async fn privately(&self, call: Call, index: &Path) -> Result<Call> {
        let repository = self.repository();
        let store = repository.store().await?;
        let shared = repository.repo.common.join("objects");
        let others = call.toolchain().variable(ALTERNATES);
        Ok(call
            .env("GIT_INDEX_FILE", index)
            .env("GIT_OBJECT_DIRECTORY", store)
            .env(ALTERNATES, path_list(&shared, others))
            .config("core.fsmonitor=false")
            .config("core.untrackedCache=false")
            .config("core.splitIndex=false")
            // Nothing here has to survive a power failure.
            .config("core.fsync=none")
            .config("core.fsyncObjectFiles=false")
            .config("index.skipHash=true")
            // Refusing a mixed file is for commits.
            .config("core.safecrlf=false"))
    }
}

/// A file's version, or `Some(None)` when it is gone. `None` when it has to be
/// left out. Submodules and links count as files.
fn look_at(root: &Path, path: &RepoPath) -> Option<Option<Stamp>> {
    let file = path.within(root)?;
    let Ok(found) = std::fs::symlink_metadata(&file) else { return Some(None) };
    // A folder has taken the file's place. Git refuses the name of a folder
    // unless it is a submodule.
    if found.is_dir() && !file.join(".git").exists() {
        return Some(None);
    }
    if found.is_file() {
        let readable = std::fs::File::open(&file);
        if found.len() > Snapshot::LARGEST_FILE || readable.is_err() {
            // Deleted between the two looks.
            return (!file.exists()).then_some(None);
        }
    }
    Some(Some(Stamp::of(&found)))
}

pub(crate) const ALTERNATES: &str = "GIT_ALTERNATE_OBJECT_DIRECTORIES";

/// Folders the way Git splits the variable, before those already in it.
pub(crate) fn path_list(folder: &Path, more: Option<OsString>) -> OsString {
    let separator = if cfg!(windows) { ';' } else { ':' };
    let mut list = match folder.to_str() {
        Some(text) if text.contains([separator, '"']) => {
            format!("\"{}\"", text.replace('\\', "\\\\").replace('"', "\\\"")).into()
        }
        _ => folder.as_os_str().to_owned(),
    };
    if let Some(more) = more.filter(|more| !more.is_empty()) {
        list.push(separator.to_string());
        list.push(more);
    }
    list
}

impl Repository {
    /// Where snapshots put new objects. Created when first needed.
    async fn store(&self) -> Result<PathBuf> {
        let repo = &self.repo;
        let prepare = || async {
            let store = repo.common.join("elevenex").join("objects");
            tokio::fs::create_dir_all(&store).await?;
            repo.objects.store_added();
            Ok::<_, Error>(store)
        };
        let store = repo.store.folder.get_or_try_init(prepare).await?.clone();
        let mut swept = repo.store.swept.lock();
        if swept.is_none_or(|at| at.elapsed() > SWEEP_EVERY) {
            *swept = Some(Instant::now());
            let old = store.clone();
            repo.host.life.spawn(blocking(move || {
                sweep(&old);
                Ok(())
            }));
        }
        Ok(store)
    }

    /// Let a read see snapshots as well.
    pub(crate) async fn with_snapshots(&self, call: Call) -> Call {
        let store = self.repo.common.join("elevenex").join("objects");
        if !tokio::fs::try_exists(&store).await.unwrap_or(false) {
            return call;
        }
        let others = call.toolchain().variable(ALTERNATES);
        call.env(ALTERNATES, path_list(&store, others))
    }
}

/// The repository's store of snapshot objects.
#[derive(Default)]
pub(crate) struct Store {
    folder: tokio::sync::OnceCell<PathBuf>,
    swept: parking_lot::Mutex<Option<Instant>>,
}

/// From this many files on, a snapshot is written as a pack.
const PACKED: usize = 200;

/// Delete objects no snapshot has used for longer than promised. Git renews
/// the time of an object it would write again, and of the pack that has it.
fn sweep(store: &Path) {
    // Neither a relocated object store nor a junction in a fan-out directory
    // grants permission to delete the files it leads to.
    if !crate::canonical(store).is_ok_and(|real| real == store) {
        return;
    }
    let list = |folder: &Path| std::fs::read_dir(folder).into_iter().flatten().flatten();
    let hex = |entry: &std::fs::DirEntry, lengths: &[usize]| {
        let name = entry.file_name();
        let bytes = name.as_encoded_bytes();
        lengths.contains(&bytes.len()) && bytes.iter().all(u8::is_ascii_hexdigit)
    };
    let unused = |entry: &std::fs::DirEntry| {
        let Ok(file) = entry.metadata() else { return false };
        let age = file.modified().ok().and_then(|at| at.elapsed().ok());
        file.is_file() && age.is_some_and(|age| age > Snapshot::KEPT)
    };
    for folder in list(store) {
        if !folder.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        if folder.file_name() == "pack" {
            for pack in list(&folder.path()).filter(|entry| is_pack(&entry.path())) {
                if unused(&pack) {
                    // Without its index Git does not look into a pack.
                    for part in ["idx", "rev", "pack"] {
                        let _ = std::fs::remove_file(pack.path().with_extension(part));
                    }
                }
            }
            continue;
        }
        if !hex(&folder, &[2]) {
            continue;
        }
        for object in list(&folder.path()) {
            // Loose SHA-1 and SHA-256 objects have two digits in the directory.
            if !hex(&object, &[38, 62]) {
                continue;
            }
            if unused(&object) {
                let _ = std::fs::remove_file(object.path());
            }
        }
    }
}

/// `pack-<object id>.pack`, as Git names them.
fn is_pack(path: &Path) -> bool {
    let name = path.file_name().and_then(|name| name.to_str());
    let id = name.and_then(|name| name.strip_prefix("pack-")?.strip_suffix(".pack"));
    id.is_some_and(|id| [40, 64].contains(&id.len()) && id.bytes().all(|b| b.is_ascii_hexdigit()))
}

impl Worktree {
    /// A folder of this engine's own for private indexes of this worktree. A
    /// second engine on the same repository has another one.
    pub(crate) async fn private_folder(&self) -> Result<PathBuf> {
        let prepare = || async {
            let all = self.git_dir.join("elevenex");
            let own = all.join(format!("engine-{}", self.repo().host.instance));
            let folder = own.clone();
            blocking(move || {
                // Of engines that crashed. A living one that finds its files
                // gone makes them again.
                let unused = |path: &Path| {
                    let used = std::fs::metadata(path).and_then(|found| found.modified()).ok();
                    used.and_then(|at| at.elapsed().ok()).is_some_and(|age| age > SWEEP_EVERY)
                };
                for entry in std::fs::read_dir(&all).into_iter().flatten().flatten() {
                    let ours = entry.file_name().to_string_lossy().starts_with("engine-");
                    if ours && unused(&entry.path()) {
                        let _ = std::fs::remove_dir_all(entry.path());
                    }
                }
                Ok(())
            })
            .await?;
            Ok::<_, Error>(folder)
        };
        let folder = self.own.folder.get_or_try_init(prepare).await?.clone();
        tokio::fs::create_dir_all(&folder).await?;
        Ok(folder)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_folders_git_would_split() {
        let list = |path: &str| path_list(Path::new(path), None).into_string().unwrap();
        assert_eq!(list("/a b"), "/a b");
        assert_eq!(list("/a\"b\\c"), r#""/a\"b\\c""#);
        let odd = if cfg!(windows) { "C:/a;b" } else { "/a:b" };
        assert_eq!(list(odd), format!("\"{odd}\""));
        let more = path_list(Path::new("/a"), Some("/x".into())).into_string().unwrap();
        assert_eq!(more, if cfg!(windows) { "/a;/x" } else { "/a:/x" });
    }
}
