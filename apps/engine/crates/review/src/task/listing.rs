//! The files of a comparison, frozen.
//!
//! The exact list needs the checkout as a tree, which takes seconds the first
//! time thousands of files have changed. Until then there is a *quick* list
//! from one status scan. It names the same files, but shows a renamed file
//! under both names. Its contents still come from the tree, so whatever is
//! shown under one revision belongs together.

use super::{Checkout, Comparison};
use crate::{
    changes::revision,
    file::{AT_ONCE, Files, Measure},
    tree::{Difference, differences, of_commit},
};
use base::{Error, Result};
use futures_util::{
    StreamExt, TryStreamExt,
    future::{BoxFuture, Shared},
    stream,
};
use git::{
    Change, ChangeKind, Entry, FileChange, Head, Oid, PendingSnapshot, RepoPath, Status, TextDiff,
    Worktree,
};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::Serialize;
use std::{collections::BTreeMap, path::Path, sync::Arc, time::Duration};

/// Somebody waits for the exact list, or will ask for a file in it.
pub type Settling = Shared<BoxFuture<'static, Result<Arc<Listing>, Arc<Error>>>>;

pub struct Listing {
    pub worktree: Worktree,
    pub comparison: Comparison,
    pub revision: String,
    pub head: Head,
    /// What a branch is compared with, for display.
    pub base: Option<String>,
    pub rows: Vec<Row>,
    index: FxHashMap<Arc<str>, usize>,
    /// The checkout this was made from. `None` for the last commit.
    pub status: Option<Arc<Status>>,
    /// Set for a quick list.
    pub settling: Option<Settling>,
    /// How many files there are when that is too many to list.
    pub too_many: Option<usize>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Letter {
    #[serde(rename = "A")]
    Added,
    #[serde(rename = "M")]
    Modified,
    #[serde(rename = "D")]
    Deleted,
    #[serde(rename = "R")]
    Renamed,
    #[serde(rename = "U")]
    Conflicted,
}

pub struct Row {
    /// As sent. One of a kind, whatever bytes the real name has.
    pub path: Arc<str>,
    pub from: Option<String>,
    pub letter: Letter,
    pub what: What,
}

pub enum What {
    Compared(FileChange),
    /// Only in a quick list: the file as it is on disk.
    OnDisk {
        path: RepoPath,
        old: Option<Entry>,
    },
    /// Very large, or open in another program, when the tree was made.
    Unread(RepoPath),
}

impl Listing {
    /// Compare completely.
    pub async fn exact(checkout: Checkout, comparison: Comparison) -> Result<Self> {
        if comparison != Comparison::LastCommit {
            let scan = checkout.worktree.prepare_snapshot().await?;
            return Self::from_scan(checkout, comparison, scan).await;
        }
        let worktree = checkout.worktree;
        let repository = worktree.repository().clone();
        let head = worktree.head().await?;
        let (old, new) = match head.commit {
            None => (repository.empty_tree(), repository.empty_tree()),
            Some(id) => {
                let commit = repository.commit(id).await?;
                let parent = commit.and_then(|commit| commit.parents.first().copied());
                (parent.unwrap_or(repository.empty_tree()), id)
            }
        };
        let compared = repository.compare(old, new).await?;
        let parts = [old, new].map(|id| id.to_string());
        let mut listing = Self::new(worktree, comparison, head, &parts, None);
        listing.fill(compared.total, || compared.files.iter().cloned().map(Row::compared));
        Ok(listing)
    }

