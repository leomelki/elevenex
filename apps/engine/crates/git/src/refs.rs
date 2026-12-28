//! Branches and other refs, read from disk where the format is documented.
//!
//! With the `files` format a ref is a small file, or a line in `packed-refs`.
//! The binary `reftable` format is left to Git: its answer is kept in the same
//! shape as `packed-refs` until the list of tables changes.

use crate::{
    discover::line,
    path::from_git,
    repository::{Repository, blocking},
};
use base::{Error, Flight, Result};
use parking_lot::Mutex;
use std::{
    fs::Metadata,
    io::{self, ErrorKind},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime},
};

use crate::Oid;

pub(crate) const HEADS: &str = "refs/heads/";
pub(crate) const REMOTES: &str = "refs/remotes/";
/// HEAD of every reftable repository, for tools that only know files.
const REFTABLE_HEAD: &[u8] = b"ref: refs/heads/.invalid";

/// The version of a file as far as the file system tells. Git replaces its
/// files as a whole, so on Unix the inode changes even within one clock tick.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct Stamp {
    pub size: u64,
    pub modified: Option<SystemTime>,
    identity: (u64, u64, u32, i64),
}

impl Stamp {
    pub fn of(found: &Metadata) -> Self {
        #[cfg(unix)]
        let identity = {
            use std::os::unix::fs::MetadataExt;
            (found.dev(), found.ino(), found.mode(), found.ctime() << 30 ^ found.ctime_nsec())
        };
        #[cfg(windows)]
        let identity = {
            use std::os::windows::fs::MetadataExt;
            (found.creation_time(), 0, found.file_attributes(), 0)
        };
        Self { size: found.len(), modified: found.modified().ok(), identity }
    }
    /// `None` when there is no such file.
    pub fn read(path: &Path) -> Option<Self> {
        std::fs::symlink_metadata(path).ok().map(|found| Self::of(&found))
    }
    /// Too young to tell a later write of the same size apart.
    pub fn is_fresh(&self) -> bool {
        const COARSEST_CLOCK: Duration = Duration::from_secs(2);
        let age = self.modified.and_then(|at| at.elapsed().ok());
        age.is_none_or(|age| age <= COARSEST_CLOCK)
    }
}

/// Read a file Git may be replacing right now. `None` when it does not exist.
pub(crate) fn read_small(path: &Path) -> Result<Option<Vec<u8>>> {
    read_git_file(path, || std::fs::read(path))
}

pub(crate) fn read_git_file<T>(
    path: &Path,
    mut read: impl FnMut() -> io::Result<T>,
) -> Result<Option<T>> {
    for attempt in 1.. {
        match read() {
            Ok(bytes) => return Ok(Some(bytes)),
            Err(error) if missing(&error) => return Ok(None),
            // `a` is no ref while `a/b` is one.
            Err(_) if path.is_dir() => return Ok(None),
            // On Windows a file cannot be opened while it is being replaced.
            Err(error) if error.kind() == ErrorKind::PermissionDenied && attempt < 6 => {
                std::thread::sleep(Duration::from_millis(attempt * 2));
            }
            Err(error) => return Err(error.into()),
        }
    }
    Ok(None)
}

