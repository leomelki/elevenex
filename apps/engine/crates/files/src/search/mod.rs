//! Finding files by name and by content.
//!
//! A checkout that is being searched has an index of its file names. It comes
//! from Git, is kept up to date by the watcher, and goes away when nobody has
//! searched for a while. Content is not indexed: files are read when asked.

mod fuzzy;
mod glob;
mod index;
mod names;
mod pattern;
mod source;
mod text;
mod walk;

pub use names::{NameQuery, Names};
pub use text::{FileHits, Hit, Hits, Omitted, TextQuery};

use crate::{
    Changes, Depth, GitFiles, Pick, Root, Watches, Watching,
    fault::blocking,
    path::{is_within, on_disk},
};
use base::{Error, Life, Result};
use bytes::Bytes;
use glob::Filter;
use index::Index;
use parking_lot::Mutex;
use rustc_hash::{FxHashMap, FxHashSet};
use source::{Files, View};
use std::{
    collections::BTreeSet,
    path::PathBuf,
    sync::{Arc, Weak, atomic::AtomicUsize},
    time::{Duration, Instant},
};
use tokio::sync::{Semaphore, watch};
use walk::Walk;

/// An index nobody has used for this long is dropped, and its watch with it.
const IDLE: Duration = Duration::from_secs(180);
/// How long a key press waits for files that are not tracked. They take longest
/// to list, and the ones Git knows are usually what is wanted.
const PATIENCE: Duration = Duration::from_millis(150);
/// How long anything waits for the whole list.
const WHOLE: Duration = Duration::from_secs(120);
/// How old a list may get where the system cannot tell us about every change.
const UNWATCHED: Duration = Duration::from_secs(30);
/// Content searches at once. Each one keeps the disk busy by itself.
const AT_ONCE: usize = 3;

/// Searches checkouts. Cheap to clone.
#[derive(Clone)]
pub struct Search(Arc<Inner>);

struct Inner {
    git: Arc<dyn GitFiles>,
    watches: Watches,
    life: Life,
    turns: Arc<Semaphore>,
    shelves: Mutex<FxHashMap<PathBuf, Arc<Shelf>>>,
}

/// The index of one checkout.
struct Shelf {
    root: Root,
    stage: watch::Sender<Stage>,
    changes: tokio::sync::Mutex<Recent>,
    used: Mutex<Instant>,
    listed: Instant,
    life: Life,
}

#[derive(Clone)]
enum Stage {
    Listing,
    /// Only tracked files so far.
    Tracked(Arc<Index>),
    Complete(Arc<Index>),
    Failed(Arc<Error>),
}

/// What changed since the index was built.
#[derive(Default)]
struct Recent {
    watching: Option<Watching>,
    /// Reported but not looked at yet. Survives a caller that gives up halfway.
    pending: BTreeSet<String>,
    files: BTreeSet<String>,
    extra: Arc<Index>,
    hidden: Arc<FxHashSet<String>>,
}

impl Search {
    pub fn new(life: &Life, git: Arc<dyn GitFiles>, watches: Watches) -> Self {
        Self(Arc::new(Inner {
            git,
            watches,
            life: life.child(),
            turns: Arc::new(Semaphore::new(AT_ONCE)),
            shelves: Mutex::default(),
        }))
    }

    /// The files whose path matches best.
    pub async fn names(&self, root: &Root, mut query: NameQuery) -> Result<Names> {
        query.limit = query.limit.clamp(1, 1000);
        let filter = Filter::new(&query.include, &query.exclude)?;
        let root = root.clone();
        if query.ignored {
            // Stops the walk when the caller gives up.
            let wanted = Arc::new(());
            let caller = Arc::downgrade(&wanted);
            let names = blocking(move || {
                let walk = Walk::new(root.real(), query.folder.as_str());
                let search = names::Search { root: &root, query: &query, filter: &filter };
                Ok(search.walked(&walk, || caller.strong_count() > 0))
            })
            .await;
            drop(wanted);
            return names;
        }
        let search = Arc::new((root, query, filter));
        let look = |view: View| {
            let search = search.clone();
            blocking(move || {
                let (root, query, filter) = &*search;
                Ok(names::Search { root, query, filter }.listed(&view))
            })
        };
        let names = look(self.view(&search.0, PATIENCE).await?).await?;
        if !names.paths.is_empty() || !names.listing {
            return Ok(names);
        }
        // "There is no such file" has to be true, so this waits for all of them.
        look(self.view(&search.0, WHOLE).await?).await
    }

