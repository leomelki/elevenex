use super::{
    fuzzy::{Score, Wanted},
    glob::Filter,
    index::Letters,
    source::{View, threads},
    walk::Walk,
};
use crate::{
    Root, TreePath, What,
    path::{is_within, join, on_disk},
};
use serde::{Deserialize, Serialize};
use std::{cmp::Reverse, collections::BinaryHeap};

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
struct Best {
    most: usize,
    /// Worst on top, ready to be replaced.
    kept: BinaryHeap<Ranked>,
    dropped: bool,
}
/// Higher scores first, then shorter paths, then alphabetical order.
type Ranked = (Reverse<Score>, usize, String);

impl Best {
    /// Each worker keeps only its own best paths, so scoring needs no lock.
    fn collect(parts: usize, most: usize, rank: impl Fn(usize, &mut Self) + Sync) -> Self {
        let part = |at| {
            let mut best = Self { most, kept: BinaryHeap::with_capacity(most), dropped: false };
            rank(at, &mut best);
            best
        };
        std::thread::scope(|scope| {
            let others: Vec<_> = (1..parts).map(|at| scope.spawn(move || part(at))).collect();
            let mut best = part(0);
            for other in others {
                let other = other.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic));
                best.dropped |= other.dropped;
                for (Reverse(score), length, path) in other.kept {
                    best.offer(score, length, || path);
                }
            }
            best
        })
    }

    fn offer(&mut self, score: Score, length: usize, path: impl FnOnce() -> String) {
        let score = Reverse(score);
        if self.kept.len() < self.most {
            self.kept.push((score, length, path()));
            return;
        }
        self.dropped = true;
        // Don't build a path just to throw it away.
        if let Some(mut worst) = self.kept.peek_mut()
            && (score, length) <= (worst.0, worst.1)
        {
            let candidate = (score, length, path());
            if candidate < *worst {
                *worst = candidate;
            }
        }
    }
}

/// What to look for, shared by both ways of going through files.
pub struct Search {
    pub root: Root,
    pub query: NameQuery,
    pub filter: Filter,
}

impl Search {
    /// Look through an index. Called for each key that is pressed.
    pub fn listed(&self, view: &View) -> Names {
        let wanted = Wanted::new(&self.query.text);
        // Some of the best may have been deleted this instant.
        let most = self.query.limit * 2 + 16;
        // Starting threads takes longer than going through a small repository.
        const WORTH_A_THREAD: usize = 25_000;
        let parts = view.len().div_ceil(WORTH_A_THREAD).clamp(1, threads());
        let size = view.len().div_ceil(parts);
        let best = Best::collect(parts, most, |at, best| {
            for (index, folder, files, hidden) in view.folders(at * size..(at + 1) * size) {
                if is_within(folder, self.query.folder.as_str()) {
                    let names = files.map(|file| (index.name(file), index.letters(file)));
                    self.rank(&wanted, best, folder, names, hidden);
                }
            }
        });
        let (more, listing) = (best.dropped, !view.complete);
        let mut names = self.existing(best);
        names.more |= more;
        names.listing = listing;
        names
    }

    /// Look through the disk.
    pub fn walked(&self, walk: &Walk, go_on: impl Fn() -> bool + Sync) -> Names {
        let wanted = Wanted::new(&self.query.text);
        let best = Best::collect(threads(), self.query.limit + 1, |_, best| {
            walk.join(|folder, names| {
                let names = names.iter().map(|name| (name.as_str(), Letters::of(name)));
                self.rank(&wanted, best, folder, names, None);
                go_on()
            });
        });
        self.existing(best)
    }

    fn rank<'a>(
        &self,
        wanted: &Wanted,
        best: &mut Best,
        folder: &str,
        names: impl Iterator<Item = (&'a str, Letters)>,
        hidden: Option<&View>,
    ) {
        let matches = wanted.folder(folder);
        for (name, letters) in names {
            let Some(score) = wanted.score(&matches, name, letters) else { continue };
            let path = || join(folder, name);
            if hidden.is_some_and(|view| view.is_hidden_file(folder, name))
                || !self.filter.is_empty() && !self.filter.allows(&path())
            {
                continue;
            }
            best.offer(score, folder.len() + name.len(), path);
        }
    }

    /// Git also lists tracked files that were deleted, and other repositories
    /// inside this one, which are folders.
    fn existing(&self, best: Best) -> Names {
        let mut names = Names::default();
        for (_, _, path) in best.kept.into_sorted_vec() {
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
