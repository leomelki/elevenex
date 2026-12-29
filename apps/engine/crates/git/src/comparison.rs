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
    flight: Flight<(Oid, Oid, bool), Arc<Comparison>>,
    kept: Arc<Mutex<Kept>>,
    /// By the two blobs, shared by comparisons, reviews and commit previews.
    counts: Mutex<FxHashMap<Pair, FileMeasure>>,
}

/// Summary of a file without allocating a line index or building diff hunks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileMeasure {
    Lines(Lines),
    Binary,
    Large,
    /// A submodule, Git LFS pointer or unavailable object.
    Pointer,
}

type Pair = (Option<Oid>, Option<Oid>);
type Kept = Weighted<(Oid, Oid, bool), Arc<Comparison>>;

impl Default for Comparisons {
    fn default() -> Self {
        Self {
            flight: Flight::default(),
            kept: Arc::new(Mutex::new(Weighted::new(8 * 1024 * 1024))),
            counts: Mutex::default(),
        }
    }
}

/// Files whose lines are counted. More than this nobody reads one by one.
const MOST_DETAILED: usize = 3000;
const LARGEST_COUNTED: u64 = 2 * 1024 * 1024;
// At most 32 MiB of file contents per batch, even for large binary assets.
const BATCH: usize = 8;
const MOST_COUNTS: usize = 50_000;

impl Comparison {
    pub const MOST_FILES: usize = 20_000;

    pub fn file(&self, path: &str) -> Option<&FileChange> {
        self.files.iter().find(|file| file.path == *path)
    }
}

impl Repository {
    /// Keep a self-contained delta against an already protected task base.
    /// Including changed subtrees (the -t option) lets Git read the complete
    /// result after a staging reset, GC or the expiry of a review snapshot.
    /// The two immutable trees let Git prune unchanged directories.
    pub async fn pack_candidate(
        &self,
        base: Oid,
        tree: Oid,
        destination: &std::path::Path,
    ) -> Result<()> {
        const LIMIT: usize = 16 * 1024 * 1024;
        const FAILED: &str = "The Inbox candidate could not be preserved.";
        if self.candidate_objects.is_none() {
            return Err(Error::forbidden("This is not a private candidate store."));
        }
        let large = || {
            Error::too_large(
                "Limit the result to 32,768 changed Git objects and 16 MiB packed. Exclude generated data or split the work.",
            )
            .code("inbox-candidate-limit")
        };
        let mut objects = format!("{tree}\n").into_bytes();
        let mut count = 1;
        let mut header = true;
        let args = [
            "diff-tree",
            "-r",
            "-t",
            "-z",
            "--raw",
            "--no-abbrev",
            "--no-renames",
            "--no-commit-id",
            "--ignore-submodules=none",
        ];
        self.with_snapshots(self.read(args).arg(base.to_string()).arg(tree.to_string()))
            .await
            .records(FAILED, |record| {
                if header {
                    let change = Header::parse(record).ok_or_else(|| Error::internal(FAILED))?;
                    if let Some(entry) = change.new.filter(|entry| !entry.is_submodule()) {
                        count += 1;
                        if count > 32768 {
                            return Err(large());
                        }
                        objects.extend_from_slice(entry.id.to_string().as_bytes());
                        objects.push(b'\n');
                    }
                }
                header = !header;
                Ok(())
            })
            .await?;
        if !header {
            return Err(Error::internal(FAILED));
        }
        let pack = self.read([
            "pack-objects",
            "--stdout",
            "--threads=1",
            "--no-reuse-delta",
            "--window=0",
        ]);
        let (end, bytes) =
            self.with_snapshots(pack).await.input(objects).output(LIMIT).await.map_err(
                |error| if error.has_code("output-too-large") { large() } else { error },
            )?;
        end.check(FAILED)?;
        // index-pack verifies the stream and writes only in the unpublished
        // application directory. No repository objects or refs are installed.
        self.read(["index-pack", "--stdin", "--threads=1"])
            .env("GIT_OBJECT_DIRECTORY", destination)
            .env("GIT_ALTERNATE_OBJECT_DIRECTORIES", "")
            .input(bytes)
            .bytes(FAILED)
            .await?;
        Ok(())
    }

