//! What each turn changed.
//!
//! The checkout is frozen before a turn and after it, and the difference is
//! kept as patches. Between the two, the state before lives in the repository's
//! snapshot store, which `git gc` does not touch.
//!
//! A turn is a *window*: from the moment the agent may start until the state
//! after it is frozen. Two windows on one checkout that overlap see each
//! other's work, and both say so.

mod carry;
mod net;
mod read;
mod record;

pub use read::Captured;
pub(crate) use record::PatchAt;

use crate::changes::join;
use base::{Bus, Error, Life, Result, SessionId, Topic};
use git::{Git, Operation, Worktree};
use harness::{ItemId, Later};
use parking_lot::Mutex;
use record::{Before, Finding};
use session::{TurnEnd, TurnObserver, TurnRef};
use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use store::Store;

const LATE: &str = "The files were not saved in time before the agent started, so what exactly this turn changed is not known.";
const CUT_OFF: &str = "Elevenex stopped during this turn. This includes everything that changed until it was started again.";
const CUT_OFF_LATE: &str =
    "Elevenex stopped during this turn, so what exactly it changed is not known.";

/// A session is marked as running only once the state before its turn is
/// saved. Until then its window is trusted for this long.
const STARTING: Duration = Duration::from_secs(10);

/// Watches turns and answers what they changed. Clones share everything.
#[derive(Clone)]
pub struct Turns(Arc<Inner>);

struct Inner {
    git: Git,
    store: Store,
    bus: Bus,
    life: Life,
    windows: Mutex<Vec<Window>>,
}

struct Window {
    turn: Arc<Marker>,
    root: PathBuf,
    start: Start,
    /// The agent may be working.
    open: bool,
    /// Turns whose window overlapped this one.
    beside: Vec<Arc<Marker>>,
}

/// A turn as its neighbours know it.
struct Marker {
    session: SessionId,
    id: Arc<str>,
    since: Instant,
    /// It certainly took place. Of some prompts nothing is heard again, because
    /// the agent refused them.
    ended: AtomicBool,
}

#[derive(Clone)]
enum Start {
    Pending,
    Saved(Before),
    Late,
    Failed(String),
}

impl Turns {
    /// Also settles turns that an earlier engine did not see the end of.
    pub async fn start(git: Git, store: Store, bus: Bus, life: Life) -> Result<Self> {
        let cut_off = store.read(record::cut_off).await?;
        let turns = Self(Arc::new(Inner { git, store, bus, life, windows: Mutex::default() }));
        for (session, id, before) in cut_off {
            let start =
                if before.tree.is_some() { Start::Saved(before.clone()) } else { Start::Late };
            let turn = turns.0.open(session, id.into(), before.root, start);
            turn.ended.store(true, Ordering::Release);
            turns.0.agent_may_start(&turn);
            let inner = turns.0.clone();
            turns.0.life.spawn(async move { inner.finish(turn, None, true).await });
        }
        Ok(turns)
    }
}

impl TurnObserver for Turns {
    fn before(&self, turn: TurnRef) -> Later<'_, ()> {
        Box::pin(async move {
            // Not in a repository: there is nothing to compare, now or later.
            let Ok(worktree) = self.0.git.worktree(&turn.cwd).await else { return };
            let root = worktree.root().to_owned();
            let marker = self.0.open(turn.session, turn.id, root, Start::Pending);
            let _starts = OnDrop(|| self.0.agent_may_start(&marker));
            // It goes on when nobody waits any more. Git then has seen the
            // files, and the next turn's scan is in time.
            let (inner, turn) = (self.0.clone(), marker.clone());
            let saving = self.0.life.spawn(async move { inner.save(&turn, &worktree).await });
            let _ = saving.await;
        })
    }

    fn after(&self, turn: TurnRef, end: TurnEnd) -> Later<'_, ()> {
        Box::pin(async move {
            let marker = match self.0.marker(turn.session, &turn.id) {
                Some(marker) => marker,
                None => {
                    let Ok(worktree) = self.0.git.worktree(&turn.cwd).await else { return };
                    let root = worktree.root().to_owned();
                    self.0.open(turn.session, turn.id, root, Start::Late)
                }
            };
            marker.ended.store(true, Ordering::Release);
            let inner = self.0.clone();
            let item = end.item;
            // Not lost if it takes longer than the caller waits.
            let work = async move { inner.finish(marker, item, false).await };
            let _ = self.0.life.spawn(work).await;
        })
    }
}

struct OnDrop<F: Fn()>(F);
impl<F: Fn()> Drop for OnDrop<F> {
    fn drop(&mut self) {
        (self.0)();
    }
}

impl Inner {
    fn open(&self, session: SessionId, id: Arc<str>, root: PathBuf, start: Start) -> Arc<Marker> {
        let since = Instant::now();
        let turn = Arc::new(Marker { session, id, since, ended: AtomicBool::new(false) });
        let mut windows = self.windows.lock();
        // A conversation has one turn at a time. What is left of an earlier one
        // was a prompt that never reached the agent.
        windows.retain(|window| {
            window.turn.session != session || window.turn.ended.load(Ordering::Acquire)
        });
        let window = Window { turn: turn.clone(), root, start, open: false, beside: Vec::new() };
        windows.push(window);
        turn
    }

    fn marker(&self, session: SessionId, id: &str) -> Option<Arc<Marker>> {
        let windows = self.windows.lock();
        let mut turns = windows.iter().map(|window| &window.turn);
        turns.find(|turn| turn.session == session && *turn.id == *id).cloned()
    }

