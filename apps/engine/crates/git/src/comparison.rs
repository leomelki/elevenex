//! Comparing two trees, and the files in them.
//!
//! Everything a person reviews is such a pair: a commit with its parent, a
//! branch's starting point or the last commit with a [`crate::Snapshot`] of
//! the checkout, or the snapshots before and after a turn. Trees never change,
//! so neither does the answer, and it can be kept and paged through while the
//! files on disk move on.

use crate::{
    ChangeKind, Entry, Lines, Oid, RepoPath, Repository, TextDiff,
    diff::{count, is_binary, lfs_size},
    repository::blocking,
};
use base::{Error, Flight, Result, Weighted};
use bytes::Bytes;
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use std::sync::Arc;

/// The files that differ between two trees.
#[derive(Clone, Debug)]
pub struct Comparison {
    /// The tree or commit on each side.
    pub old: Oid,
    pub new: Oid,
    /// By path, at most [`Comparison::MOST_FILES`]; `total` counts all.
    pub files: Vec<FileChange>,
    pub total: usize,
    /// Sum over all files with a line count.
    pub lines: Lines,
    /// False when there were too many files to look into. Then renames appear
    /// as a deletion and an addition, and no file has a line count.
    pub detailed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileChange {
    pub path: RepoPath,
    /// Where a renamed file was before.
    pub from: Option<RepoPath>,
    pub kind: ChangeKind,
    pub old: Option<Entry>,
    pub new: Option<Entry>,
    /// `None` for binary files, submodules, very large files and Git LFS files.
    pub lines: Option<Lines>,
}

/// What can be shown of one changed file.
#[derive(Clone)]
pub enum FileDiff {
    /// Also for a symbolic link, whose text is its target. Without edits when
    /// only the name or mode changed.
    Text(Arc<TextDiff>),
    Binary {
        old: Option<u64>,
        new: Option<u64>,
    },
    /// Larger than the caller allowed. The larger side has this many bytes.
    TooLarge(u64),
    /// Sizes of the real contents, which Git LFS keeps elsewhere.
    Lfs {
        old: Option<u64>,
        new: Option<u64>,
    },
    /// The commits a submodule points to.
    Submodule {
        old: Option<Oid>,
        new: Option<Oid>,
    },
}

pub(crate) struct Comparisons {
    flight: Flight<(Oid, Oid), Arc<Comparison>>,
    kept: Arc<Mutex<Kept>>,
    /// By the two blobs. `None` when they have no lines to count.
    counts: Arc<Mutex<FxHashMap<Pair, Option<Lines>>>>,
}

type Pair = (Option<Oid>, Option<Oid>);
type Kept = Weighted<(Oid, Oid), Arc<Comparison>>;

impl Default for Comparisons {
    fn default() -> Self {
        Self {
            flight: Flight::default(),
            kept: Arc::new(Mutex::new(Weighted::new(8 * 1024 * 1024))),
            counts: Arc::default(),
        }
    }
}

/// Files whose lines are counted. More than this nobody reads one by one.
const MOST_DETAILED: usize = 3000;
const LARGEST_COUNTED: u64 = 2 * 1024 * 1024;
const BATCH: usize = 64;
const MOST_COUNTS: usize = 50_000;

impl Comparison {
    pub const MOST_FILES: usize = 20_000;

    pub fn file(&self, path: &str) -> Option<&FileChange> {
        self.files.iter().find(|file| file.path == *path)
    }
}

impl Repository {
    /// Compare two trees, given by themselves or as commits. Use
    /// [`Repository::empty_tree`] where there is nothing to compare with.
    pub async fn compare(&self, old: Oid, new: Oid) -> Result<Arc<Comparison>> {
        let comparisons = &self.repo.comparisons;
        if let Some(known) = comparisons.kept.lock().get(&(old, new)) {
            return Ok(known.clone());
        }
        let (repository, kept) = (self.clone(), comparisons.kept.clone());
        let work = move || async move {
            let found = Arc::new(repository.read_comparison(old, new).await?);
            let weight =
                200 + found.files.iter().map(|f| 200 + f.path.bytes().len()).sum::<usize>();
            kept.lock().insert((old, new), found.clone(), weight);
            Ok(found)
        };
        comparisons.flight.run((old, new), work).await
    }

