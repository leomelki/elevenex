//! Noticing that files changed, without looking until they do.
//!
//! Everyone interested in a folder shares one watch, which exists only as long
//! as someone is interested. Bursts are gathered; what Git ignores is dropped
//! before it costs anything.

mod ignored;
mod pile;
mod system;

use crate::{GitFiles, Root, TreePath, fault::blocking, path::UNFINISHED};
use base::{Life, Result};
use ignored::Ignored;
use notify::{Event, EventKind, RecursiveMode, event::ModifyKind};
use parking_lot::Mutex;
use pile::{Mailbox, Pile};
use rustc_hash::FxHashMap;
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::OnceCell;

/// A burst is over after this much silence…
const QUIET: Duration = Duration::from_millis(50);
/// …but is reported in parts when it goes on for longer than this.
const LONGEST: Duration = Duration::from_millis(500);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Depth {
    /// A checkout: everything below it except what Git ignores and Git's own files.
    Checkout,
    /// Only what is directly in the folder, whatever it is. For a Git directory.
    Folder,
}

/// What may be different now. Look before relying on it: by the time it is read,
/// more may have happened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Changes {
    Paths(Vec<Touched>),
    /// Too much happened to say what. Anything may have changed.
    Everything,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Touched {
    pub path: TreePath,
    /// The entry appeared, disappeared or was replaced, rather than only being
    /// written to. For a folder this covers everything in it.
    pub entry: bool,
}

/// Hands out watches. Cheap to clone.
#[derive(Clone)]
pub struct Watches(Arc<Inner>);

struct Inner {
    git: Arc<dyn GitFiles>,
    life: Life,
    live: Mutex<FxHashMap<(PathBuf, Depth), Weak<Live>>>,
}

/// One watched folder, alive while anyone holds it.
struct Live {
    shared: Arc<Shared>,
    started: OnceCell<()>,
    life: Life,
}

struct Shared {
    root: PathBuf,
    depth: Depth,
    git: Arc<dyn GitFiles>,
    ignored: Ignored,
    /// What the system reported and nobody has looked at yet.
    inbox: Mailbox,
    readers: Mutex<Vec<Weak<Mailbox>>>,
    partial: AtomicBool,
}

/// One interested party. Dropping the last one ends the watch.
pub struct Watching {
    live: Arc<Live>,
    mailbox: Arc<Mailbox>,
}

impl Watches {
    pub fn new(life: &Life, git: Arc<dyn GitFiles>) -> Self {
        Self(Arc::new(Inner { git, life: life.child(), live: Mutex::default() }))
    }

    /// Everything that changes after this returns is reported.
    pub async fn watch(&self, root: &Root, depth: Depth) -> Result<Watching> {
        let live = self.live(root.real(), depth);
        // Listed before the start, so that nothing falls in between.
        let mailbox = Arc::new(Mailbox::default());
        live.shared.readers.lock().push(Arc::downgrade(&mailbox));
        live.started.get_or_try_init(|| live.start()).await?;
        Ok(Watching { live, mailbox })
    }

    fn live(&self, root: &Path, depth: Depth) -> Arc<Live> {
        let mut live = self.0.live.lock();
        live.retain(|_, live| live.strong_count() > 0);
        let key = (root.to_owned(), depth);
        if let Some(live) = live.get(&key).and_then(Weak::upgrade)
            && !live.life.ended()
        {
            return live;
        }
        let new = Arc::new(Live {
            shared: Arc::new(Shared {
                root: root.to_owned(),
                depth,
                git: self.0.git.clone(),
                ignored: Ignored::default(),
                inbox: Mailbox::default(),
                readers: Mutex::default(),
                partial: AtomicBool::new(false),
            }),
            started: OnceCell::new(),
            life: self.0.life.child(),
        });
        live.insert(key, Arc::downgrade(&new));
        new
    }