    async fn save(&self, turn: &Arc<Marker>, worktree: &Worktree) {
        let root = worktree.root().to_owned();
        let nothing = Before { root, tree: None, head: None, merging: false, skipped: Vec::new() };
        let (start, before) = match worktree.local_snapshot().await {
            Ok(snapshot) => {
                let before = Before {
                    tree: Some(snapshot.tree),
                    head: snapshot.status.head.commit,
                    merging: snapshot.status.operation == Some(Operation::Merge),
                    skipped: snapshot.skipped.iter().map(ToString::to_string).collect(),
                    ..nothing.clone()
                };
                (Start::Saved(before.clone()), before)
            }
            Err(error) => {
                tracing::warn!(?error, "the checkout was not saved before a turn");
                (
                    Start::Failed(format!("What this turn changed is not known. {error}")),
                    nothing.clone(),
                )
            }
        };
        let in_time = {
            let mut windows = self.windows.lock();
            let mut windows = windows.iter_mut();
            let Some(window) = windows.find(|window| Arc::ptr_eq(&window.turn, turn)) else {
                return;
            };
            if !window.open {
                window.start = start;
            }
            !window.open
        };
        let (session, id) = (turn.session, turn.id.clone());
        let before = if in_time { before } else { nothing };
        let written = self.store.write(move |db| {
            record::forget_others(db, session)?;
            record::begin(db, session, &id, &before)
        });
        if let Err(error) = written.await {
            tracing::warn!(?error, "the start of a turn was not recorded");
        }
    }

    /// From here on, what is not saved yet is not from before the turn.
    fn agent_may_start(&self, turn: &Arc<Marker>) {
        let mut windows = self.windows.lock();
        let Some(at) = windows.iter().position(|window| Arc::ptr_eq(&window.turn, turn)) else {
            return;
        };
        let root = windows[at].root.clone();
        let mut beside = Vec::new();
        for (other, window) in windows.iter_mut().enumerate() {
            if other != at && window.open && window.root == root {
                window.beside.push(turn.clone());
                beside.push(window.turn.clone());
            }
        }
        let window = &mut windows[at];
        window.open = true;
        window.beside.extend(beside);
        if matches!(window.start, Start::Pending) {
            window.start = Start::Late;
        }
    }

    /// Nothing that happens from now on is seen by this turn.
    fn close(&self, turn: &Arc<Marker>) -> Vec<Arc<Marker>> {
        let mut windows = self.windows.lock();
        let at = windows.iter().position(|window| Arc::ptr_eq(&window.turn, turn));
        at.map(|at| windows.swap_remove(at).beside).unwrap_or_default()
    }

    async fn finish(&self, turn: Arc<Marker>, item: Option<ItemId>, cut_off: bool) {
        let finding = self.look(&turn, cut_off).await.unwrap_or_else(|error| {
            tracing::warn!(?error, "the changes of a turn were not compared");
            let notice = format!("What this turn changed is not known. {error}");
            Finding { notice: Some(notice), ..Finding::default() }
        });
        self.close(&turn);
        let (session, id) = (turn.session, turn.id.clone());
        let saved = async {
            let packed = tokio::task::spawn_blocking(move || finding.pack());
            let packed = packed.await.map_err(|error| {
                Error::internal("The changes could not be saved.").source_error(error)
            })??;
            let write = move |db: &store::Transaction<'_>| {
                record::finish(db, session, &id, item.as_deref(), &packed)
            };
            self.store.write(write).await
        };
        match saved.await {
            Ok(()) => self.bus.publish(Topic::Changes(session)),
            Err(error) => tracing::warn!(?error, "the changes of a turn were not saved"),
        }
    }

    async fn look(&self, turn: &Arc<Marker>, cut_off: bool) -> Result<Finding> {
        let _closed = OnDrop(|| drop(self.close(turn)));
        let window = {
            let windows = self.windows.lock();
            let window = windows.iter().find(|window| Arc::ptr_eq(&window.turn, turn));
            window.map(|window| (window.root.clone(), window.start.clone()))
        };
        let Some((root, start)) = window else {
            return Err(Error::internal("The record of its beginning is gone."));
        };
        let unknown = |notice: String| Finding { notice: Some(notice), ..Finding::default() };
        let before = match start {
            Start::Saved(before) => before,
            Start::Failed(why) => return Ok(unknown(why)),
            Start::Late if cut_off => return Ok(unknown(CUT_OFF_LATE.into())),
            Start::Pending | Start::Late => return Ok(unknown(LATE.into())),
        };
        let worktree = self.git.worktree(&root).await?.background();
        let after = worktree.local_snapshot().await?;
        let beside = self.close(turn);
        let mut finding = net::compare(&worktree, &before, &after).await?;
        if finding.files.is_some() && !finding.is_empty() {
            finding.shared = self.were_there(beside).await?;
            finding.notice = join(cut_off.then(|| CUT_OFF.to_owned()), finding.notice);
        }
        Ok(finding)
    }

    /// Whether any of these turns took place.
    async fn were_there(&self, turns: Vec<Arc<Marker>>) -> Result<bool> {
        let certain = |turn: &Arc<Marker>| {
            turn.ended.load(Ordering::Acquire) || turn.since.elapsed() < STARTING
        };
        if turns.is_empty() || turns.iter().any(certain) {
            return Ok(!turns.is_empty());
        }
        let sessions: Vec<_> = turns.iter().map(|turn| turn.session).collect();
        self.store.read(move |db| record::any_running(db, &sessions)).await
    }
}