    pub async fn from_scan(
        checkout: Checkout,
        comparison: Comparison,
        scan: PendingSnapshot,
    ) -> Result<Self> {
        let worktree = checkout.worktree;
        let repository = worktree.repository().clone();
        let status = scan.status();
        if status.total > status.changes.len() {
            let mut listing = Self::new(
                worktree,
                comparison,
                status.head.clone(),
                &[status.total.to_string()],
                None,
            );
            listing.too_many = Some(status.total);
            return Ok(listing);
        }
        let snapshot = scan.finish().await?;
        let head = snapshot.status.head.clone();
        let sides = checkout.base.sides(&worktree, comparison, head.commit).await?;
        let compared = repository.compare(sides.old, snapshot.tree).await?;
        let unread: FxHashSet<&RepoPath> = snapshot.skipped.iter().collect();
        let mut rows: Vec<Row> = compared
            .files
            .iter()
            .filter(|file| !unread.contains(&file.path))
            .cloned()
            .map(Row::compared)
            .collect();
        let skipped = snapshot.status.changes.iter().filter(|c| unread.contains(&c.path));
        rows.extend(skipped.map(Row::unread));
        // Two things the tree does not say.
        let mut parts = vec![sides.old.to_string(), snapshot.tree.to_string()];
        parts.extend(snapshot.skipped.iter().map(ToString::to_string));
        if snapshot.status.conflicts > 0 {
            let conflicts = snapshot.status.changes.iter().filter(|change| change.conflict);
            let conflicts: FxHashSet<&RepoPath> = conflicts.map(|change| &change.path).collect();
            parts.push(format!("{} conflicts", conflicts.len()));
            for row in &mut rows {
                if matches!(&row.what, What::Compared(file) if conflicts.contains(&file.path)) {
                    row.letter = Letter::Conflicted;
                }
            }
        }
        let mut listing = Self::new(worktree, comparison, head, &parts, sides.base);
        listing.status = Some(snapshot.status);
        listing.fill(compared.total, || rows);
        Ok(listing)
    }

    /// Name the files that differ, from one scan and without opening any.
    pub async fn quick(
        checkout: Checkout,
        comparison: Comparison,
        status: Arc<Status>,
        settling: Settling,
    ) -> Result<Self> {
        let worktree = checkout.worktree;
        let head = status.head.clone();
        let sides = checkout.base.sides(&worktree, comparison, head.commit).await?;
        let committed = match head.commit {
            Some(commit) if commit != sides.old => {
                let repository = worktree.repository();
                let old = of_commit(repository, sides.old).await?;
                differences(repository, old, of_commit(repository, commit).await?).await?
            }
            _ => Vec::new(),
        };
        // There will not be another one like it.
        let parts = [base::hex_token(16)];
        let mut listing = Self::new(worktree, comparison, head, &parts, sides.base);
        let total = status.total.max(committed.len());
        listing.fill(total, || overlay(committed, &status));
        listing.status = Some(status);
        listing.settling = Some(settling);
        Ok(listing)
    }

    /// Without files. `parts` are the versions it is made of.
    fn new(
        worktree: Worktree,
        comparison: Comparison,
        head: Head,
        parts: &[String],
        base: Option<String>,
    ) -> Self {
        let commit = head.commit.map(|id| id.to_string()).unwrap_or_default();
        let place = worktree.root().to_string_lossy().into_owned();
        let named = [&place, head.branch.as_deref().unwrap_or_default(), &commit];
        let named = named.into_iter().chain(base.as_deref());
        let revision = revision(
            comparison.name(),
            named.chain(parts.iter().map(String::as_str)).map(str::as_bytes),
        );
        Self {
            worktree,
            comparison,
            revision,
            head,
            base,
            rows: Vec::new(),
            index: FxHashMap::default(),
            status: None,
            settling: None,
            too_many: None,
        }
    }

    fn fill<R: IntoIterator<Item = Row>>(&mut self, total: usize, rows: impl FnOnce() -> R) {
        if total > git::Comparison::MOST_FILES {
            self.too_many = Some(total);
            return;
        }
        self.rows = rows().into_iter().collect();
        self.rows.sort_by(|a, b| a.name().cmp(b.name()));
        for (at, row) in self.rows.iter_mut().enumerate() {
            while self.index.contains_key(&row.path) {
                row.path = format!("{} (another)", row.path).into();
            }
            self.index.insert(row.path.clone(), at);
        }
    }