    /// The tree without files, in this repository's hash format.
    pub fn empty_tree(&self) -> Oid {
        Oid::empty_tree_in(self.repo.sha256)
    }

    async fn read_comparison(&self, old: Oid, new: Oid) -> Result<Comparison> {
        // Finding renames reads contents, so first see how much there is.
        let (mut files, total) = self.list_differences(old, new, "--no-renames").await?;
        let detailed = total <= MOST_DETAILED;
        let mut lines = Lines::default();
        if detailed {
            let may_be_renamed = |kind| files.iter().any(|file| file.kind == kind);
            if may_be_renamed(ChangeKind::Added) && may_be_renamed(ChangeKind::Deleted) {
                files = self.list_differences(old, new, "--find-renames").await?.0;
            }
            self.count_lines(&mut files).await?;
            files.iter().filter_map(|file| file.lines).for_each(|found| lines += found);
        }
        let total = if detailed { files.len() } else { total };
        Ok(Comparison { old, new, files, total, lines, detailed })
    }

    async fn list_differences(
        &self,
        old: Oid,
        new: Oid,
        renames: &str,
    ) -> Result<(Vec<FileChange>, usize)> {
        let (old, new) = (old.to_string(), new.to_string());
        let args = ["diff-tree", "-r", "-z", "--raw", "--no-abbrev", "-l500", renames, &old, &new];
        let (mut files, mut total) = (Vec::new(), 0);
        let mut header: Option<Header> = None;
        let mut first_path: Option<RepoPath> = None;
        self.with_snapshots(self.read(args))
            .await
            .records("The two versions could not be compared.", |record| {
                let odd = || Error::internal("Git described a change in an unexpected way.");
                let Some(current) = &header else {
                    header = Some(Header::parse(record).ok_or_else(odd)?);
                    return Ok(());
                };
                let path = RepoPath::new(record);
                if current.has_two_paths() && first_path.is_none() {
                    first_path = Some(path);
                    return Ok(());
                }
                total += 1;
                if files.len() < Comparison::MOST_FILES {
                    files.push(FileChange {
                        path,
                        from: first_path.take(),
                        kind: current.kind,
                        old: current.old,
                        new: current.new,
                        lines: None,
                    });
                }
                (header, first_path) = (None, None);
                Ok(())
            })
            .await?;
        Ok((files, total))
    }

    async fn count_lines(&self, files: &mut [FileChange]) -> Result<()> {
        let counts = self.repo.comparisons.counts.clone();
        let mut unknown: Vec<Pair> = {
            let counts = counts.lock();
            let pairs = files.iter().filter_map(countable);
            pairs.filter(|pair| !counts.contains_key(pair)).collect()
        };
        unknown.sort_unstable();
        unknown.dedup();
        let mut fresh = FxHashMap::default();
        for batch in unknown.chunks(BATCH) {
            let pairs = batch.to_vec();
            let contents = self.pairs(&pairs, LARGEST_COUNTED).await?;
            let counted = blocking(move || {
                let count_pair = |(pair, sides): (Pair, [Side; 2])| {
                    let [Side::Bytes(old), Side::Bytes(new)] = sides else { return (pair, None) };
                    let opaque = is_binary(&old)
                        || is_binary(&new)
                        || lfs_size(&old).or(lfs_size(&new)).is_some();
                    (pair, (!opaque).then(|| count(&old, &new, false)))
                };
                Ok(pairs.into_iter().zip(contents).map(count_pair).collect::<Vec<_>>())
            });
            fresh.extend(counted.await?);
        }
        let mut counts = counts.lock();
        for file in files {
            file.lines = countable(file)
                .and_then(|pair| fresh.get(&pair).or_else(|| counts.get(&pair)).copied().flatten());
        }
        if counts.len() + fresh.len() > MOST_COUNTS {
            counts.clear();
        }
        counts.extend(fresh);
        Ok(())
    }