    /// Start looking through the contents of files.
    pub async fn text(&self, root: &Root, query: TextQuery) -> Result<Hits> {
        let turn = self
            .0
            .turns
            .clone()
            .acquire_owned()
            .await
            .map_err(|error| Error::unavailable("Searching has ended.").source_error(error))?;
        let files = if query.ignored {
            Files::Walked(Walk::new(root.real(), query.folder.as_str()))
        } else {
            let view = self.view(root, WHOLE).await?;
            Files::Listed { view, next: AtomicUsize::new(0) }
        };
        text::start(root, query, files, turn)
    }

    /// Forget a checkout that is about to be deleted or handed on.
    pub fn release(&self, root: &Root) {
        self.0.shelves.lock().retain(|folder, _| !folder.starts_with(root.real()));
    }

    /// How many files are indexed for this checkout, and in how many bytes.
    pub fn size(&self, root: &Root) -> Option<(usize, usize)> {
        let shelf = self.0.shelves.lock().get(root.real())?.clone();
        let stage = shelf.stage.borrow();
        match &*stage {
            Stage::Tracked(index) | Stage::Complete(index) => Some((index.len(), index.weight())),
            _ => None,
        }
    }

    /// The files of a checkout right now, building the index if there is none.
    async fn view(&self, root: &Root, patience: Duration) -> Result<View> {
        let mut attempts = 0;
        loop {
            attempts += 1;
            let shelf = self.0.shelf(root);
            let stage = shelf.ready(patience).await;
            let (base, complete) = match stage {
                Stage::Tracked(index) => (index, false),
                Stage::Complete(index) => (index, true),
                Stage::Failed(error) => {
                    self.0.discard(&shelf);
                    return Err(error.duplicate());
                }
                Stage::Listing => {
                    return Err(Error::timeout("Listing the files takes too long. Try again.")
                        .code("still-listing"));
                }
            };
            let current = shelf.refresh(&*self.0.git).await?;
            if !current {
                // Too much changed to follow, so the next look lists again.
                self.0.discard(&shelf);
            }
            // While a build floods the checkout, an older list has to do.
            if current || attempts == 3 {
                let recent = shelf.changes.lock().await;
                return Ok(View {
                    base,
                    extra: recent.extra.clone(),
                    hidden: recent.hidden.clone(),
                    complete: complete && current,
                });
            }
        }
    }
}

impl Inner {
    fn shelf(self: &Arc<Self>, root: &Root) -> Arc<Shelf> {
        let mut shelves = self.shelves.lock();
        if let Some(shelf) = shelves.get(root.real()) {
            *shelf.used.lock() = Instant::now();
            return shelf.clone();
        }
        let shelf = Arc::new(Shelf {
            root: root.clone(),
            stage: watch::channel(Stage::Listing).0,
            changes: tokio::sync::Mutex::default(),
            used: Mutex::new(Instant::now()),
            listed: Instant::now(),
            life: self.life.child(),
        });
        shelves.insert(root.real().to_owned(), shelf.clone());
        // On its own task: a person who types on gives up on one query after the
        // other, and each of them would start the listing again.
        let (inner, target) = (self.clone(), Arc::downgrade(&shelf));
        shelf.life.spawn(async move { inner.fill(target).await });
        shelf
    }

    async fn fill(self: Arc<Self>, shelf: Weak<Shelf>) {
        let Some(root) = shelf.upgrade().map(|shelf| shelf.root.clone()) else { return };
        let tell = |stage| shelf.upgrade().map(|shelf| shelf.stage.send_replace(stage));
        if let Err(error) = self.list(&root, &shelf, &tell).await {
            tell(Stage::Failed(Arc::new(error)));
            return;
        }
        // Then wait until it is no longer used.
        while let Some(idle) = shelf.upgrade().map(|shelf| shelf.used.lock().elapsed()) {
            if idle >= IDLE {
                if let Some(shelf) = shelf.upgrade() {
                    self.discard(&shelf);
                }
                return;
            }
            tokio::time::sleep(IDLE - idle).await;
        }
    }

    async fn list(
        &self,
        root: &Root,
        shelf: &Weak<Shelf>,
        tell: &(impl Fn(Stage) -> Option<Stage> + Sync),
    ) -> Result<()> {
        let folder = root.clone();
        blocking(move || folder.check()).await?;
        // First, so that nothing is missed between the listing and the watching.
        let watching = self.watches.watch(root, Depth::Checkout).await?;
        if let Some(shelf) = shelf.upgrade() {
            shelf.changes.lock().await.watching = Some(watching);
        }
        let real = root.real();
        let others = self.git.files(real, Pick::Untracked);
        let tracked = async {
            let tracked = self.git.files(real, Pick::Tracked).await?;
            let names = tracked.clone();
            tell(Stage::Tracked(Arc::new(blocking(move || Ok(Index::build(&[names]))).await?)));
            Ok::<Bytes, Error>(tracked)
        };
        let (tracked, others) = tokio::try_join!(tracked, others)?;
        let all = blocking(move || Ok(Index::build(&[tracked, others]))).await?;
        tell(Stage::Complete(Arc::new(all)));
        Ok(())
    }