    pub fn row(&self, path: &str) -> Option<&Row> {
        self.index.get(path).map(|at| &self.rows[*at])
    }

    /// Rough heap size, for cache weights.
    pub fn weight(&self) -> usize {
        let names = self.rows.iter().map(|row| 3 * row.path.len());
        let changes = self.status.as_ref().map_or(0, |status| status.changes.len());
        let rows = self.rows.len() * (size_of::<Row>() + 48);
        1024 + names.sum::<usize>() + rows + changes * (size_of::<Change>() + 40)
    }

    /// Measure these rows, a few at a time. `None` for what is not known when
    /// `limit` has passed.
    pub async fn measure(
        &self,
        files: &Files,
        rows: impl IntoIterator<Item = usize>,
        limit: Duration,
    ) -> Result<Vec<Option<Measure>>> {
        let repository = self.worktree.repository();
        let end = tokio::time::Instant::now() + limit;
        let measure = |at: usize| async move {
            let found = async {
                match &self.rows[at].what {
                    What::Compared(change) => files.measure(repository, change).await,
                    What::Unread(_) => Ok(Measure::Large),
                    What::OnDisk { path, old } => self.measure_on_disk(path, *old).await,
                }
            };
            tokio::time::timeout_at(end, found).await.ok().transpose()
        };
        stream::iter(rows).map(measure).buffered(AT_ONCE).try_collect().await
    }

    /// Without the filters Git may apply, except for line endings.
    async fn measure_on_disk(&self, path: &RepoPath, old: Option<Entry>) -> Result<Measure> {
        if old.is_some_and(|old| old.is_submodule()) {
            return Ok(Measure::Pointer);
        }
        let ids: Vec<Oid> = old.iter().map(|old| old.id).collect();
        let stored = self.worktree.repository().objects(&ids, crate::file::LARGE).await?.pop();
        let file = path.within(self.worktree.root());
        let measure = move || {
            let old = match stored.flatten() {
                None => bytes::Bytes::new(),
                Some(object) => match object.bytes {
                    Some(bytes) => bytes,
                    None => return Measure::Large,
                },
            };
            match file.as_deref().map(contents) {
                None | Some(Contents::Other) => Measure::Pointer,
                Some(Contents::Large) => Measure::Large,
                Some(Contents::Bytes(new)) => count(old, new),
            }
        };
        tokio::task::spawn_blocking(measure)
            .await
            .map_err(|error| Error::internal("The file could not be compared.").source_error(error))
    }
}

impl Row {
    pub fn compared(change: FileChange) -> Self {
        let letter = match change.kind {
            ChangeKind::Added | ChangeKind::Copied => Letter::Added,
            ChangeKind::Deleted => Letter::Deleted,
            ChangeKind::Renamed => Letter::Renamed,
            ChangeKind::Modified | ChangeKind::TypeChanged => Letter::Modified,
        };
        let from = change.from.as_ref().filter(|_| letter == Letter::Renamed);
        let (path, from) = (sent(&change.path), from.map(sent));
        Self { path: path.into(), from, letter, what: What::Compared(change) }
    }

    fn unread(change: &Change) -> Self {
        let letter = if change.is_new() { Letter::Added } else { Letter::Modified };
        let what = What::Unread(change.path.clone());
        Self { path: sent(&change.path).into(), from: None, letter, what }
    }

