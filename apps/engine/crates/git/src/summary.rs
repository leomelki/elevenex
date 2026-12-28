//! Line counts for a status, without asking Git to scan a second time.

use crate::{
    Change, Entry, Fingerprint, Lines, Oid, RepoPath, Status, Worktree,
    diff::{count, is_binary, lfs_size},
    refs::Stamp,
    repository::blocking,
};
use base::{Result, digest_hex};
use rustc_hash::FxHashMap;
use serde::Serialize;
use std::{path::Path, sync::Arc};

/// What the task bar shows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct LineTotals {
    pub added: usize,
    pub removed: usize,
    /// Files without a line count: binary, very large or unreadable ones, and
    /// those beyond the first few thousand.
    pub uncounted: usize,
}

/// Counts from the last time, by path. Only what changed since is read again.
pub(crate) type Memory = FxHashMap<RepoPath, Known>;

pub(crate) struct Known {
    old: Option<Oid>,
    file: Option<Stamp>,
    lines: Option<Lines>,
}

const MOST_FILES: usize = 3000;
const LARGEST_FILE: u64 = 2 * 1024 * 1024;
/// Files read before their contents are compared and let go.
const BATCH: usize = 64;

impl Worktree {
    /// Lines added and removed since the last commit, staged or not, including
    /// new files.
    ///
    /// Files are compared as they are on disk. A change of line endings alone
    /// counts as nothing, and custom clean filters are not applied, so this
    /// can differ slightly from a [`crate::Comparison`], which is exact.
    pub async fn line_totals(&self, status: &Status) -> Result<LineTotals> {
        let (totals, counted) = self.count_changes(status).await?;
        *self.own.lines.lock() = counted;
        Ok(totals)
    }

    async fn count_changes(&self, status: &Status) -> Result<(LineTotals, Memory)> {
        let mut before = std::mem::take(&mut *self.own.lines.lock());
        let (mut after, mut totals) = (Memory::default(), LineTotals::default());
        let files: Vec<&Change> =
            status.changes.iter().filter(|change| !change.is_nested_repository()).collect();
        totals.uncounted =
            (status.total - status.changes.len()) + files.len().saturating_sub(MOST_FILES);
        for batch in files[..files.len().min(MOST_FILES)].chunks(BATCH) {
            let wanted: Vec<(RepoPath, Option<Entry>)> =
                batch.iter().map(|change| (change.path.clone(), change.committed)).collect();
            let root = self.root.clone();
            let known: Vec<_> = wanted.iter().map(|(path, _)| before.remove(path)).collect();
            // First only times and sizes, to find what has to be read at all.
            let (stamped, known) = blocking(move || {
                let stamp = |(path, old): (RepoPath, Option<Entry>)| {
                    let file = path.within(&root).and_then(|file| Stamp::read(&file));
                    (path, old, file)
                };
                Ok((wanted.into_iter().map(stamp).collect::<Vec<_>>(), known))
            })
            .await?;
            let mut stale = Vec::new();
            for ((path, old, file), known) in stamped.into_iter().zip(known) {
                let id = old.map(|entry| entry.id);
                let same = |known: &Known| {
                    known.old == id && known.file == file && !file.is_some_and(|f| f.is_fresh())
                };
                match known.filter(same) {
                    Some(known) => drop(after.insert(path, known)),
                    None => stale.push((path, old, file)),
                }
            }
            after.extend(self.count_files(stale).await?);
        }
        for known in after.values() {
            match known.lines {
                Some(lines) => {
                    totals.added += lines.added;
                    totals.removed += lines.removed;
                }
                None => totals.uncounted += 1,
            }
        }
        Ok((totals, after))
    }

