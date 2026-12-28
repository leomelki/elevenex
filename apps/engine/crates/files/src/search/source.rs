use super::{index::Index, walk::Walk};
use crate::path::join;
use rustc_hash::FxHashSet;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

/// A checkout's files as of one moment: a large index that rarely changes, and
/// what has changed since it was built.
#[derive(Clone)]
pub struct View {
    pub base: Arc<Index>,
    pub extra: Arc<Index>,
    /// Files and folders in `base` to look for in `extra` instead.
    pub hidden: Arc<FxHashSet<String>>,
    /// False while files that are not tracked are still being listed.
    pub complete: bool,
}

impl View {
    pub fn len(&self) -> usize {
        self.base.len() + self.extra.len()
    }
    pub fn is_hidden_folder(&self, folder: &str) -> bool {
        !self.hidden.is_empty()
            && std::iter::successors(Some(folder), |path| path.rsplit_once('/').map(|(up, _)| up))
                .any(|path| self.hidden.contains(path))
    }
    pub fn is_hidden_file(&self, folder: &str, name: &str) -> bool {
        !self.hidden.is_empty() && self.hidden.contains(&join(folder, name))
    }
}

/// The files a search goes through, handed out in pieces to several threads.
pub enum Files {
    Listed {
        view: View,
        next: AtomicUsize,
    },
    /// Everything on disk, including what Git ignores.
    Walked(Walk),
}

impl Files {
    /// Take part in the search until all files were visited or `visit` returns
    /// false. It is given a folder and the names of some files in it.
    pub fn visit(&self, mut visit: impl FnMut(&str, &[&str]) -> bool) {
        match self {
            Self::Walked(walk) => walk.join(|folder, names| {
                visit(folder, &names.iter().map(String::as_str).collect::<Vec<_>>())
            }),
            Self::Listed { view, next } => {
                // Small enough to spread one huge folder over all threads.
                const PIECE: usize = 32;
                let mut names = Vec::with_capacity(PIECE);
                loop {
                    let start = next.fetch_add(PIECE, Ordering::Relaxed);
                    if start >= view.len() {
                        return;
                    }
                    let (end, base) = (start + PIECE, view.base.len());
                    let old = start.min(base)..end.min(base);
                    for (folder, files) in view.base.folders(old) {
                        if view.is_hidden_folder(folder) {
                            continue;
                        }
                        names.clear();
                        names.extend(files.map(|file| view.base.name(file)));
                        names.retain(|name| !view.is_hidden_file(folder, name));
                        if !visit(folder, &names) {
                            return;
                        }
                    }
                    let new = start.max(base) - base..end.clamp(base, view.len()) - base;
                    for (folder, files) in view.extra.folders(new) {
                        names.clear();
                        names.extend(files.map(|file| view.extra.name(file)));
                        if !visit(folder, &names) {
                            return;
                        }
                    }
                }
            }
        }
    }
}

/// Opening files keeps several threads busy, beyond that they get in each
/// other's way. Leaves room for the agents that work at the same time.
pub fn threads() -> usize {
    std::thread::available_parallelism().map_or(2, |cores| cores.get().div_ceil(2)).min(12)
}
