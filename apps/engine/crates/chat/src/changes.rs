//! Which files an exchange changed: what comparing the checkout showed, and what
//! the agent says it did.

use crate::{
    ports::{Edit, TurnChange},
    project::{Projector, item_failed},
    transcript::{Links, Transcript},
    wire::{ChangeSummary, FileStatus, LineTotals},
};
use harness::{Body, Item, ItemId, ToolKind};
use rustc_hash::{FxHashMap, FxHashSet};
use std::{ops::Range, sync::Arc};

/// What is on record of finished turns, by the item each turn began with.
pub type TurnChanges = FxHashMap<ItemId, TurnChange>;

/// Calls looked at for a summary. Opening the changes looks at all of them.
const CALLS: usize = 200;

/// What is on record for the turns that began within these items. An exchange
/// can hold several: the agent goes on by itself when work it left running
/// reports back.
pub fn recorded<'a>(
    items: impl IntoIterator<Item = &'a Arc<Item>>,
    changes: &TurnChanges,
) -> Option<TurnChange> {
    if changes.is_empty() {
        return None;
    }
    let runs: Vec<_> = items.into_iter().filter_map(|item| changes.get(&item.id)).collect();
    Some(TurnChange {
        // Without one of the turns the whole is not known.
        unknown: runs.iter().any(|run| run.unknown),
        summary: joined(runs.iter().map(|run| &run.summary))?,
    })
}

/// The edits within a stretch, in their order.
pub fn edits<'a>(
    view: &'a Transcript,
    range: Range<usize>,
    links: &'a Links,
) -> impl Iterator<Item = Edit> + 'a {
    range.clone().zip(view.range(range)).filter_map(|(index, item)| {
        let Body::Call(call) = &item.body else { return None };
        if !edits_files(call.kind) {
            return None;
        }
        let result = view.get(links.known(index, item)?)?;
        (!item_failed(result, Some(call)))
            .then(|| Edit { call: item.clone(), result: result.clone() })
    })
}
fn edits_files(kind: ToolKind) -> bool {
    // What a command changed cannot be told from the call.
    kind.may_write() && kind != ToolKind::Shell
}

/// What to show for an exchange.
pub fn summary(
    project: Projector<'_>,
    net: Option<TurnChange>,
    edits: impl Iterator<Item = Edit>,
) -> Option<ChangeSummary> {
    let edits: Vec<Edit> = edits.take(CALLS).collect();
    let calls: Vec<_> = edits.iter().filter_map(Edit::parts).collect();
    let reported = match calls.is_empty() {
        true => None,
        false => project.changes.reported(&calls, project.root),
    };
    let Some(TurnChange { unknown, summary: net }) = net else { return reported };
    let Some(mut reported) = reported else { return Some(net) };
    let sources = std::mem::take(&mut reported.sources);
    let mut all = if unknown {
        let notice = both(net.notice, reported.notice.as_deref());
        ChangeSummary { notice, shared: net.shared, ..reported }
    } else {
        // Without the root nothing tells what is outside.
        let known = !project.root.as_os_str().is_empty();
        reported.files.retain(|file| known && is_outside(&file.path));
        reported.total = reported.files.len();
        reported.line_totals = None;
        joined([&net, &reported])?
    };
    all.sources = sources;
    Some(all)
}

/// Whether a path that is relative within the checkout points out of it.
fn is_outside(path: &str) -> bool {
    path.starts_with(['/', '~']) || path.starts_with("..") || path.get(1..2) == Some(":")
}

/// One summary for changes that follow each other.
fn joined<'a>(parts: impl IntoIterator<Item = &'a ChangeSummary>) -> Option<ChangeSummary> {
    let mut parts = parts.into_iter();
    let mut all = parts.next()?.clone();
    let mut omitted = all.total.saturating_sub(all.files.len());
    let mut totals = lines(&all);
    let mut places: FxHashMap<String, usize> = FxHashMap::default();
    let mut undone = FxHashSet::default();
    places.extend(all.files.iter().enumerate().map(|(at, file)| (file.path.clone(), at)));
    for part in parts {
        let more = lines(part);
        totals.added += more.added;
        totals.deleted += more.deleted;
        omitted += part.total.saturating_sub(part.files.len());
        for file in &part.files {
            let Some(&at) = places.get(&file.path) else {
                places.insert(file.path.clone(), all.files.len());
                all.files.push(file.clone());
                continue;
            };
            let known = &mut all.files[at];
            known.added += file.added;
            known.deleted += file.deleted;
            use FileStatus as S;
            known.status = match (known.status, file.status) {
                (S::Added, S::Deleted) => {
                    undone.insert(at);
                    places.remove(&file.path);
                    continue;
                }
                // Still new to the reader after later edits.
                (S::Added, _) => S::Added,
                (S::Deleted, S::Added | S::Modified) => S::Modified,
                (_, status) => status,
            };
        }
        all.shared |= part.shared;
        all.notice = both(all.notice, part.notice.as_deref());
        for source in &part.sources {
            if !all.sources.contains(source) {
                all.sources.push(*source);
            }
        }
    }
    let mut at = 0..;
    all.files.retain(|_| at.next().is_some_and(|at| !undone.contains(&at)));
    all.total = all.files.len() + omitted;
    all.line_totals = (omitted > 0).then_some(totals);
    Some(all)
}