    /// End every watch at or below a folder that is about to be deleted or
    /// handed on, and wait until the system has let go of it. Readers see the end.
    pub async fn release(&self, root: &Root) {
        let below: Vec<Arc<Live>> = {
            let live = self.0.live.lock();
            let below = live.iter().filter(|((folder, _), _)| folder.starts_with(root.real()));
            below.filter_map(|(_, live)| live.upgrade()).collect()
        };
        for live in below {
            live.shared.deliver(&Pile { gone: true, ..Pile::default() });
            if !live.life.close(Duration::from_secs(5)).await {
                tracing::warn!("a watch did not end in time");
            }
        }
    }
}

impl Live {
    async fn start(&self) -> Result<()> {
        let shared = self.shared.clone();
        let recursive = shared.depth == Depth::Checkout && !system::ONE_BY_ONE;
        let watch = blocking(move || {
            let mode =
                if recursive { RecursiveMode::Recursive } else { RecursiveMode::NonRecursive };
            system::Watch::start(&shared, mode)
        })
        .await?;
        let watch = Arc::new(Mutex::new(watch));
        let (shared, ended) = (self.shared.clone(), self.life.token().clone());
        if shared.one_by_one() {
            system::cover(&watch, &shared, vec![String::new()]).await?;
        }
        self.life.spawn(async move {
            shared.relay(watch).await;
            // Whoever asks for this path next needs a new watch.
            ended.cancel();
        });
        Ok(())
    }
}

impl Drop for Live {
    fn drop(&mut self) {
        self.life.token().cancel();
    }
}

impl Shared {
    fn one_by_one(&self) -> bool {
        system::ONE_BY_ONE && self.depth == Depth::Checkout
    }

    /// Called by the system's thread for each event. Must be quick: Windows drops
    /// events that are not taken in time.
    fn receive(&self, event: notify::Result<Event>) {
        let event = match event {
            Ok(event) if event.need_rescan() => return self.inbox.put(|pile| pile.missed = true),
            Ok(event) => event,
            Err(error) => {
                tracing::debug!(%error, "watching reported an error");
                return self.inbox.put(|pile| pile.missed = true);
            }
        };
        let entry = match event.kind {
            EventKind::Access(_) => return,
            EventKind::Modify(ModifyKind::Name(_)) => true,
            EventKind::Modify(_) => false,
            _ => true,
        };
        let removed =
            matches!(event.kind, EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_)));
        for path in &event.paths {
            let Ok(inside) = path.strip_prefix(&self.root) else { continue };
            // A name that is not text cannot be listed or opened either.
            let Some(inside) = inside.to_str() else { continue };
            if inside.is_empty() {
                if removed {
                    self.inbox.put(|pile| pile.gone = true);
                }
                continue;
            }
            let inside = if cfg!(windows) { inside.replace('\\', "/") } else { inside.to_owned() };
            if !self.is_noise(&inside) {
                self.inbox.put(|pile| pile.add(inside, entry));
            }
        }
    }

    fn is_noise(&self, path: &str) -> bool {
        let mut names = path.split('/');
        match self.depth {
            Depth::Folder => names.next().is_some_and(|name| name.starts_with(UNFINISHED)),
            Depth::Checkout => names.any(crate::path::is_private) || self.ignored.covers(path),
        }
    }

    async fn relay(self: Arc<Self>, watch: Arc<Mutex<system::Watch>>) {
        loop {
            self.inbox.filled().await;
            let burst = Instant::now();
            loop {
                let arrivals = self.inbox.arrivals();
                tokio::time::sleep(QUIET).await;
                if arrivals == self.inbox.arrivals() || burst.elapsed() > LONGEST {
                    break;
                }
            }
            let mut pile = self.inbox.take();
            if let Err(error) = self.settle(&watch, &mut pile).await {
                tracing::warn!(?error, "changes could not be examined");
                pile.missed = true;
            }
            self.deliver(&pile);
            if pile.gone {
                return;
            }
        }
    }

    /// Reduce what the system reported to what matters to a reader.
    async fn settle(
        self: &Arc<Self>,
        watch: &Arc<Mutex<system::Watch>>,
        pile: &mut Pile,
    ) -> Result<()> {
        let root = self.root.clone();
        if pile.gone || !blocking(move || Ok(root.is_dir())).await? {
            pile.gone = true;
            return Ok(());
        }
        if self.depth == Depth::Folder {
            return Ok(());
        }
        if pile.missed {
            // Possibly a change of the rules.
            self.ignored.forget();
        }
        let paths = pile.touched.keys().cloned().collect();
        let kept = self.ignored.keep(&*self.git, &self.root, paths).await;
        if kept.iter().any(|path| path.rsplit('/').next() == Some(".gitignore")) {
            self.ignored.forget();
            pile.missed = true;
        }
        let (root, touched) = (self.root.clone(), std::mem::take(&mut pile.touched));
        if pile.is_complete() {
            pile.touched = blocking(move || {
                let kept = kept.into_iter().filter_map(|path| {
                    let entry = touched.get(&path).copied().unwrap_or(true);
                    // A folder is "written to" whenever something in it comes or
                    // goes, which is reported on its own.
                    let counts = entry || system::is_folder(&root, &path) == Some(false);
                    counts.then_some((path, entry))
                });
                Ok(kept.collect())
            })
            .await?;
        }
        if self.one_by_one() { self.follow(watch, pile).await } else { Ok(()) }
    }

    /// Keep one-by-one watching in step with folders that come and go.
    async fn follow(
        self: &Arc<Self>,
        watch: &Arc<Mutex<system::Watch>>,
        pile: &Pile,
    ) -> Result<()> {
        if !pile.is_complete() {
            let mut folders = self.ignored.shown();
            folders.push(String::new());
            return system::cover(watch, self, folders).await;
        }
        let entries: Vec<String> = pile
            .touched
            .iter()
            .filter(|(_, entry)| **entry)
            .map(|(path, _)| path.clone())
            .collect();
        let root = self.root.clone();
        let (entries, folders) = blocking(move || {
            let is_folder = |path: &&String| system::is_folder(&root, path) == Some(true);
            let folders = entries.iter().filter(is_folder).cloned().collect();
            Ok((entries, folders))
        })
        .await?;
        // Also those that exist: the old folder of that name took its watch along.
        system::uncover(watch, entries).await?;
        system::cover(watch, self, folders).await
    }

    fn deliver(&self, pile: &Pile) {
        if pile.is_empty() {
            return;
        }
        self.readers.lock().retain(|reader| {
            let Some(reader) = reader.upgrade() else { return false };
            reader.put(|own| own.merge(pile));
            true
        });
    }
}

