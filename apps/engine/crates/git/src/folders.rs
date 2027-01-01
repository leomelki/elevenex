//! Every folder of a large checkout, to find new files without `git status`.
//!
//! Git finds files it does not track by opening one folder after the other, which takes 6 s for
//! 110 000 folders. The entries of a folder only change together with its time, so once all are
//! known, looking at the times is enough. Git can do that too (`core.untrackedCache`), but it looks
//! at one at a time, and keeps what it knows in the index, where every other index starts without
//! it. Here all processors look: 0.5 s to open every folder, and 0.07 s to see which have changed.
//!
//! This only names places where a new file could be. What is ignored, and what is new, Git says.

use crate::{
    RepoPath, Worktree,
    path::from_git,
    refs::{Stamp, missing},
    repository::blocking,
};
use base::Result;
use rustc_hash::FxHashSet;
use std::{
    collections::BTreeSet,
    hash::{DefaultHasher, Hash, Hasher},
    path::Path,
    sync::Arc,
};

/// The folders Git does not ignore, as they were when last looked at.
pub(crate) struct Folders {
    seen: Vec<Seen>,
    /// The names in `seen`.
    names: FxHashSet<u64>,
    /// Ignored folders, which are not looked into. Asked about once.
    ignored: FxHashSet<u64>,
    tracked: Arc<Tracked>,
    /// Every `.gitignore`. Another version of one can make any file below it new.
    rules: Vec<(RepoPath, Stamp)>,
}

struct Seen {
    name: RepoPath,
    stamp: Stamp,
}

/// What the index had when the folders were first listed, by hash: a list of 550 000 names takes
/// 40 MB. It may be outdated. Then a few files too many are looked at, and those that Git no longer
/// tracks are found in another way.
struct Tracked {
    /// Sorted.
    files: Vec<u64>,
    folders: FxHashSet<u64>,
}

fn hash(name: &[u8]) -> u64 {
    // Two names with the same hash would hide a new file, so not a weak one.
    let mut hasher = DefaultHasher::new();
    name.hash(&mut hasher);
    hasher.finish()
}

/// What one folder has that Git does not track.
struct Listing {
    folder: Seen,
    /// Another repository, whose files are its own.
    nested: bool,
    files: Vec<RepoPath>,
    folders: Vec<RepoPath>,
    rules: Option<(RepoPath, Stamp)>,
}

/// Reading a disk with more threads than this does not pay.
const MOST_THREADS: usize = 12;

impl Worktree {
    /// List all folders. Returns every file that Git might not track.
    pub(crate) async fn list_folders(&self) -> Result<(Folders, BTreeSet<RepoPath>)> {
        let (mut files, mut inner) = (Vec::new(), FxHashSet::default());
        self.read(["ls-files", "-z", "--cached"])
            .config("core.fsmonitor=false")
            .records("The files could not be listed.", |name| {
                files.push(hash(name));
                // Names are sorted, so mostly the innermost folder is known already.
                let ends: Vec<usize> = memchr::memrchr_iter(b'/', name).collect();
                for end in ends {
                    if !inner.insert(hash(&name[..end])) {
                        break;
                    }
                }
                Ok(())
            })
            .await?;
        files.sort_unstable();
        let mut folders = Folders {
            seen: Vec::new(),
            names: FxHashSet::default(),
            ignored: FxHashSet::default(),
            tracked: Arc::new(Tracked { files, folders: inner }),
            rules: Vec::new(),
        };
        let mut found = BTreeSet::new();
        self.explore(&mut folders, vec![RepoPath::new([])], &mut found).await?;
        Ok((folders, found))
    }

    /// Look which folders have changed. Returns what in them Git might not track, or `None` when
    /// all have to be listed again.
    pub(crate) async fn revisit_folders(
        &self,
        folders: Folders,
    ) -> Result<Option<(Folders, BTreeSet<RepoPath>)>> {
        let root = self.root.clone();
        let looked = blocking(move || {
            let same = in_parallel(&folders.rules, |(name, stamp)| {
                stamp_of(&root, name) == Some(*stamp) && !stamp.is_fresh()
            });
            if same.contains(&false) {
                return Ok(None);
            }
            let Folders { seen, mut names, ignored, tracked, rules } = folders;
            let now = in_parallel(&seen, |folder| stamp_of(&root, &folder.name));
            let (mut kept, mut changed) = (Vec::with_capacity(seen.len()), Vec::new());
            for (folder, now) in seen.into_iter().zip(now) {
                match now {
                    // A folder listed in the same instant as it was changed looks unchanged.
                    Some(now) if now == folder.stamp && !now.is_fresh() => kept.push(folder),
                    Some(_) => changed.push(folder.name),
                    None => drop(names.remove(&hash(folder.name.bytes()))),
                }
            }
            Ok(Some((Folders { seen: kept, names, ignored, tracked, rules }, changed)))
        })
        .await?;
        let Some((mut folders, changed)) = looked else { return Ok(None) };
        let mut found = BTreeSet::new();
        let new_rules = self.explore(&mut folders, changed, &mut found).await?;
        Ok((!new_rules).then_some((folders, found)))
    }