    async fn count_files(
        &self,
        files: Vec<(RepoPath, Option<Entry>, Option<Stamp>)>,
    ) -> Result<Vec<(RepoPath, Known)>> {
        let stored = |entry: &Option<Entry>| entry.filter(|entry| !entry.is_submodule());
        let ids: Vec<Oid> =
            files.iter().filter_map(|(_, old, _)| stored(old)).map(|entry| entry.id).collect();
        let mut contents = self.repository().objects(&ids, LARGEST_FILE).await?.into_iter();
        let old: Vec<_> = files
            .iter()
            .map(|(_, old, _)| stored(old).map(|_| contents.next().flatten()))
            .collect();
        let root = self.root.clone();
        blocking(move || {
            let counted = files.into_iter().zip(old).map(|((path, entry, file), old)| {
                let old = match old {
                    // Not in the last commit.
                    None => Some(bytes::Bytes::new()),
                    Some(object) => object.and_then(|object| object.bytes),
                };
                let new = match &file {
                    None => Some(Vec::new()),
                    Some(_) if entry.is_some_and(|entry| entry.is_submodule()) => None,
                    Some(stamp) => path.within(&root).and_then(|path| contents_of(&path, stamp)),
                };
                let lines = old.zip(new).and_then(|(old, new)| {
                    let opaque = is_binary(&old) || is_binary(&new) || lfs_size(&old).is_some();
                    (!opaque).then(|| count(&old, &new, true))
                });
                (path, Known { old: entry.map(|entry| entry.id), file, lines })
            });
            Ok(counted.collect())
        })
        .await
    }

    /// [`Worktree::status`] and [`Worktree::line_totals`] in one call.
    pub async fn summary(&self) -> Result<(Arc<Status>, LineTotals)> {
        let (status, totals, counted) = self.measured_summary().await?;
        *self.own.lines.lock() = counted;
        Ok((status, totals))
    }

    /// Include a revision for the task bar. Reuse the file metadata sampled
    /// for the counts, avoiding a second walk over thousands of changed paths.
    pub async fn summary_with_revision(
        &self,
        print: &Fingerprint,
    ) -> Result<(Arc<Status>, LineTotals, String)> {
        let (status, totals, counted) = self.measured_summary().await?;
        let print = print.to_string();
        let (status, counted, revision) = blocking(move || {
            let mut parts = vec![print.into_bytes(), status.total.to_le_bytes().to_vec()];
            for change in &status.changes {
                parts.push(change.path.bytes().to_vec());
                parts.push(format!("{:?}{:?}", change.staged, change.unstaged).into_bytes());
                if let Some(stamp) = counted.get(&change.path).and_then(|seen| seen.file) {
                    parts.push(format!("{} {:?}", stamp.size, stamp.modified).into_bytes());
                }
            }
            let revision = digest_hex(parts.iter().map(Vec::as_slice));
            Ok((status, counted, revision))
        })
        .await?;
        *self.own.lines.lock() = counted;
        Ok((status, totals, revision))
    }

    async fn measured_summary(&self) -> Result<(Arc<Status>, LineTotals, Memory)> {
        let mut status = self.local_status().await?;
        // Counting local edits and walking upstream history are independent.
        // Join before updating the shared status to avoid copying its file list.
        let (totals, counted) = if let Some(mut upstream) = status.upstream.clone() {
            let (_, totals) = tokio::try_join!(
                self.refresh_upstream(&mut upstream, status.head.commit),
                self.count_changes(&status)
            )?;
            Arc::make_mut(&mut status).upstream = Some(upstream);
            totals
        } else {
            self.count_changes(&status).await?
        };
        Ok((status, totals, counted))
    }
}

/// A file's contents, or where a symbolic link points. `None` when it is too
/// large, unreadable or not a file.
fn contents_of(path: &Path, stamp: &Stamp) -> Option<Vec<u8>> {
    let found = std::fs::symlink_metadata(path).ok()?;
    if found.is_symlink() {
        let target = std::fs::read_link(path).ok()?;
        let target = target.to_string_lossy();
        let target = if cfg!(windows) { target.replace('\\', "/") } else { target.into_owned() };
        return Some(target.into_bytes());
    }
    (found.is_file() && stamp.size <= LARGEST_FILE).then(|| std::fs::read(path).ok()).flatten()
}