pub(crate) fn missing(error: &io::Error) -> bool {
    matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

#[derive(Default)]
pub(crate) struct PackedCache {
    kept: Mutex<Option<(Stamp, Arc<Packed>)>>,
    loading: Flight<Stamp, Arc<Packed>>,
}

impl PackedCache {
    fn get(&self, stamp: Stamp) -> Option<Arc<Packed>> {
        self.kept.lock().as_ref().filter(|(of, _)| *of == stamp).map(|(_, packed)| packed.clone())
    }
    fn put(&self, stamp: Stamp, packed: Packed) -> Arc<Packed> {
        let packed = Arc::new(packed);
        *self.kept.lock() = Some((stamp, packed.clone()));
        packed
    }
}

/// Lines of `<id> <name>`, kept as Git wrote them. Tens of thousands of refs
/// are normal, and most are never looked at.
#[derive(Default)]
pub(crate) struct Packed {
    bytes: Vec<u8>,
    sorted: bool,
}

impl Packed {
    fn new(bytes: Vec<u8>) -> Self {
        let header = bytes.split(|b| *b == b'\n').next().unwrap_or_default();
        let sorted = header.starts_with(b"# pack-refs") && has_word(header, b"sorted");
        Self { bytes, sorted }
    }

    fn lookup(&self, name: &str) -> Option<RefLine<'_>> {
        // A name sorts directly before the names it is the beginning of.
        let limit = if self.sorted { 1 } else { usize::MAX };
        self.starting_with(name).take(limit).find(|entry| entry.name == name.as_bytes())
    }

    fn find(&self, name: &str) -> Option<Oid> {
        Oid::from_hex(self.lookup(name)?.hex)
    }

    pub fn names(&self, prefix: &str) -> impl Iterator<Item = &[u8]> {
        self.starting_with(prefix).filter(|entry| entry.target.is_none()).map(|entry| entry.name)
    }

    /// Every ref whose name starts with `prefix`, without reading the others
    /// when the file is sorted.
    fn starting_with(&self, prefix: &str) -> impl Iterator<Item = RefLine<'_>> {
        let (prefix, sorted) = (prefix.as_bytes(), self.sorted);
        let start = if sorted { self.lower_bound(prefix) } else { 0 };
        self.bytes[start..]
            .split(|b| *b == b'\n')
            .filter_map(entry)
            .take_while(move |entry| !sorted || entry.name.starts_with(prefix))
            .filter(move |entry| sorted || entry.name.starts_with(prefix))
    }

    /// Offset of the first line whose name is not below `name`.
    fn lower_bound(&self, name: &[u8]) -> usize {
        let line_start =
            |at: usize| memchr::memrchr(b'\n', &self.bytes[..at]).map_or(0, |newline| newline + 1);
        let (mut low, mut high) = (0, self.bytes.len());
        while low < high {
            let start = line_start(low + (high - low) / 2);
            let end = memchr::memchr(b'\n', &self.bytes[start..])
                .map_or(self.bytes.len(), |length| start + length + 1);
            // Header and peeled-tag lines sort with what follows them.
            let below = match self.bytes[start..end].first() {
                Some(b'#') => true,
                Some(b'^') => {
                    let tag = line_start(start.saturating_sub(1));
                    entry(&self.bytes[tag..start - 1]).is_some_and(|found| found.name < name)
                }
                _ => entry(line(&self.bytes[start..end])).is_some_and(|found| found.name < name),
            };
            if below { low = end } else { high = start }
        }
        low
    }
}

fn has_word(line: &[u8], word: &[u8]) -> bool {
    line.split(u8::is_ascii_whitespace).any(|found| found == word)
}

/// Leave the object id encoded until a caller actually needs its value.
struct RefLine<'a> {
    hex: &'a [u8],
    name: &'a [u8],
    target: Option<&'a [u8]>,
}

fn entry(line: &[u8]) -> Option<RefLine<'_>> {
    let space = memchr::memchr(b' ', line)?;
    if !matches!(space, 40 | 64) {
        return None;
    }
    let rest = &line[space + 1..];
    let (name, target) = match memchr::memchr(0, rest) {
        Some(at) => (&rest[..at], Some(&rest[at + 1..])),
        None => (rest, None),
    };
    Some(RefLine { hex: &line[..space], name, target })
}

/// All refs of a repository at one moment.
pub(crate) struct Refs {
    repository: Repository,
    pub packed: Arc<Packed>,
    /// Refs live in files next to `packed`.
    loose: bool,
}

