use crate::{Hooks, actions::Phases, branches::Freshness, summary::Follows};
use base::{Bus, Error, Life, Result, TaskId, TaskResource, Topic};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use std::{
    path::PathBuf,
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};
use store::Store;
use tokio::sync::{OnceCell, OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock, watch};

/// The service. Clones share it.
#[derive(Clone)]
pub struct Work(pub(crate) Arc<Inner>);

pub struct Options {
    pub store: Store,
    pub bus: Bus,
    pub life: Life,
    pub git: git::Git,
    /// Private application data. Checkouts go here when the folder next to
    /// their repository cannot be written.
    pub data: PathBuf,
    pub limits: Limits,
}

/// In one place so that tests and the server can choose.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Checkouts per repository before a person has to agree to more. Each one
    /// takes as much disk as the repository's files.
    pub checkouts: usize,
    /// A branch fetched this recently is current enough to start from.
    pub fresh: Duration,
    /// How long a commit or push that still runs may delay closing a task.
    pub git_action: Duration,
    /// How long something running in a checkout may take to stop.
    pub stop: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            checkouts: 32,
            fresh: Duration::from_secs(30),
            git_action: Duration::from_secs(5),
            stop: Duration::from_secs(60),
        }
    }
}

pub(crate) struct Inner {
    pub store: Store,
    pub bus: Bus,
    pub life: Life,
    pub git: git::Git,
    pub data: PathBuf,
    pub limits: Limits,
    hooks: OnceLock<Hooks>,
    turns: Mutex<FxHashMap<TaskId, Weak<Turn>>>,
    pub fresh: Freshness,
    pub follows: Follows,
    pub phases: Phases,
    /// First new allocation must wait for the same recovery as startup.
    pub recovered_allocations: OnceCell<()>,
    #[cfg(test)]
    pub stops: crate::tests::Stops,
}

/// Who may work on one task's checkout. Preparing and finishing are alone;
/// Git actions of a person or an agent share it.
pub(crate) struct Turn {
    gate: Arc<RwLock<()>>,
    pub candidates: Arc<tokio::sync::Mutex<()>>,
    /// How many are waiting to finish the task. Preparing gives way to them.
    pub called_off: watch::Sender<usize>,
}

/// Keeps the turn known for as long as it is held: whoever comes next has to
/// meet this one and not a new one.
pub(crate) struct Held<G> {
    _guard: G,
    _turn: Arc<Turn>,
}
pub(crate) type Alone = Held<OwnedRwLockWriteGuard<()>>;
pub(crate) type Shared = Held<OwnedRwLockReadGuard<()>>;

impl Turn {
    pub async fn alone(self: Arc<Self>) -> Alone {
        Held { _guard: self.gate.clone().write_owned().await, _turn: self }
    }
    /// `None` while the task is prepared or finished.
    pub fn share(self: Arc<Self>) -> Option<Shared> {
        let guard = self.gate.clone().try_read_owned().ok()?;
        Some(Held { _guard: guard, _turn: self })
    }
}

impl Work {
    pub fn new(options: Options) -> Self {
        Self(Arc::new(Inner {
            store: options.store,
            bus: options.bus,
            life: options.life.child(),
            git: options.git,
            data: options.data,
            limits: options.limits,
            hooks: OnceLock::new(),
            turns: Mutex::default(),
            fresh: Freshness::default(),
            follows: Follows::default(),
            phases: Phases::default(),
            recovered_allocations: OnceCell::new(),
            #[cfg(test)]
            stops: crate::tests::Stops::default(),
        }))
    }

    /// Continue what an earlier run was in the middle of, and everything
    /// accepted from now on. Returns at once. Until this is called tasks are
    /// accepted but not prepared, because nobody would stop what runs in them.
    pub fn start(&self, hooks: Hooks) {
        if self.0.hooks.set(hooks).is_ok() {
            let work = self.clone();
            self.0.life.spawn(async move { work.recover().await });
        }
    }

    /// End everything in progress. What was not done continues at the next start.
    pub async fn close(&self, limit: Duration) -> bool {
        self.0.life.close(limit).await
    }

    /// Run something that has to come to an end even if whoever asked for it
    /// goes away: a reply is lost more easily than a task.
    pub(crate) async fn detached<T, F>(&self, work: F) -> Result<T>
    where
        T: Send + 'static,
        F: Future<Output = Result<T>> + Send + 'static,
    {
        match self.0.life.spawn(work).await {
            Ok(Some(outcome)) => outcome,
            Ok(None) => Err(Error::unavailable("Elevenex is closing.").code("closing")),
            Err(error) => {
                Err(Error::internal("The operation stopped unexpectedly.").source_error(error))
            }
        }
    }
}

impl Inner {
    pub fn hooks(&self) -> Option<&Hooks> {
        self.hooks.get()
    }
    pub fn resources(&self) -> &[Arc<dyn TaskResource>] {
        self.hooks.get().map_or(&[], |hooks| &hooks.resources)
    }

    pub fn turn(&self, task: TaskId) -> Arc<Turn> {
        let mut turns = self.turns.lock();
        if let Some(turn) = turns.get(&task).and_then(Weak::upgrade) {
            return turn;
        }
        turns.retain(|_, turn| turn.strong_count() > 0);
        let turn = Arc::new(Turn {
            gate: Arc::default(),
            candidates: Arc::default(),
            called_off: watch::Sender::new(0),
        });
        turns.insert(task, Arc::downgrade(&turn));
        turn
    }

    /// Tell everybody who shows this task to look at it again.
    pub fn announce(&self, task: TaskId) {
        self.bus.publish(Topic::Task(task));
    }

    /// Where a test can stop the engine as a crash would.
    #[cfg(test)]
    pub async fn reach(&self, point: &'static str) {
        self.stops.reach(point).await;
    }
    #[cfg(not(test))]
    #[expect(clippy::unused_async, reason = "the same call in tests waits")]
    pub async fn reach(&self, _point: &'static str) {}
}
