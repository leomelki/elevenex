//! Files as Git sees them, and changes in them as `work` wants to hear of them.

use base::{Error, Life, Result};
use bytes::Bytes;
use files::{Answer, Changes, Depth, Pick, Root, Watches, Watching};
use git::{Git, Which};
use std::{future::pending, path::Path};
use work::{Changed, Later, Moved, Watched};

pub struct CheckoutFiles(pub Git);

impl files::GitFiles for CheckoutFiles {
    fn files<'a>(&'a self, root: &'a Path, pick: Pick<'a>) -> Answer<'a, Bytes> {
        Box::pin(async move {
            let which = match pick {
                Pick::Tracked => Which::Tracked,
                Pick::Untracked => Which::New,
                Pick::Within(folders) => Which::Within(folders),
            };
            self.0.worktree(root).await?.file_names(which).await
        })
    }
    fn ignored<'a>(&'a self, root: &'a Path, paths: &'a [String]) -> Answer<'a, Vec<String>> {
        Box::pin(async move { self.0.worktree(root).await?.ignored(paths).await })
    }
}

pub struct Watcher {
    pub watches: Watches,
    pub life: Life,
}

impl Watcher {
    async fn begin(&self, folder: &Path, depth: Depth) -> Result<Watching> {
        let watching = self.watches.watch(&Root::open(folder).await?, depth).await?;
        if watching.is_partial() {
            return Err(Error::unavailable("Not every folder can be watched."));
        }
        Ok(watching)
    }
}

impl work::CheckoutWatcher for Watcher {
    fn watch(&self, place: Watched, changed: Changed) -> Later<'_, Result<Box<dyn Send + Sync>>> {
        Box::pin(async move {
            let life = self.life.child();
            let ends: Box<dyn Send + Sync> = Box::new(life.end_on_drop());
            match place {
                Watched::Refs(folder) => {
                    let mut refs = self.begin(&folder, Depth::Folder).await?;
                    life.spawn(async move {
                        while refs.next().await.is_some() {
                            changed(Moved::Refs);
                        }
                        changed(Moved::Gone);
                    });
                }
                Watched::Checkout { root, git_dir, common_dir } => {
                    let mut tree = self.begin(&root, Depth::Checkout).await?;
                    let mut own = self.begin(&git_dir, Depth::Folder).await?;
                    let mut shared = match common_dir == git_dir {
                        true => None,
                        false => Some(self.begin(&common_dir, Depth::Folder).await?),
                    };
                    life.spawn(async move {
                        loop {
                            let moved = tokio::select! {
                                seen = tree.next() => seen.map(|_| Some(Moved::Checkout)),
                                seen = own.next() => seen.map(|_| Some(Moved::Checkout)),
                                seen = next(&mut shared) => seen.map(|seen| shared_by_all(&seen)),
                            };
                            match moved {
                                Some(Some(moved)) => changed(moved),
                                Some(None) => {}
                                // Deleted or handed on. Whoever asks next finds
                                // that out by looking.
                                None => return changed(Moved::Gone),
                            }
                        }
                    });
                }
            }
            Ok(ends)
        })
    }
}

async fn next(watching: &mut Option<Watching>) -> Option<Changes> {
    match watching {
        Some(watching) => watching.next().await,
        None => pending().await,
    }
}

/// What a change in the repository's own folder means for a linked worktree.
/// HEAD and index there are those of the main checkout.
fn shared_by_all(changes: &Changes) -> Option<Moved> {
    let Changes::Paths(paths) = changes else { return Some(Moved::Checkout) };
    let has = |name: &str| paths.iter().any(|touched| touched.path.as_str() == name);
    match (has("config"), has("packed-refs")) {
        (true, _) => Some(Moved::Checkout),
        (false, true) => Some(Moved::Refs),
        _ => None,
    }
}
