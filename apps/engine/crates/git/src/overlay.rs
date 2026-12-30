//! The tree of a checkout, from the last commit's tree and what is different.
//!
//! `git write-tree` needs an index with every file. For 550 000 files that is 90 MB to copy, read
//! and write for each edit. The trees above a few changed files are a few kilobytes.
//!
//! Git still reads the files, through an index with nothing else in it, so line endings, filters
//! and modes are what a commit would have.

use crate::{Entry, Oid, RepoPath, Repository, Status, Worktree, path::from_git};
use base::{Error, Result, hex_token};
use std::collections::{BTreeMap, BTreeSet};

/// What a file is now, `None` when it is gone.
pub(crate) type Edits = BTreeMap<RepoPath, Option<Entry>>;

/// Files that are different from the last commit. With more, one large index costs less.
const MOST_FILES: usize = 2000;
/// A folder with a million files.
const LARGEST_TREE: u64 = 64 * 1024 * 1024;

type Tree = BTreeMap<Vec<u8>, Entry>;

const FOLDER: u32 = 0o040_000;

impl Worktree {
    /// Whether trees of this checkout are better made from the last commit's. Conflicts have
    /// several versions of a file.
    pub(crate) async fn prefers_overlay(&self, status: &Status) -> Result<bool> {
        let fits = status.conflicts == 0
            && status.total <= MOST_FILES
            && status.total == status.changes.len()
            && status.head.commit.is_some();
        Ok(fits && self.has_many_files().await?)
    }

    /// Rules for these files that are not on the disk: Git takes them from the index then. Records
    /// as in `ls-files --stage`.
    async fn sparse_rules(&self, files: &[(&RepoPath, Option<Entry>)]) -> Result<Vec<u8>> {
        let sparse = self.git_dir.join("info/sparse-checkout");
        if !tokio::fs::try_exists(sparse).await? {
            return Ok(Vec::new());
        }
        let mut rules = BTreeSet::new();
        for (path, _) in files {
            let mut folder = parent_of(path.bytes());
            while let Some(above) = folder {
                let slash: &[u8] = if above.is_empty() { b"" } else { b"/" };
                let new = rules.insert([above, slash, b".gitattributes"].concat());
                folder = parent_of(above).filter(|_| new);
            }
        }
        let rules: Vec<_> = rules.into_iter().collect();
        let mut found = Vec::new();
        for rules in rules.chunks(256) {
            let call = self.read(["ls-files", "-z", "--stage", "--"]);
            let call = call.args(rules.iter().map(|path| from_git(path)));
            let call = call.global("--literal-pathspecs").config("core.fsmonitor=false");
            found.extend(call.bytes("The rules for files could not be read.").await?);
        }
        Ok(found)
    }

    /// How Git would store these files as they are on disk, given what the index has of them.
    pub(crate) async fn entries_on_disk(
        &self,
        files: &[(&RepoPath, Option<Entry>)],
    ) -> Result<Edits> {
        let mut edits: Edits = files.iter().map(|(path, _)| ((*path).clone(), None)).collect();
        if files.is_empty() {
            return Ok(edits);
        }
        let index = self.private_folder().await?.join(format!("few-{}", hex_token(4)));
        let read = async {
            // Whether line endings are converted can depend on those of the last version.
            let mut known = self.sparse_rules(files).await?;
            for (path, entry) in files {
                if let Some(entry) = entry {
                    known.extend_from_slice(format!("{:o} {}\t", entry.mode, entry.id).as_bytes());
                    known.extend_from_slice(path.bytes());
                    known.push(0);
                }
            }
            let lead = "The state of the worktree could not be saved.";
            if !known.is_empty() {
                let call = self.read(["update-index", "-z", "--add", "--replace", "--index-info"]);
                self.privately(call, &index).await?.input(known).bytes(lead).await?;
            }
            let mut paths: Vec<&RepoPath> = files.iter().map(|(path, _)| *path).collect();
            // Where a file became a folder, Git has to see the file's name first.
            paths.sort_unstable();
            self.add_to(&index, &paths).await?;
            let odd = || Error::internal("Git described a file in an unexpected way.");
            let call = self.privately(self.read(["ls-files", "-z", "--stage"]), &index).await?;
            call.records(lead, |record| {
                // `<mode> <id> <stage>\t<path>`
                let tab = memchr::memchr(b'\t', record).ok_or_else(odd)?;
                let mut fields = record[..tab].split(|byte| *byte == b' ');
                let (mode, id) = fields.next().zip(fields.next()).ok_or_else(odd)?;
                let path = RepoPath::new(&record[tab + 1..]);
                // The others are rules.
                if let Some(edit) = edits.get_mut(&path) {
                    *edit = Entry::parse(mode, id);
                }
                Ok(())
            })
            .await
        };
        let done = read.await;
        let _ = tokio::fs::remove_file(&index).await;
        done.map(|()| edits)
    }