fn both(first: Option<String>, second: Option<&str>) -> Option<String> {
    match (first, second) {
        (Some(first), Some(second)) if !first.contains(second) => Some(format!("{first} {second}")),
        (first, second) => first.or_else(|| second.map(str::to_owned)),
    }
}

pub fn lines(summary: &ChangeSummary) -> LineTotals {
    summary.line_totals.unwrap_or_else(|| LineTotals {
        added: summary.files.iter().map(|file| file.added).sum(),
        deleted: summary.files.iter().map(|file| file.deleted).sum(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        testing::{call, item, projector, result},
        wire::ChangedFile,
    };
    use std::path::Path;

    fn summary(files: &[(&str, FileStatus, u64)], total: usize) -> ChangeSummary {
        let file = |(path, status, added): &(&str, FileStatus, u64)| ChangedFile {
            added: *added,
            deleted: 1,
            path: (*path).into(),
            status: *status,
        };
        ChangeSummary { files: files.iter().map(file).collect(), total, ..Default::default() }
    }

    #[test]
    fn later_edits_add_to_earlier_ones() {
        let first = summary(&[("new", FileStatus::Added, 4), ("a", FileStatus::Modified, 1)], 2);
        let second = summary(&[("new", FileStatus::Modified, 2), ("b", FileStatus::Deleted, 0)], 5);
        let all = joined([&first, &second]).unwrap();
        let files: Vec<_> = all.files.iter().map(|f| (&*f.path, f.status, f.added)).collect();
        assert_eq!(
            files,
            [
                ("new", FileStatus::Added, 6),
                ("a", FileStatus::Modified, 1),
                ("b", FileStatus::Deleted, 0)
            ]
        );
        assert_eq!(all.total, 6);
        assert_eq!(all.line_totals, Some(LineTotals { added: 7, deleted: 4 }));
        assert_eq!(joined([]), None);
    }

    #[test]
    fn a_file_that_came_and_went_is_not_a_change() {
        let one = |status| summary(&[("tmp", status, 1), ("a", FileStatus::Modified, 1)], 2);
        let (new, gone) = (one(FileStatus::Added), one(FileStatus::Deleted));
        let names = |parts: &[&ChangeSummary]| {
            let all = joined(parts.iter().copied()).unwrap();
            assert_eq!(all.total, all.files.len());
            all.files.iter().map(|f| (f.path.clone(), f.status)).collect::<Vec<_>>()
        };
        let (a, tmp) = (("a".to_owned(), FileStatus::Modified), "tmp".to_owned());
        assert_eq!(names(&[&new, &gone]), std::slice::from_ref(&a));
        assert_eq!(names(&[&new, &gone, &new]), [a.clone(), (tmp.clone(), FileStatus::Added)]);
        assert_eq!(names(&[&gone, &new]), [(tmp, FileStatus::Modified), a]);
    }

    /// What the agent says stands in for a comparison that failed, and adds what
    /// a comparison cannot see.
    #[test]
    fn reports_fill_in_what_the_checkout_does_not_tell() {
        let edited = |path: &str| {
            let id = path.to_owned();
            let input = serde_json::json!({ "file_path": path });
            Edit {
                call: item(&id, 1, call(&id, ToolKind::Edit, &input)),
                result: item(&format!("{id}:r"), 1, result(&id, "ok", None)),
            }
        };
        let edits = || ["src/a.rs", "/home/notes.md"].map(edited).into_iter();
        let paths = |net: Option<TurnChange>, root: &str| {
            let project = Projector { root: Path::new(root), ..projector() };
            let all = super::summary(project, net, edits()).unwrap();
            let paths: Vec<_> = all.files.iter().map(|file| file.path.clone()).collect();
            assert_eq!(all.total, paths.len());
            (paths, all.notice)
        };
        let net = |unknown, notice: Option<&str>| {
            let files = if unknown { &[][..] } else { &[("net.rs", FileStatus::Modified, 1)][..] };
            let notice = notice.map(str::to_owned);
            let summary = ChangeSummary { notice, ..summary(files, files.len()) };
            Some(TurnChange { unknown, summary })
        };
        let strings = |all: &[&str]| all.iter().map(|path| (*path).to_owned()).collect::<Vec<_>>();
        let said = strings(&["src/a.rs", "/home/notes.md"]);
        assert_eq!(paths(None, "/checkout"), (said.clone(), None));
        let why = Some("Not known.".to_owned());
        assert_eq!(paths(net(true, Some("Not known.")), "/checkout"), (said, why));
        let seen = strings(&["net.rs", "/home/notes.md"]);
        assert_eq!(paths(net(false, None), "/checkout"), (seen, None));
        assert_eq!(paths(net(false, None), ""), (strings(&["net.rs"]), None));
    }
}