impl Repository {
    /// Prepare to look up refs. Free of processes, except in a reftable
    /// repository whose refs changed since the last time.
    pub(crate) async fn refs(&self) -> Result<Refs> {
        let repository = self.clone();
        let (reftable, stamp, packed) = blocking(move || {
            let repo = &repository.repo;
            let reftable = uses_reftable(&repo.common)?;
            let file = if reftable { "reftable/tables.list" } else { "packed-refs" };
            let Some(stamp) = Stamp::read(&repo.common.join(file)) else {
                return Ok((reftable, None, Some(Arc::default())));
            };
            let packed = match repo.packed.get(stamp) {
                Some(packed) => Some(packed),
                None if reftable => None,
                None => read_small(&repo.common.join(file))?
                    .map(|bytes| repo.packed.put(stamp, Packed::new(bytes))),
            };
            Ok((reftable, Some(stamp), packed))
        })
        .await?;
        let packed = match (packed, stamp) {
            (Some(packed), _) => packed,
            (None, Some(stamp)) if reftable => {
                let repository = self.clone();
                self.repo.packed.loading.run(stamp, move || async move {
                    if let Some(known) = repository.repo.packed.get(stamp) {
                        return Ok(known);
                    }
                    // Keep aliases in sort order too. Empty lines would break
                    // binary search at every symbolic ref.
                    let format = "--format=%(objectname) %(refname)%(if)%(symref)%(then)%00%(symref)%(end)";
                    let bytes = repository
                        .read(["for-each-ref", "--sort=refname", format])
                        .bytes("The branches could not be read.")
                        .await?;
                    Ok(repository.repo.packed.put(stamp, Packed { bytes, sorted: true }))
                }).await?
            }
            _ => Arc::default(),
        };
        Ok(Refs { repository: self.clone(), packed, loose: !reftable })
    }

    /// The commit or tag a full ref name points to.
    pub async fn find_ref(&self, name: &str) -> Result<Option<Oid>> {
        let (refs, name) = (self.refs().await?, name.to_owned());
        blocking(move || refs.find(&name)).await
    }

    /// Where to watch for updates to a tracking ref. With packed refs its
    /// loose parent may not exist yet, so watch the nearest existing folder.
    pub async fn ref_folder(&self, name: &str) -> Result<Option<PathBuf>> {
        if !crate::names::is_ref(name) {
            return Ok(None);
        }
        let (common, name) = (self.repo.common.clone(), name.to_owned());
        blocking(move || {
            if uses_reftable(&common)? {
                return Ok(Some(common.join("reftable")));
            }
            let mut folders = Path::new(&name).ancestors().skip(1).map(|above| common.join(above));
            Ok(folders.find(|folder| folder.is_dir()))
        })
        .await
    }

    /// The commit any revision means, or `missing-ref`. Starts a process; use
    /// [`Repository::find_ref`] for branches.
    pub async fn resolve(&self, revision: &str) -> Result<Oid> {
        let lead = format!("Could not find “{revision}”.");
        if revision.starts_with('-') || revision.contains('\0') || revision.is_empty() {
            return Err(Error::not_found(lead).code("missing-ref"));
        }
        let wanted = format!("{revision}^{{commit}}");
        let (ended, stdout) = self
            .read(["rev-parse", "--verify", "--quiet", "--end-of-options", &wanted])
            .output(1024)
            .await?;
        if ended.stopped.is_some() {
            ended.check(&lead)?;
        }
        Oid::from_hex(line(&stdout)).ok_or_else(|| Error::not_found(lead).code("missing-ref"))
    }
}

pub(crate) fn uses_reftable(git_dir: &Path) -> Result<bool> {
    Ok(read_small(&git_dir.join("HEAD"))?.is_some_and(|head| line(&head) == REFTABLE_HEAD))
}

impl Refs {
    /// Reads at most a few small files. Blocking.
    pub fn find(&self, name: &str) -> Result<Option<Oid>> {
        let mut name = name.to_owned();
        for _ in 0..5 {
            if !crate::names::is_ref(&name) {
                return Ok(None);
            }
            // The file first: packing writes `packed-refs` before it removes it.
            let file = if self.loose {
                read_small(&self.repository.repo.common.join(&name))?
            } else {
                None
            };
            let Some(text) = file else {
                return match self.packed.find(&name) {
                    Some(found) => Ok(Some(found)),
                    None if self.loose => self.packed_again(&name),
                    None => Ok(None),
                };
            };
            match line(&text).strip_prefix(b"ref: ") {
                Some(target) => name = String::from_utf8_lossy(target).trim().to_owned(),
                None => return Ok(Oid::from_hex(text.trim_ascii())),
            }
        }
        Ok(None)
    }