    /// What is staged, as a tree. Fails while there are conflicts.
    pub(crate) async fn staged_overlay(&self, commit: Oid) -> Result<Oid> {
        let lead = "What is staged could not be read.";
        let args = ["diff-index", "--cached", "--raw", "-z", "--no-abbrev", "--no-renames"];
        let call = self.read(args).arg(commit.to_string()).config("core.fsmonitor=false");
        let (mut edits, mut next) = (Edits::new(), None);
        call.records(lead, |record| {
            if let Some(entry) = next.take() {
                edits.insert(RepoPath::new(record), entry);
                return Ok(());
            }
            // `:<mode> <mode> <id> <id> <letter>`
            let fields: Vec<&[u8]> = record.split(|byte| *byte == b' ').collect();
            let [_, mode, _, id, letter] = fields[..] else {
                return Err(Error::internal("Git described a change in an unexpected way."));
            };
            if letter == b"U" {
                return Err(Error::conflict("Resolve the conflicts first.").code("conflicts"));
            }
            next = Some(Entry::parse(mode, id));
            Ok(())
        })
        .await?;
        self.edited_tree(commit, &edits).await
    }

    /// The tree of `commit` with these files instead.
    pub(crate) async fn edited_tree(&self, commit: Oid, edits: &Edits) -> Result<Oid> {
        let repository = self.repository();
        let base = repository.commit(commit).await?.ok_or_else(missing_objects)?.tree;
        if edits.is_empty() {
            return Ok(base);
        }
        let mut trees = repository.trees_above(base, edits).await?;
        // From the innermost folders outwards, because a tree has the ids of those in it.
        let mut made: BTreeMap<Vec<u8>, Option<Oid>> = BTreeMap::new();
        while let Some(depth) = trees.keys().map(|folder| depth_of(folder)).max() {
            let level: Vec<_> =
                trees.extract_if(.., |folder, _| depth_of(folder) == depth).collect();
            let mut full = Vec::new();
            for (folder, mut tree) in level {
                for (path, entry) in in_folder(edits, &folder) {
                    match entry {
                        Some(entry) => drop(tree.insert(path.to_vec(), *entry)),
                        None => drop(tree.remove(path)),
                    }
                }
                let inner: Vec<_> =
                    made.extract_if(.., |inner, _| parent_of(inner) == Some(&folder)).collect();
                for (inner, id) in inner {
                    let name = name_of(&inner).to_vec();
                    match id {
                        Some(id) => drop(tree.insert(name, Entry { mode: FOLDER, id })),
                        // A file may have taken its place.
                        None if tree.get(&name).is_some_and(|entry| entry.mode == FOLDER) => {
                            tree.remove(&name);
                        }
                        None => {}
                    }
                }
                if tree.is_empty() {
                    made.insert(folder, None);
                } else {
                    full.push((folder, tree));
                }
            }
            let ids = self.write_trees(&full).await?;
            made.extend(full.into_iter().zip(ids).map(|((folder, _), id)| (folder, Some(id))));
        }
        Ok(made.remove(&Vec::new()).flatten().unwrap_or(repository.empty_tree()))
    }

    async fn write_trees(&self, trees: &[(Vec<u8>, Tree)]) -> Result<Vec<Oid>> {
        if trees.is_empty() {
            return Ok(Vec::new());
        }
        let mut input = Vec::new();
        for (_, tree) in trees {
            for (name, entry) in tree {
                let kind = match entry.mode {
                    FOLDER => "tree",
                    Entry::SUBMODULE => "commit",
                    _ => "blob",
                };
                input.extend_from_slice(
                    format!("{:06o} {kind} {}\t", entry.mode, entry.id).as_bytes(),
                );
                input.extend_from_slice(name);
                input.push(0);
            }
            input.push(0);
        }
        let lead = "The state of the worktree could not be saved.";
        let unused = self.private_folder().await?.join("no-index");
        let call = self.privately(self.read(["mktree", "-z", "--missing", "--batch"]), &unused);
        let written = call.await?.input(input).bytes(lead).await?;
        let ids: Vec<Oid> =
            written.split(|byte| *byte == b'\n').filter_map(Oid::from_hex).collect();
        if ids.len() == trees.len() { Ok(ids) } else { Err(Error::internal(lead)) }
    }
}

