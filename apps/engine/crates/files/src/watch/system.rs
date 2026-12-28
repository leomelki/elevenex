//! The operating system's side of watching.

use super::Shared;
use crate::{
    fault::blocking,
    path::{is_private, is_within, join, on_disk},
};
use base::{Error, Result};
use notify::{
    Config, ErrorKind, PathOp, RecommendedWatcher, RecursiveMode, Watcher, event::EventKindMask,
};
use parking_lot::Mutex;
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
    sync::{Arc, atomic::Ordering},
};

/// Windows and macOS watch a whole tree at no cost. Linux needs a watch for each
/// folder, and has to be kept out of ignored ones: `node_modules` alone can use
/// up what the system allows.
pub const ONE_BY_ONE: bool = cfg!(target_os = "linux");

/// The system's watch. Every handle is closed by the time it is dropped.
pub struct Watch {
    watcher: RecommendedWatcher,
    root: PathBuf,
    /// Folders with a watch of their own, relative to the root.
    folders: BTreeSet<String>,
}

impl Watch {
    pub fn start(shared: &Arc<Shared>, mode: RecursiveMode) -> Result<Self> {
        let config = Config::default().with_follow_symlinks(false).with_event_kinds(
            EventKindMask::CREATE
                | EventKindMask::REMOVE
                | EventKindMask::MODIFY_NAME
                | EventKindMask::MODIFY_DATA,
        );
        let open = |config: Config| -> notify::Result<RecommendedWatcher> {
            let receiver = shared.clone();
            let mut watcher =
                RecommendedWatcher::new(move |event| receiver.receive(event), config)?;
            watcher.watch(&shared.root, mode)?;
            Ok(watcher)
        };
        // Lets Windows say what is a folder, instead of looking at each new file
        // in the middle of a burst. Not every version and network drive can.
        let watcher = open(config.clone().with_windows_extended_information(true))
            .or_else(|_| open(config))
            .map_err(|error| {
                Error::unavailable("Changes in this folder cannot be watched.")
                    .code("watch-failed")
                    .source_error(error)
            })?;
        Ok(Self { watcher, root: shared.root.clone(), folders: BTreeSet::new() })
    }

    /// Watch these folders. Returns the folders directly inside them. The watch
    /// comes first, so whatever appears meanwhile is either found or reported.
    fn add(&mut self, shared: &Shared, folders: &[String]) -> Vec<String> {
        let mut ops: Vec<PathOp> = folders
            .iter()
            .filter(|folder| !folder.is_empty() && self.folders.insert((*folder).clone()))
            .map(|folder| PathOp::watch_non_recursive(on_disk(&self.root, folder)))
            .collect();
        while let Err(failed) = self.watcher.update_paths(ops) {
            if matches!(failed.source.kind, ErrorKind::MaxFilesWatch) {
                tracing::warn!(root = %self.root.display(), "the system allows no more watches");
                shared.partial.store(true, Ordering::Relaxed);
                return Vec::new();
            }
            // Deleted again already, or not readable. The others still count.
            tracing::debug!(error = %failed.source, "a folder could not be watched");
            ops = failed.remaining;
        }
        let inside = |folder: &String| {
            let entries = std::fs::read_dir(on_disk(&self.root, folder)).into_iter().flatten();
            let folder = folder.clone();
            entries.filter_map(Result::ok).filter_map(move |entry| {
                let name = entry.file_name().into_string().ok()?;
                let counts = entry.file_type().ok()?.is_dir() && !is_private(&name);
                counts.then(|| join(&folder, &name))
            })
        };
        folders.iter().flat_map(inside).collect()
    }

    /// Forget folders that are gone. After a move, the system would go on
    /// reporting them under their old name.
    fn remove(&mut self, path: &str) {
        let similar = self.folders.range(path.to_owned()..);
        let similar = similar.take_while(|folder| folder.starts_with(path));
        let gone: Vec<String> = similar.filter(|folder| is_within(folder, path)).cloned().collect();
        for folder in gone {
            let _ = self.watcher.unwatch(&on_disk(&self.root, &folder));
            self.folders.remove(&folder);
        }
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        // Returns once the handle is closed. Dropping the watcher does not wait,
        // and an open handle keeps Windows from deleting the folder.
        let _ = self.watcher.unwatch(&self.root);
    }
}

/// Extend one-by-one watching to these folders and everything below them that
/// Git does not ignore, one level at a time.
pub async fn cover(
    watch: &Arc<Mutex<Watch>>,
    shared: &Arc<Shared>,
    folders: Vec<String>,
) -> Result<()> {
    let mut level = folders;
    while !level.is_empty() {
        let (watch, own) = (watch.clone(), shared.clone());
        let inside = blocking(move || Ok(watch.lock().add(&own, &level))).await?;
        level = shared.ignored.keep(&*shared.git, &shared.root, inside).await;
        // Below an ignored folder that is shown, nothing more is.
        level.retain(|folder| !shared.ignored.contains(folder));
    }
    Ok(())
}

pub async fn uncover(watch: &Arc<Mutex<Watch>>, gone: Vec<String>) -> Result<()> {
    let watch = watch.clone();
    blocking(move || {
        let mut watch = watch.lock();
        gone.iter().for_each(|path| watch.remove(path));
        Ok(())
    })
    .await
}

/// What a path is now, without following a link.
pub fn is_folder(root: &Path, path: &str) -> Option<bool> {
    std::fs::symlink_metadata(on_disk(root, path)).ok().map(|metadata| metadata.is_dir())
}