    /// The ref may have been packed after `self.packed` was read.
    fn packed_again(&self, name: &str) -> Result<Option<Oid>> {
        let repo = &self.repository.repo;
        let file = repo.common.join("packed-refs");
        let Some(stamp) = Stamp::read(&file) else { return Ok(None) };
        if repo.packed.get(stamp).is_some_and(|packed| Arc::ptr_eq(&packed, &self.packed)) {
            return Ok(None);
        }
        let packed = read_small(&file)?.map(|bytes| repo.packed.put(stamp, Packed::new(bytes)));
        Ok(packed.and_then(|packed| packed.find(name)))
    }

    /// What a symbolic ref such as `refs/remotes/origin/HEAD` names. Blocking.
    pub fn symbolic(&self, name: &str) -> Result<Option<String>> {
        if !self.loose {
            let target = self.packed.lookup(name).and_then(|entry| entry.target);
            return Ok(target.map(|target| String::from_utf8_lossy(target).into_owned()));
        }
        let text = read_small(&self.repository.repo.common.join(name))?;
        Ok(text.and_then(|text| {
            let target = line(&text).strip_prefix(b"ref: ")?;
            Some(String::from_utf8_lossy(target).trim().to_owned())
        }))
    }
    pub fn are_files(&self) -> bool {
        self.loose
    }

    /// Names of the refs that are files below `prefix`, which ends in `/`.
    /// Their values are not read. Blocking.
    pub fn loose_names(&self, prefix: &str) -> Vec<String> {
        let mut names = Vec::new();
        if self.loose {
            let folder = self.repository.repo.common.join(from_git(prefix.as_bytes()));
            collect_names(&folder, prefix, &mut names, 0);
        }
        names
    }
}

fn collect_names(folder: &Path, prefix: &str, names: &mut Vec<String>, depth: usize) {
    // A folder that disappears while listing had its last ref deleted.
    let Ok(entries) = std::fs::read_dir(folder) else { return };
    for entry in entries.flatten() {
        // A name that is not UTF-8 cannot be a ref on the wire either way.
        let Ok(name) = entry.file_name().into_string() else { continue };
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() && depth < 64 {
            collect_names(&entry.path(), &format!("{prefix}{name}/"), names, depth + 1);
        } else if kind.is_file() && !name.ends_with(".lock") {
            names.push(format!("{prefix}{name}"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: u32) -> String {
        format!("{n:040x}")
    }

    #[test]
    fn finds_refs_in_a_sorted_file_without_scanning_it() {
        let mut text = String::from("# pack-refs with: peeled fully-peeled sorted \n");
        for n in 0..500 {
            text += &format!("{} refs/heads/b{n:03}\n", id(n));
        }
        text += &format!("{} refs/remotes/origin/main\n", id(900));
        for n in 0..50 {
            text += &format!("{} refs/tags/v{n:02}\n^{}\n", id(1000 + n), id(2000 + n));
        }
        let packed = Packed::new(text.into_bytes());
        assert!(packed.sorted);
        for n in [0, 1, 250, 499] {
            assert_eq!(packed.find(&format!("refs/heads/b{n:03}")).unwrap().to_string(), id(n));
        }
        assert_eq!(packed.find("refs/tags/v49").unwrap().to_string(), id(1049));
        for absent in ["refs/heads/a", "refs/heads/b", "refs/heads/b500", "refs/z", "a"] {
            assert_eq!(packed.find(absent), None, "{absent}");
        }
        assert_eq!(packed.starting_with("refs/heads/").count(), 500);
        assert_eq!(packed.starting_with("refs/heads/b01").count(), 10);
        assert_eq!(packed.starting_with("refs/remotes/").count(), 1);
        assert_eq!(packed.starting_with("refs/tags/").count(), 50);
    }

    #[test]
    fn reads_an_unsorted_file_completely() {
        let text = format!("{} refs/heads/z\n{} refs/heads/a\n", id(1), id(2));
        let packed = Packed::new(text.into_bytes());
        assert!(!packed.sorted);
        assert_eq!(packed.find("refs/heads/a").unwrap().to_string(), id(2));
        assert_eq!(packed.starting_with("refs/heads/").count(), 2);
    }
}