impl Watching {
    /// Wait for changes. `None` once the folder is gone or was released.
    /// Everything since the last call is combined. Cancel-safe.
    pub async fn next(&mut self) -> Option<Changes> {
        loop {
            tokio::select! {
                () = self.mailbox.filled() => {}
                // The engine is closing, or the folder was released.
                () = self.live.life.until_end() => {}
            }
            match self.take() {
                Ok(None) => {}
                Ok(changes) => return changes,
                Err(Gone) => return None,
            }
        }
    }

    /// What has changed so far, without waiting.
    pub fn take(&mut self) -> Result<Option<Changes>, Gone> {
        let pile = self.mailbox.take();
        if pile.gone || self.live.life.ended() {
            self.mailbox.put(|own| own.gone = true);
            return Err(Gone);
        }
        if !pile.is_complete() {
            return Ok(Some(Changes::Everything));
        }
        let touched = pile.touched.into_iter().filter_map(|(path, entry)| {
            TreePath::parse(&path).ok().map(|path| Touched { path, entry })
        });
        let mut touched: Vec<_> = touched.collect();
        touched.sort();
        Ok((!touched.is_empty()).then_some(Changes::Paths(touched)))
    }

    /// The system allows no more watches, so changes in some folders go
    /// unnoticed. Look again at moments that matter instead of relying on this.
    pub fn is_partial(&self) -> bool {
        self.live.shared.partial.load(Ordering::Relaxed)
    }

    /// Also report what is directly in `folder` although Git ignores it, because
    /// someone is looking at it.
    pub fn show(&self, folder: &TreePath) {
        let shared = &self.live.shared;
        shared.ignored.show(folder.as_str().to_owned());
        if shared.one_by_one() {
            shared.inbox.put(|pile| pile.add(folder.as_str().to_owned(), true));
        }
    }
}

/// The watched folder was deleted, moved or released.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Gone;