    /// Remove this very shelf, unless it was replaced already.
    fn discard(&self, shelf: &Arc<Shelf>) {
        let mut shelves = self.shelves.lock();
        if shelves.get(shelf.root.real()).is_some_and(|current| Arc::ptr_eq(current, shelf)) {
            shelves.remove(shelf.root.real());
        }
    }
}

impl Drop for Shelf {
    fn drop(&mut self) {
        self.life.token().cancel();
    }
}

impl Shelf {
    /// Wait for the complete list, but settle for tracked files after `patience`.
    async fn ready(&self, patience: Duration) -> Stage {
        let mut stage = self.stage.subscribe();
        let done = |stage: &Stage| matches!(stage, Stage::Complete(_) | Stage::Failed(_));
        if let Ok(Ok(stage)) = tokio::time::timeout(patience, stage.wait_for(done)).await {
            return stage.clone();
        }
        let started = |stage: &Stage| !matches!(stage, Stage::Listing);
        match tokio::time::timeout(WHOLE, stage.wait_for(started)).await {
            Ok(Ok(stage)) => stage.clone(),
            _ => Stage::Listing,
        }
    }

    /// Take in what has changed. False if that is too much to follow.
    async fn refresh(&self, git: &dyn GitFiles) -> Result<bool> {
        /// Beyond this, a new list is cheaper than going through the changes.
        const MOST: usize = 20_000;
        let mut recent = self.changes.lock().await;
        let Some(watching) = &mut recent.watching else { return Ok(false) };
        if watching.is_partial() && self.listed.elapsed() > UNWATCHED {
            return Ok(false);
        }
        match watching.take() {
            Ok(None) => {}
            Ok(Some(Changes::Paths(touched))) => {
                let entries = touched.into_iter().filter(|touched| touched.entry);
                recent.pending.extend(entries.map(|entry| entry.path.to_string()));
            }
            Ok(Some(Changes::Everything)) | Err(_) => return Ok(false),
        }
        if recent.pending.len() + recent.files.len() + recent.hidden.len() > MOST {
            return Ok(false);
        }
        if !recent.pending.is_empty() {
            recent.take_in(git, &self.root).await?;
        }
        Ok(true)
    }
}

impl Recent {
    /// Look at entries that came or went. Whatever the index says about them no
    /// longer counts.
    async fn take_in(&mut self, git: &dyn GitFiles, root: &Root) -> Result<()> {
        let real = root.real().to_owned();
        let entries = self.pending.clone();
        let (files, folders) = blocking(move || {
            let (mut files, mut folders) = (Vec::new(), Vec::new());
            for entry in &entries {
                match std::fs::symlink_metadata(on_disk(&real, entry)) {
                    Ok(found) if found.is_dir() => folders.push(entry.clone()),
                    Ok(_) => files.push(entry.clone()),
                    Err(_) => {}
                }
            }
            Ok((files, folders))
        })
        .await?;
        // A folder can arrive with contents that were never reported one by one.
        let listed = match folders.is_empty() {
            true => Bytes::new(),
            false => git.files(root.real(), Pick::Within(&folders)).await?,
        };
        // Nothing below waits, so a caller that gives up leaves no half-done update.
        let hidden = Arc::make_mut(&mut self.hidden);
        for entry in std::mem::take(&mut self.pending) {
            let below = |file: &&String| is_within(file, &entry);
            let similar = self.files.range(entry.clone()..);
            let similar = similar.take_while(|file| file.starts_with(&entry));
            let old: Vec<String> = similar.filter(below).cloned().collect();
            for file in old {
                self.files.remove(&file);
            }
            hidden.insert(entry);
        }
        self.files.extend(files);
        let listed = listed.split(|byte| *byte == 0).filter(|path| !path.is_empty());
        self.files.extend(listed.filter_map(|path| String::from_utf8(path.to_vec()).ok()));
        let mut packed = Vec::new();
        for file in &self.files {
            packed.extend_from_slice(file.as_bytes());
            packed.push(0);
        }
        self.extra = Arc::new(Index::build(&[packed.into()]));
        Ok(())
    }
}
