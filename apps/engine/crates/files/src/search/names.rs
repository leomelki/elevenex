use super::{
    fuzzy::{Score, Wanted},
    glob::Filter,
    index::{Index, Letters},
    source::{View, threads},
    walk::Walk,
};
use crate::{
    Root, TreePath, What,
    path::{is_within, join, on_disk},
};
use serde::{Deserialize, Serialize};
use std::{cmp::Reverse, collections::BinaryHeap, ops::Range};

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NameQuery {
    /// Letters of the path in order. Several words must all match.
    pub text: String,
    /// Search below this folder only.
    #[serde(default)]
    pub folder: TreePath,
    #[serde(default)]
    pub include: Vec<String>,
    #[serde(default)]
    pub exclude: Vec<String>,
    /// Also find what Git ignores. Goes through the disk each time.
    #[serde(default)]
    pub ignored: bool,
    pub limit: usize,
}

/// Best matches first.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Names {
    pub paths: Vec<TreePath>,
    /// More files match than were asked for.
    pub more: bool,
    /// New files are still being listed. Asking again may find more.
    pub listing: bool,
}

/// The best few of many, in little memory.
struct Best<T> {
    most: usize,
    /// Worst on top, ready to be replaced.
    kept: BinaryHeap<Reverse<Ranked<T>>>,
    dropped: bool,
}
/// Higher scores first, then shorter paths, then the order of `T`.
type Ranked<T> = (Score, Reverse<usize>, Reverse<T>);

impl<T: Ord> Best<T> {
    fn new(most: usize) -> Self {
        Self { most, kept: BinaryHeap::with_capacity(most + 1), dropped: false }
    }
    fn offer(&mut self, score: Score, length: usize, item: impl FnOnce() -> T) {
        if self.kept.len() < self.most {
            self.kept.push(Reverse((score, Reverse(length), Reverse(item()))));
            return;
        }
        self.dropped = true;
        let Some(mut worst) = self.kept.peek_mut() else { return };
        if (score, Reverse(length)) >= (worst.0.0, worst.0.1) {
            let new = (score, Reverse(length), Reverse(item()));
            if new > worst.0 {
                *worst = Reverse(new);
            }
        }
    }
    fn merge(&mut self, other: Self) {
        self.dropped |= other.dropped;
        for Reverse((score, Reverse(length), Reverse(item))) in other.kept {
            self.offer(score, length, || item);
        }
    }
    fn into_sorted(self) -> impl Iterator<Item = T> {
        // Reversed twice: the best come first.
        self.kept.into_sorted_vec().into_iter().map(|Reverse((_, _, Reverse(item)))| item)
    }
}

/// What to look for, shared by both ways of going through files.
pub struct Search<'a> {
    pub root: &'a Root,
    pub query: &'a NameQuery,
    pub filter: &'a Filter,
}

impl Search<'_> {
    /// Look through an index. Called for each key that is pressed.
    pub fn listed(&self, view: &View) -> Names {
        let wanted = Wanted::new(&self.query.text);
        // Some of the best may have been deleted this instant.
        let most = self.query.limit * 2 + 16;
        // Starting threads takes longer than going through a small repository.
        const WORTH_A_THREAD: usize = 25_000;
        let parts = view.len().div_ceil(WORTH_A_THREAD).clamp(1, threads());
        let size = view.base.len().div_ceil(parts);
        let part = |files: Range<usize>| {
            let mut best = Best::new(most);
            self.rank(&view.base, files, Some(view), &wanted, &mut best);
            best
        };
        let mut best = std::thread::scope(|scope| {
            let others: Vec<_> = (1..parts)
                .map(|at| {
                    scope.spawn(move || part(at * size..((at + 1) * size).min(view.base.len())))
                })
                .collect();
            let mut best = part(0..size.min(view.base.len()));
            for other in others {
                match other.join() {
                    Ok(other) => best.merge(other),
                    Err(panic) => std::panic::resume_unwind(panic),
                }
            }
            best
        });
        self.rank(&view.extra, 0..view.extra.len(), None, &wanted, &mut best);
        let more = best.dropped;
        let mut names = self.existing(best.into_sorted());
        names.more |= more;
        names.listing = !view.complete;
        names
    }

    fn rank(
        &self,
        index: &Index,
        files: Range<usize>,
        hidden_by: Option<&View>,
        wanted: &Wanted,
        best: &mut Best<String>,
    ) {
        for (folder, files) in index.folders(files) {
            if !is_within(folder, self.query.folder.as_str())
                || hidden_by.is_some_and(|view| view.is_hidden_folder(folder))
            {
                continue;
            }
            let matches = wanted.folder(folder);
            for file in files {
                let name = index.name(file);
                let Some(score) = wanted.score(&matches, name, index.letters(file)) else {
                    continue;
                };
                if hidden_by.is_some_and(|view| view.is_hidden_file(folder, name))
                    || !self.filter.is_empty() && !self.filter.allows(&join(folder, name))
                {
                    continue;
                }
                best.offer(score, folder.len() + name.len(), || join(folder, name));
            }
        }
    }

    /// Look through the disk.
    pub fn walked(&self, walk: &Walk, go_on: impl Fn() -> bool + Sync) -> Names {
        let wanted = Wanted::new(&self.query.text);
        let most = self.query.limit + 1;
        let part = || {
            let mut best = Best::new(most);
            walk.join(|folder, names| {
                let matches = wanted.folder(folder);
                for name in names {
                    let Some(score) = wanted.score(&matches, &name, Letters::of(&name)) else {
                        continue;
                    };
                    if self.filter.allows(&join(folder, &name)) {
                        best.offer(score, folder.len() + name.len(), || join(folder, &name));
                    }
                }
                go_on()
            });
            best
        };
        let mut best = Best::new(most);
        std::thread::scope(|scope| {
            let parts: Vec<_> = (0..threads()).map(|_| scope.spawn(part)).collect();
            for other in parts {
                match other.join() {
                    Ok(other) => best.merge(other),
                    Err(panic) => std::panic::resume_unwind(panic),
                }
            }
        });
        self.existing(best.into_sorted())
    }

    /// Git also lists tracked files that were deleted, and other repositories
    /// inside this one, which are folders.
    fn existing(&self, best: impl Iterator<Item = String>) -> Names {
        let mut names = Names::default();
        for path in best {
            let Ok(entry) = std::fs::symlink_metadata(on_disk(self.root.real(), &path)) else {
                continue;
            };
            let Ok(path) = TreePath::parse(&path) else { continue };
            let is_file = entry.is_file()
                || entry.is_symlink()
                    && self.root.stat_now(&path).is_ok_and(|stat| stat.kind == What::File);
            if !is_file {
                continue;
            }
            if names.paths.len() == self.query.limit {
                names.more = true;
                break;
            }
            names.paths.push(path);
        }
        names
    }
}