    /// Compare two trees, given by themselves or as commits. Use
    /// [`Repository::empty_tree`] where there is nothing to compare with.
    pub async fn compare(&self, old: Oid, new: Oid) -> Result<Arc<Comparison>> {
        let comparisons = &self.repo.comparisons;
        let key = (old, new, self.managed);
        if let Some(known) = comparisons.kept.lock().get(&key) {
            return Ok(known.clone());
        }
        let (repository, kept) = (self.clone(), comparisons.kept.clone());
        let work = move || async move {
            let found = Arc::new(repository.read_comparison(old, new).await?);
            let weight =
                200 + found.files.iter().map(|f| 200 + f.path.bytes().len()).sum::<usize>();
            kept.lock().insert(key, found.clone(), weight);
            Ok(found)
        };
        comparisons.flight.run(key, work).await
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
            let changes: Vec<_> = files.iter().collect();
            let measures = self.measure_files(&changes).await?;
            for (file, measure) in files.iter_mut().zip(measures) {
                if let FileMeasure::Lines(found) = measure {
                    file.lines = Some(found);
                    lines += found;
                }
            }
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

    /// Already known without reading contents, including counts from earlier pages.
    pub fn known_measure(&self, file: &FileChange) -> Option<FileMeasure> {
        if let Some(lines) = file.lines {
            return Some(FileMeasure::Lines(lines));
        }
        match countable(file) {
            Some(pair) => self.repo.comparisons.counts.lock().get(&pair).copied(),
            None => Some(FileMeasure::Pointer),
        }
    }

    /// In request order, sharing work for identical changes under different names.
    /// A measurement can outlive a page, but a missing object may arrive later.
    pub async fn measure_files(&self, files: &[&FileChange]) -> Result<Vec<FileMeasure>> {
        let mut results = Vec::with_capacity(files.len());
        let mut unknown = Vec::new();
        for (index, file) in files.iter().enumerate() {
            let known = self.known_measure(file);
            if known.is_none()
                && let Some(pair) = countable(file)
            {
                unknown.push((pair, index));
            }
            results.push(known.unwrap_or(FileMeasure::Pointer));
        }
        if unknown.is_empty() {
            return Ok(results);
        }
        unknown.sort_unstable();
        let mut unique: Vec<_> = unknown.iter().map(|(pair, _)| *pair).collect();
        unique.dedup();
        let mut pending = unknown.into_iter().peekable();
        for pairs in unique.chunks(BATCH) {
            let contents = self.pairs(pairs, LARGEST_COUNTED).await?;
            let counted =
                blocking(move || Ok(contents.into_iter().map(measure).collect::<Vec<_>>())).await?;
            let mut cache = self.repo.comparisons.counts.lock();
            if cache.len() + pairs.len() > MOST_COUNTS {
                cache.clear();
            }
            for (&pair, found) in pairs.iter().zip(counted) {
                if let Some(value) = found {
                    cache.insert(pair, value);
                }
                while let Some((_, at)) = pending.next_if(|(key, _)| *key == pair) {
                    results[at] = found.unwrap_or(FileMeasure::Pointer);
                }
            }
        }
        Ok(results)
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

fn measure(sides: [Side; 2]) -> Option<FileMeasure> {
    let [old, new] = match sides {
        [Side::Missing, _] | [_, Side::Missing] => return None,
        [Side::Large(_), _] | [_, Side::Large(_)] => return Some(FileMeasure::Large),
        [Side::Bytes(old), Side::Bytes(new)] => [old, new],
    };
    Some(if lfs_size(&old).or_else(|| lfs_size(&new)).is_some() {
        FileMeasure::Pointer
    } else if is_binary(&old) || is_binary(&new) {
        FileMeasure::Binary
    } else {
        FileMeasure::Lines(count(&old, &new, false))
    })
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
