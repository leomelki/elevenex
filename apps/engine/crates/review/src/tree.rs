//! Looking into Git's trees directly.
//!
//! [`Repository::compare`] answers what a person reads: it finds renames and
//! counts lines, for which it opens every changed file. Working out where a
//! change came from needs only names and ids, for trees that may be thousands
//! of commits apart. Folders with the same id are equal, so only the others
//! are read.

use base::{Error, Result};
use bytes::Bytes;
use git::{Entry, Oid, RepoPath, Repository};
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::BTreeMap;

/// A path that is not the same in two trees.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Difference {
    pub path: RepoPath,
    pub old: Option<Entry>,
    pub new: Option<Entry>,
}

const FOLDER: u32 = 0o040_000;
const LARGEST_FOLDER: u64 = 64 * 1024 * 1024;
const MOST: usize = 100_000;

type Folder = BTreeMap<Bytes, Entry>;

/// Files, links and submodules that differ, by path. Without renames.
pub async fn differences(repository: &Repository, old: Oid, new: Oid) -> Result<Vec<Difference>> {
    let mut found = Vec::new();
    if old == new {
        return Ok(found);
    }
    let root = |id| Some(Entry { mode: FOLDER, id });
    let mut open = vec![(Vec::new(), root(old), root(new))];
    while !open.is_empty() {
        let ids = open.iter().flat_map(|(_, old, new)| [old, new]).flatten().map(|entry| entry.id);
        let folders = read(repository, ids.collect()).await?;
        let empty = Folder::new();
        let inside = |side: &Option<Entry>| match side {
            Some(entry) => folders.get(&entry.id).ok_or_else(missing),
            None => Ok(&empty),
        };
        let mut deeper = Vec::new();
        for (path, old, new) in &open {
            let (old, new) = (inside(old)?, inside(new)?);
            let added = new.iter().filter(|(name, _)| !old.contains_key(*name));
            let pairs =
                old.iter().map(|(name, entry)| (name, Some(*entry), new.get(name).copied()));
            for (name, old, new) in
                pairs.chain(added.map(|(name, entry)| (name, None, Some(*entry))))
            {
                if old == new {
                    continue;
                }
                let path = join(path, name);
                let folder = |side: Option<Entry>| side.filter(|entry| entry.mode == FOLDER);
                let file = |side: Option<Entry>| side.filter(|entry| entry.mode != FOLDER);
                if file(old).or(file(new)).is_some() {
                    let path = RepoPath::new(path.as_slice());
                    found.push(Difference { path, old: file(old), new: file(new) });
                }
                if folder(old).or(folder(new)).is_some() {
                    deeper.push((path, folder(old), folder(new)));
                }
            }
        }
        if found.len() > MOST {
            return Err(Error::too_large("The two versions differ in too many files."));
        }
        open = deeper;
    }
    found.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    Ok(found)
}

/// What a tree has at each path. `None` for nothing or a folder.
pub async fn entries(
    repository: &Repository,
    tree: Oid,
    paths: &[RepoPath],
) -> Result<Vec<Option<Entry>>> {
    let mut found = vec![None; paths.len()];
    // Every path walks down one folder per round, all of them together.
    let mut walking: Vec<(usize, Oid, &[u8])> =
        paths.iter().enumerate().map(|(at, path)| (at, tree, path.bytes())).collect();
    while !walking.is_empty() {
        let folders = read(repository, walking.iter().map(|(_, id, _)| *id).collect()).await?;
        let mut further = Vec::new();
        for (at, id, rest) in walking {
            let folder = folders.get(&id).ok_or_else(missing)?;
            let slash = rest.iter().position(|byte| *byte == b'/');
            let entry = folder.get(&rest[..slash.unwrap_or(rest.len())]).copied();
            match (slash, entry) {
                (Some(slash), Some(entry)) if entry.mode == FOLDER => {
                    further.push((at, entry.id, &rest[slash + 1..]));
                }
                (None, Some(entry)) if entry.mode != FOLDER => found[at] = Some(entry),
                _ => {}
            }
        }
        walking = further;
    }
    Ok(found)
}

/// The tree of a commit.
pub async fn of_commit(repository: &Repository, commit: Oid) -> Result<Oid> {
    let found = repository.commit(commit).await?;
    Ok(found
        .ok_or_else(|| Error::not_found("That commit no longer exists.").code("missing-ref"))?
        .tree)
}

async fn read(repository: &Repository, ids: FxHashSet<Oid>) -> Result<FxHashMap<Oid, Folder>> {
    let ids: Vec<Oid> = ids.into_iter().collect();
    let objects = repository.objects(&ids, LARGEST_FOLDER).await?;
    let parsed = ids.into_iter().zip(objects).map(|(id, object)| {
        let bytes = object.and_then(|object| object.bytes).ok_or_else(missing)?;
        let width = id.to_string().len() / 2;
        parse(&bytes, width).map(|folder| (id, folder))
    });
    parsed.collect()
}

/// `<mode> <name>\0<id>`, repeated.
fn parse(bytes: &Bytes, width: usize) -> Result<Folder> {
    let odd = || Error::internal("A folder in the repository has an unexpected format.");
    let (mut folder, mut at) = (Folder::new(), 0);
    while at < bytes.len() {
        let rest = &bytes[at..];
        let end = rest.iter().position(|byte| *byte == 0).ok_or_else(odd)?;
        let space = rest[..end].iter().position(|byte| *byte == b' ').ok_or_else(odd)?;
        let mode = std::str::from_utf8(&rest[..space]).ok();
        let mode = mode.and_then(|mode| u32::from_str_radix(mode, 8).ok()).ok_or_else(odd)?;
        let id = rest.get(end + 1..end + 1 + width).ok_or_else(odd)?;
        let hex: String = id.iter().map(|byte| format!("{byte:02x}")).collect();
        let id = Oid::from_hex(hex.as_bytes()).ok_or_else(odd)?;
        folder.insert(bytes.slice(at + space + 1..at + end), Entry { mode, id });
        at += end + 1 + width;
    }
    Ok(folder)
}

fn join(folder: &[u8], name: &[u8]) -> Vec<u8> {
    let mut path = Vec::with_capacity(folder.len() + name.len() + 1);
    if !folder.is_empty() {
        path.extend_from_slice(folder);
        path.push(b'/');
    }
    path.extend_from_slice(name);
    path
}

fn missing() -> Error {
    Error::unavailable("A version of these files is no longer stored.").code("missing-objects")
}