    /// List `level` and every folder below it that is not known yet. True if a folder that was
    /// known has got a `.gitignore`.
    async fn explore(
        &self,
        folders: &mut Folders,
        mut level: Vec<RepoPath>,
        found: &mut BTreeSet<RepoPath>,
    ) -> Result<bool> {
        let mut new_rules = false;
        while !level.is_empty() {
            let (root, tracked) = (self.root.clone(), folders.tracked.clone());
            let listings = blocking(move || {
                let listings = in_parallel(&level, |name| list(&root, name, &tracked));
                Ok(level.into_iter().zip(listings).collect::<Vec<_>>())
            })
            .await?;
            let (mut next, mut unsure) = (Vec::new(), Vec::new());
            for (name, listing) in listings {
                let Some(listing) = listing else {
                    folders.names.remove(&hash(name.bytes()));
                    continue;
                };
                let known = !folders.names.insert(hash(name.bytes()));
                if let Some((file, stamp)) = listing.rules
                    && !folders.rules.iter().any(|(rule, _)| *rule == file)
                {
                    new_rules |= known;
                    folders.rules.push((file, stamp));
                }
                if listing.nested {
                    found.insert(name);
                } else {
                    found.extend(listing.files);
                    for inner in listing.folders {
                        let hash = hash(inner.bytes());
                        if folders.names.contains(&hash) || folders.ignored.contains(&hash) {
                            continue;
                        }
                        let to = if folders.tracked.folders.contains(&hash) {
                            &mut next
                        } else {
                            &mut unsure
                        };
                        to.push(inner);
                    }
                }
                folders.seen.push(listing.folder);
            }
            let kept = self.not_ignored(&unsure).await?;
            let all = unsure.iter().map(|folder| hash(folder.bytes()));
            folders.ignored.extend(all);
            for folder in &kept {
                folders.ignored.remove(&hash(folder.bytes()));
            }
            next.extend(kept);
            level = next;
        }
        Ok(new_rules)
    }

    /// Those that Git does not ignore. A name that is not text is kept.
    pub(crate) async fn not_ignored(&self, paths: &[RepoPath]) -> Result<Vec<RepoPath>> {
        if paths.is_empty() {
            return Ok(Vec::new());
        }
        let text = |path: &RepoPath| std::str::from_utf8(path.bytes()).ok().map(str::to_owned);
        let texts: Vec<String> = paths.iter().filter_map(text).collect();
        let ignored: FxHashSet<String> = self.ignored(&texts).await?.into_iter().collect();
        let kept = |path: &&RepoPath| {
            std::str::from_utf8(path.bytes()).map_or(true, |path| !ignored.contains(path))
        };
        Ok(paths.iter().filter(kept).cloned().collect())
    }
}

fn stamp_of(root: &Path, name: &RepoPath) -> Option<Stamp> {
    let path = if name.bytes().is_empty() { root.to_owned() } else { name.within(root)? };
    Stamp::read(&path)
}

/// `None` when it is no folder any more. What it holds is then not there either.
fn list(root: &Path, name: &RepoPath, tracked: &Tracked) -> Option<Listing> {
    let top = name.bytes().is_empty();
    let path = if top { root.to_owned() } else { name.within(root)? };
    // Its time comes first: what changes while it is read is found the next time.
    let found = std::fs::symlink_metadata(&path).ok().filter(std::fs::Metadata::is_dir)?;
    let folder = Seen { name: name.clone(), stamp: Stamp::of(&found) };
    let mut listing =
        Listing { folder, nested: false, files: Vec::new(), folders: Vec::new(), rules: None };
    let entries = match std::fs::read_dir(&path) {
        Ok(entries) => entries,
        Err(error) if missing(&error) => return None,
        // Not readable. Git warns about it and goes on.
        Err(_) => return Some(listing),
    };
    for entry in entries.flatten() {
        let own = entry.file_name();
        let own = own.as_encoded_bytes();
        if own.eq_ignore_ascii_case(b".git") {
            listing.nested = !top && is_repository(&entry.path());
            continue;
        }
        let mut full = Vec::with_capacity(name.bytes().len() + 1 + own.len());
        if !top {
            full.extend_from_slice(name.bytes());
            full.push(b'/');
        }
        full.extend_from_slice(own);
        let Ok(kind) = entry.file_type() else { continue };
        let is_tracked = tracked.files.binary_search(&hash(&full)).is_ok();
        if own == b".gitignore"
            && let Some(stamp) = Stamp::read(&entry.path())
        {
            listing.rules = Some((RepoPath::new(&*full), stamp));
        }
        if kind.is_dir() {
            // Git tracks a submodule like a file.
            if !(is_tracked && is_repository(&path.join(from_git(own)).join(".git"))) {
                listing.folders.push(RepoPath::new(full));
            }
        } else if !is_tracked {
            listing.files.push(RepoPath::new(full));
        }
    }
    Some(listing)
}

/// Whether this `.git` makes its folder a repository. Git goes on into a folder with anything else
/// of that name.
fn is_repository(marker: &Path) -> bool {
    if marker.is_dir() {
        return std::fs::symlink_metadata(marker.join("HEAD")).is_ok();
    }
    std::fs::read(marker).is_ok_and(|text| text.starts_with(b"gitdir: "))
}

/// In order. Blocking.
fn in_parallel<T: Sync, R: Send>(items: &[T], work: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let threads = std::thread::available_parallelism().map_or(4, usize::from).min(MOST_THREADS);
    // A thread costs as much as looking at a few dozen files.
    let part = items.len().div_ceil(threads).max(64);
    if items.len() <= part {
        return items.iter().map(work).collect();
    }
    let work = &work;
    std::thread::scope(|scope| {
        let parts: Vec<_> = items
            .chunks(part)
            .map(|part| scope.spawn(move || part.iter().map(work).collect::<Vec<R>>()))
            .collect();
        let mut done = Vec::with_capacity(items.len());
        for part in parts {
            match part.join() {
                Ok(part) => done.extend(part),
                Err(panic) => std::panic::resume_unwind(panic),
            }
        }
        done
    })
}