impl Repository {
    /// The folders that hold any of these files, as they are in the tree `base`.
    async fn trees_above(&self, base: Oid, edits: &Edits) -> Result<BTreeMap<Vec<u8>, Tree>> {
        let mut trees = BTreeMap::new();
        let mut level = vec![(Vec::new(), Some(base))];
        while !level.is_empty() {
            let ids: Vec<Oid> = level.iter().filter_map(|(_, id)| *id).collect();
            let mut found = self.objects(&ids, LARGEST_TREE).await?.into_iter();
            let mut next = Vec::new();
            for (folder, id) in level {
                let tree = match id {
                    // Everything in it is new.
                    None => Tree::new(),
                    Some(_) => {
                        let object = found.next().flatten().and_then(|object| object.bytes);
                        self.parse_tree(&object.ok_or_else(missing_objects)?)?
                    }
                };
                let mut inner: Vec<&[u8]> = below(edits, &folder)
                    .filter_map(|path| {
                        let start = if folder.is_empty() { 0 } else { folder.len() + 1 };
                        let end = memchr::memchr(b'/', &path[start..])?;
                        Some(&path[..start + end])
                    })
                    .collect();
                inner.dedup();
                next.extend(inner.into_iter().map(|inner| {
                    let entry = tree.get(name_of(inner)).filter(|entry| entry.mode == FOLDER);
                    (inner.to_vec(), entry.map(|entry| entry.id))
                }));
                trees.insert(folder, tree);
            }
            level = next;
        }
        Ok(trees)
    }

    /// `<mode> <name>\0<id>`, over and over.
    fn parse_tree(&self, mut bytes: &[u8]) -> Result<Tree> {
        let odd = || Error::internal("A folder is stored in an unexpected way.");
        let length = if self.repo.sha256 { 32 } else { 20 };
        let mut tree = Tree::new();
        while !bytes.is_empty() {
            let space = memchr::memchr(b' ', bytes).ok_or_else(odd)?;
            let end = memchr::memchr(0, bytes).filter(|end| *end > space).ok_or_else(odd)?;
            let mode = std::str::from_utf8(&bytes[..space]).ok();
            let mode = mode.and_then(|mode| u32::from_str_radix(mode, 8).ok()).ok_or_else(odd)?;
            let name = bytes[space + 1..end].to_vec();
            let (id, rest) = bytes[end + 1..].split_at_checked(length).ok_or_else(odd)?;
            tree.insert(name, Entry { mode, id: Oid::from_bytes(id).ok_or_else(odd)? });
            bytes = rest;
        }
        Ok(tree)
    }
}

fn missing_objects() -> Error {
    Error::unavailable("The last commit is not completely stored here.").code("missing-objects")
}

/// 0 for the top folder, whose name is empty.
fn depth_of(folder: &[u8]) -> usize {
    if folder.is_empty() { 0 } else { memchr::memchr_iter(b'/', folder).count() + 1 }
}

fn parent_of(folder: &[u8]) -> Option<&[u8]> {
    (!folder.is_empty()).then(|| memchr::memrchr(b'/', folder).map_or(&[][..], |at| &folder[..at]))
}

fn name_of(path: &[u8]) -> &[u8] {
    memchr::memrchr(b'/', path).map_or(path, |at| &path[at + 1..])
}

/// Files anywhere below a folder, in order.
fn below<'a>(edits: &'a Edits, folder: &[u8]) -> impl Iterator<Item = &'a [u8]> {
    let mut start = folder.to_vec();
    if !start.is_empty() {
        start.push(b'/');
    }
    let from = RepoPath::new(&*start);
    let files = edits.range(from..).map(|(path, _)| path.bytes());
    files.take_while(move |path| path.starts_with(&start))
}

/// Files directly in a folder, by their own name.
fn in_folder<'a>(
    edits: &'a Edits,
    folder: &'a [u8],
) -> impl Iterator<Item = (&'a [u8], &'a Option<Entry>)> {
    let files = below(edits, folder).filter(move |path| parent_of(path) == Some(folder));
    files.filter_map(|path| Some((name_of(path), edits.get(&RepoPath::new(path))?)))
}
