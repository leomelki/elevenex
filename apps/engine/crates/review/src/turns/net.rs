//! The net change of a turn, as patches.

use super::{
    carry::{Carry, Moved},
    record::{Before, Files, Finding},
};
use crate::{
    changes::{ChangedFile, FileStatus},
    file::{self, AT_ONCE, LARGE, View, remarks},
    tree::{differences, entries},
};
use base::{Error, Result};
use futures_util::{StreamExt, TryStreamExt, stream};
use git::{ChangeKind, Comparison, FileChange, Operation, Repository, Snapshot, Worktree};
use rustc_hash::FxHashSet;
use std::path::Path;

const MIXED: &str = "Some files also contain changes from commits this turn brought in.";
const NO_RECORD: &str = "The branch moved during this turn and Git kept no record of how. Changes from other commits may be included.";

/// The net change between two states of a checkout.
pub async fn compare(worktree: &Worktree, before: &Before, after: &Snapshot) -> Result<Finding> {
    let mut finding = Finding { files: Some(Files::default()), ..Finding::default() };
    let Some(tree) = before.tree.filter(|tree| *tree != after.tree) else { return Ok(finding) };
    let repository = worktree.repository();
    let (moved, mut notes) = brought_in(worktree, before, after).await?;
    let mut files = if moved.is_empty() {
        let comparison = repository.compare(tree, after.tree).await?;
        if comparison.total > comparison.files.len() {
            let most = Comparison::MOST_FILES;
            notes.push(format!("{} files changed. The first {most} are listed.", comparison.total));
        }
        comparison.files.clone()
    } else {
        without(repository, (tree, after), moved).await?
    };
    let skipped: FxHashSet<String> =
        after.skipped.iter().map(ToString::to_string).chain(before.skipped.clone()).collect();
    if !skipped.is_empty() {
        files.retain(|file| !skipped.contains(file.path.text().as_ref()));
        notes.push(match skipped.iter().next() {
            Some(only) if skipped.len() == 1 => {
                format!(
                    "“{only}” could not be compared: it is very large or open in another program."
                )
            }
            _ => format!(
                "{} files could not be compared: they are very large or open in another program.",
                skipped.len()
            ),
        });
    }
    finding.files = Some(keep(repository, files).await?);
    finding.notice = Some(notes.join(" ")).filter(|notes| !notes.is_empty());
    Ok(finding)
}

/// Files that Git commands of the turn changed, and what to say about it.
async fn brought_in(
    worktree: &Worktree,
    before: &Before,
    after: &Snapshot,
) -> Result<(Moved, Vec<String>)> {
    let mut notes = Vec::new();
    let status = &after.status;
    let (Some(tree), Some(from), Some(to)) = (before.tree, before.head, status.head.commit) else {
        return Ok((Moved::default(), notes));
    };
    let merging = status.operation == Some(Operation::Merge) && !before.merging;
    let repository = worktree.repository();
    let mut carry = Carry::new(repository, (tree, after.tree), from, before.merging);
    if from != to {
        match worktree.moves_since(from).await? {
            Some(moves) => carry.follow(&moves).await?,
            None => notes.push(NO_RECORD.to_owned()),
        }
    }
    if merging && let Some(theirs) = merge_head(worktree.root()).await {
        carry.merged(to, theirs, None).await?;
    }
    let (moved, mixed) = carry.finish();
    if mixed {
        notes.push(MIXED.to_owned());
    }
    if let Some(operation) = status.operation {
        notes.push(format!("A {} is still in progress.", operation.name()));
    }
    Ok((moved, notes))
}

/// The commit an unfinished merge brings in. Git keeps it only in this file.
async fn merge_head(root: &Path) -> Option<git::Oid> {
    let link = root.join(".git");
    let git_dir = match tokio::fs::read_to_string(&link).await {
        Ok(text) => root.join(text.trim().strip_prefix("gitdir: ")?),
        Err(_) => link,
    };
    let text = tokio::fs::read(git_dir.join("MERGE_HEAD")).await.ok()?;
    git::Oid::from_hex(text.split(|byte| *byte == b'\n').next()?)
}

/// The changes since `before`, had it already contained what was moved.
async fn without(
    repository: &Repository,
    (before, after): (git::Oid, &Snapshot),
    mut moved: Moved,
) -> Result<Vec<FileChange>> {
    let mut files = Vec::new();
    let mut add = |path, old: Option<git::Entry>, new: Option<git::Entry>| {
        let kind = match (old, new) {
            (None, _) => ChangeKind::Added,
            (_, None) => ChangeKind::Deleted,
            _ => ChangeKind::Modified,
        };
        if old != new && files.len() < Comparison::MOST_FILES {
            files.push(FileChange { path, from: None, kind, old, new, lines: None });
        }
    };
    for change in differences(repository, before, after.tree).await? {
        let old = moved.remove(&change.path).unwrap_or(change.old);
        add(change.path, old, change.new);
    }
    // Moved, and yet as before the turn: it was put back.
    let (paths, old): (Vec<_>, Vec<_>) = moved.into_iter().unzip();
    let now = entries(repository, after.tree, &paths).await?;
    for ((path, old), now) in paths.into_iter().zip(old).zip(now) {
        add(path, old, now);
    }
    files.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

/// Turn files into patches.
async fn keep(repository: &Repository, files: Vec<FileChange>) -> Result<Files> {
    let mut kept = Files::default();
    let views = stream::iter(files).map(|change| async move {
        let view = file::read(repository, &change, LARGE).await?;
        let patch = match &view {
            View::Text(shown) => {
                let (shown, lines) = (shown.clone(), shown.diff().lines());
                let patch = move || (shown.patch(usize::MAX), shown.notes.join(" "));
                let (patch, notes) = tokio::task::spawn_blocking(patch).await.map_err(|error| {
                    Error::internal("The file could not be compared.").source_error(error)
                })?;
                (patch, lines, notes)
            }
            View::Told(why) => (String::new(), change.lines.unwrap_or_default(), why.clone()),
        };
        Ok::<_, Error>((change, patch))
    });
    let mut views = views.buffered(AT_ONCE);
    while let Some((change, (patch, lines, told))) = views.try_next().await? {
        let path = change.path.to_string();
        let mut notes: Vec<String> = remarks(&change).into_iter().map(Into::into).collect();
        notes.extend(Some(told).filter(|told| !told.is_empty()));
        let from = change.from.as_ref().filter(|_| change.kind == ChangeKind::Renamed);
        if let Some(from) = from {
            let gone = ChangedFile {
                path: from.to_string(),
                status: FileStatus::Deleted,
                add: 0,
                del: 0,
                old_path: None,
            };
            kept.add(gone, "", Some(format!("Renamed to {path}.")))?;
        }
        let status = match change.kind {
            ChangeKind::Added | ChangeKind::Renamed | ChangeKind::Copied => FileStatus::Added,
            ChangeKind::Deleted => FileStatus::Deleted,
            ChangeKind::Modified | ChangeKind::TypeChanged => FileStatus::Modified,
        };
        let file = ChangedFile {
            path,
            status,
            add: lines.added,
            del: lines.removed,
            old_path: from.map(ToString::to_string),
        };
        kept.add(file, &patch, Some(notes.join(" ")).filter(|notes| !notes.is_empty()))?;
    }
    Ok(kept)
}