    /// The contents of one changed file, side by side. `limit` bounds each
    /// side in bytes.
    pub async fn file_diff(&self, file: &FileChange, limit: u64) -> Result<FileDiff> {
        if [file.old, file.new].iter().flatten().any(Entry::is_submodule) {
            let commit =
                |entry: Option<Entry>| entry.filter(Entry::is_submodule).map(|entry| entry.id);
            return Ok(FileDiff::Submodule { old: commit(file.old), new: commit(file.new) });
        }
        let ids = (file.old.map(|entry| entry.id), file.new.map(|entry| entry.id));
        let mut found = self.pairs(&[ids], limit).await?;
        let Some([old, new]) = found.pop() else {
            return Err(Error::internal("Git returned no contents."));
        };
        let (old, new) = match (old, new) {
            (Side::Bytes(old), Side::Bytes(new)) => (old, new),
            (Side::Missing, _) | (_, Side::Missing) => {
                return Err(Error::unavailable("This version of the file is no longer stored.")
                    .code("missing-objects"));
            }
            (old, new) => return Ok(FileDiff::TooLarge(old.size().max(new.size()))),
        };
        let present = |entry: Option<Entry>, size: u64| entry.map(|_| size);
        if let (Some(_), _) | (_, Some(_)) = (lfs_size(&old), lfs_size(&new)) {
            let size = |bytes: &Bytes| lfs_size(bytes).unwrap_or(bytes.len() as u64);
            let (old, new) = (present(file.old, size(&old)), present(file.new, size(&new)));
            return Ok(FileDiff::Lfs { old, new });
        }
        if is_binary(&old) || is_binary(&new) {
            return Ok(FileDiff::Binary {
                old: present(file.old, old.len() as u64),
                new: present(file.new, new.len() as u64),
            });
        }
        let compute = move || Ok(FileDiff::Text(Arc::new(TextDiff::new(old, new))));
        blocking(compute).await
    }

    /// Contents for pairs of blobs, where an absent side is an empty file.
    async fn pairs(&self, pairs: &[Pair], limit: u64) -> Result<Vec<[Side; 2]>> {
        let ids: Vec<Oid> = pairs.iter().flat_map(|(old, new)| [*old, *new]).flatten().collect();
        let mut found = self.objects(&ids, limit).await?.into_iter();
        let mut side = |id: Option<Oid>| match id {
            None => Side::Bytes(Bytes::new()),
            Some(_) => match found.next().flatten() {
                None => Side::Missing,
                Some(object) => object.bytes.map_or(Side::Large(object.size), Side::Bytes),
            },
        };
        Ok(pairs.iter().map(|(old, new)| [side(*old), side(*new)]).collect())
    }
}

enum Side {
    Bytes(Bytes),
    Large(u64),
    Missing,
}

impl Side {
    fn size(&self) -> u64 {
        match self {
            Self::Bytes(bytes) => bytes.len() as u64,
            Self::Large(size) => *size,
            Self::Missing => 0,
        }
    }
}

fn countable(file: &FileChange) -> Option<Pair> {
    let submodule = [file.old, file.new].iter().flatten().any(Entry::is_submodule);
    (!submodule).then(|| (file.old.map(|entry| entry.id), file.new.map(|entry| entry.id)))
}

/// `:<mode> <mode> <id> <id> <letter><score>`
struct Header {
    old: Option<Entry>,
    new: Option<Entry>,
    kind: ChangeKind,
}

impl Header {
    fn parse(record: &[u8]) -> Option<Self> {
        let mut parts = record.strip_prefix(b":")?.split(|byte| *byte == b' ');
        let (old_mode, new_mode) = (parts.next()?, parts.next()?);
        let (old, new) = (parts.next()?, parts.next()?);
        Some(Self {
            old: Entry::parse(old_mode, old),
            new: Entry::parse(new_mode, new),
            kind: ChangeKind::from_letter(*parts.next()?.first()?)?,
        })
    }
    fn has_two_paths(&self) -> bool {
        matches!(self.kind, ChangeKind::Renamed | ChangeKind::Copied)
    }
}