    fn name(&self) -> &RepoPath {
        match &self.what {
            What::Compared(change) => &change.path,
            What::OnDisk { path, .. } | What::Unread(path) => path,
        }
    }
}

/// Put what is not committed on top of what is.
fn overlay(committed: Vec<Difference>, status: &Status) -> Vec<Row> {
    enum New {
        Gone,
        Stored(Entry),
        OnDisk,
    }
    let mut files: BTreeMap<RepoPath, (Option<Entry>, New)> = BTreeMap::new();
    for Difference { path, old, new } in committed {
        files.insert(path, (old, new.map_or(New::Gone, New::Stored)));
    }
    for change in &status.changes {
        // Another repository in a folder of its own.
        if change.path.bytes().ends_with(b"/") {
            continue;
        }
        let renamed = [change.staged, change.unstaged].contains(&Some(ChangeKind::Renamed));
        let mut head = change.committed;
        if let Some(from) = change.from.as_ref().filter(|_| renamed) {
            let known = files.remove(from).map_or(head.take(), |(old, _)| old);
            files.insert(from.clone(), (known, New::Gone));
        }
        let gone = change.unstaged == Some(ChangeKind::Deleted)
            || (change.staged == Some(ChangeKind::Deleted) && change.unstaged.is_none());
        let head = head.filter(|_| change.from.is_none());
        let old = files.remove(&change.path).map_or(head, |(old, _)| old);
        files.insert(change.path.clone(), (old, if gone { New::Gone } else { New::OnDisk }));
    }
    let rows = files.into_iter().filter_map(|(path, (old, new))| {
        let kind = match (old, &new) {
            (None, New::Gone) => return None,
            (None, _) => ChangeKind::Added,
            (Some(_), New::Gone) => ChangeKind::Deleted,
            _ => ChangeKind::Modified,
        };
        let change =
            |new| FileChange { path: path.clone(), from: None, kind, old, new, lines: None };
        Some(match new {
            New::Gone => Row::compared(change(None)),
            New::Stored(new) => Row::compared(change(Some(new))),
            New::OnDisk => Row {
                what: What::OnDisk { path: path.clone(), old },
                ..Row::compared(change(None))
            },
        })
    });
    rows.collect()
}

enum Contents {
    Bytes(Vec<u8>),
    Large,
    Other,
}

/// Blocking.
fn contents(file: &Path) -> Contents {
    let Ok(found) = std::fs::symlink_metadata(file) else { return Contents::Other };
    if found.is_symlink() {
        let target = std::fs::read_link(file).unwrap_or_default();
        return Contents::Bytes(target.to_string_lossy().replace('\\', "/").into_bytes());
    }
    if found.is_file() && found.len() > crate::file::LARGE {
        return Contents::Large;
    }
    std::fs::read(file).map_or(Contents::Other, Contents::Bytes)
}

fn count(old: bytes::Bytes, new: Vec<u8>) -> Measure {
    // Git keeps only a note of these, and the file has the real contents.
    if [&old[..], &new[..]].iter().any(|side| side.starts_with(b"version https://git-lfs.")) {
        return Measure::Pointer;
    }
    let binary = |bytes: &[u8]| bytes[..bytes.len().min(8000)].contains(&0);
    if binary(&old) || binary(&new) {
        return Measure::Binary;
    }
    let has_crlf = |bytes: &[u8]| bytes.windows(2).any(|pair| pair == b"\r\n");
    // Where only the file has them, Git would take them out.
    let new = if has_crlf(&new) && !has_crlf(&old) {
        let mut bytes = new.iter().copied().peekable();
        let mut plain = Vec::with_capacity(new.len());
        while let Some(byte) = bytes.next() {
            if byte != b'\r' || bytes.peek() != Some(&b'\n') {
                plain.push(byte);
            }
        }
        plain
    } else {
        new
    };
    Measure::Lines(TextDiff::new(old, new.into()).lines())
}

/// Clients refuse a whole page for one name they consider unsafe, and such
/// names can exist where the system allows them. They are only an address, so
/// it does no harm to send another one.
fn sent(path: &RepoPath) -> String {
    let text = path.text();
    let drive = text.as_bytes().get(1) == Some(&b':') && text.as_bytes()[0].is_ascii_alphabetic();
    if text.len() <= 4096 && !drive && !text.contains('\\') {
        return text.into_owned();
    }
    let plain = |c: char| if matches!(c, '\\' | ':') { '\u{fffd}' } else { c };
    base::clip(&text.chars().map(plain).collect::<String>(), 4000).text.to_owned()
}
