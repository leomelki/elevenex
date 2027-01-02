//! What all conversations share: services, the actors that are alive, and the
//! few facts about them that lists need without asking.

use crate::{
    Guidance, Limits, Live, Place, TurnObserver, Workplace,
    actor::{Actor, Command, Reply},
    choice::{Presets, USED, Used, UsedSettings},
    images::Images,
    row::Pulse,
    tail::Tail,
    view::Published,
};
use base::{Bus, Error, Life, Result, SessionId, TaskId, Topic};
use harness::{ContextUsage, Harness, PlanUsage};
use parking_lot::Mutex;
use rustc_hash::{FxHashMap, FxHashSet};
use std::sync::Arc;
use store::{Setting, Store};
use tokio::sync::{Semaphore, mpsc, oneshot, watch};

pub(crate) struct Hub {
    pub store: Store,
    pub bus: Bus,
    pub life: Life,
    pub harnesses: Vec<Arc<dyn Harness>>,
    pub workplace: Arc<dyn Workplace>,
    pub observer: Option<Arc<dyn TurnObserver>>,
    pub images: Images,
    pub mcp_url: Option<String>,
    pub guidance: Guidance,
    pub limits: Limits,
    /// Permits to start an agent. Starting is what makes a machine stutter.
    pub starting: Semaphore,
    pub titles: Semaphore,
    /// SHA-256 of the current run's live agent tokens.
    pub tokens: Mutex<FxHashMap<String, SessionId>>,
    /// `(caller, child)` pairs with a call waiting for that child, which will
    /// return its news. No message is sent meanwhile.
    pub waits: Mutex<FxHashMap<(SessionId, SessionId), usize>>,
    /// Conversations whose delegated work is being cancelled.
    pub cancelling: Mutex<FxHashSet<SessionId>>,
    registry: Mutex<Registry>,
    pulses: Mutex<FxHashMap<SessionId, Pulse>>,
    /// Agents with nothing to do, longest idle first.
    warm: Mutex<Vec<SessionId>>,
    usage: Mutex<Usage>,
    /// Counts changes that a call waiting for another conversation may want.
    stirred: watch::Sender<u64>,
    /// Which agents can answer, for a machine on which none was used before.
    able: crate::able::Able,
    /// Who wants to hear of conversations that came to rest.
    resting: Mutex<Option<mpsc::UnboundedSender<crate::Rest>>>,
    /// Who wants to hear of conversations that settled what they were given.
    settling: Mutex<Option<mpsc::UnboundedSender<SessionId>>>,
}

#[derive(Default)]
struct Registry {
    actors: FxHashMap<SessionId, Handle>,
    /// No actor may appear for these: they are being archived or deleted.
    closing: FxHashSet<SessionId>,
    /// No agent may work for these: their checkout is being released.
    tasks: FxHashSet<TaskId>,
    owners: FxHashMap<TaskId, Option<SessionId>>,
    ended: bool,
}

struct Handle {
    commands: mpsc::Sender<Command>,
    state: watch::Sender<Published>,
    tail: Arc<Tail>,
    /// Known once it has loaded.
    task: Option<TaskId>,
}

/// Outlives agents, so that a reopened conversation still shows it.
#[derive(Default)]
struct Usage {
    /// Subscriptions belong to the account, so to the harness.
    plans: FxHashMap<&'static str, Arc<PlanUsage>>,
    contexts: FxHashMap<SessionId, ContextUsage>,
}

impl Hub {
    pub fn new(options: crate::Options) -> Self {
        Self {
            images: Images::new(&options.data),
            starting: Semaphore::new(options.limits.starting.max(1)),
            titles: Semaphore::new(2),
            store: options.store,
            bus: options.bus,
            life: options.life,
            harnesses: options.harnesses,
            workplace: options.workplace,
            observer: options.observer,
            mcp_url: options.mcp_url,
            guidance: options.guidance,
            limits: options.limits,
            tokens: Mutex::default(),
            waits: Mutex::default(),
            cancelling: Mutex::default(),
            registry: Mutex::default(),
            pulses: Mutex::default(),
            warm: Mutex::default(),
            usage: Mutex::default(),
            stirred: watch::channel(0).0,
            able: Default::default(),
            resting: Mutex::default(),
            settling: Mutex::default(),
        }
    }

    pub fn harness(&self, id: &str) -> Result<&Arc<dyn Harness>> {
        self.harnesses.iter().find(|harness| harness.info().id == id).ok_or_else(|| {
            Error::unavailable("This agent is not available in this version of Elevenex.")
                .code("no-harness")
        })
    }
    pub fn harness_ids(&self) -> Vec<&'static str> {
        self.harnesses.iter().map(|harness| harness.info().id).collect()
    }

    pub async fn place(&self, task: TaskId) -> Result<Place> {
        self.check_task(task)?;
        self.workplace.place(task).await
    }

    // Actors. Every send happens under the registry lock and an actor retires
    // under the same lock, only with an empty mailbox. So no command is lost.

    pub async fn tell(self: &Arc<Self>, id: SessionId, mut command: Command) -> Result<()> {
        loop {
            let full = {
                let mut registry = self.registry.lock();
                let commands = self.actor(&mut registry, id)?.commands.clone();
                match commands.try_send(command) {
                    Ok(()) => return Ok(()),
                    Err(mpsc::error::TrySendError::Full(back)) => command = back,
                    Err(mpsc::error::TrySendError::Closed(back)) => {
                        // It panicked. The next one starts from the database.
                        registry.actors.remove(&id);
                        command = back;
                        continue;
                    }
                }
                commands
            };
            // Wait for room without a claim on it: the actor may retire.
            drop(full.reserve().await);
        }
    }

    pub async fn ask<T>(
        self: &Arc<Self>,
        id: SessionId,
        command: impl FnOnce(Reply<T>) -> Command,
    ) -> Result<T> {
        let (reply, answer) = oneshot::channel();
        self.tell(id, command(reply)).await?;
        answer.await.map_err(|_| Error::internal("The conversation stopped unexpectedly."))?
    }

    /// Send to an actor only if there is one, for news that is also on disk.
    pub fn nudge(&self, id: SessionId, command: Command) {
        if let Some(handle) = self.registry.lock().actors.get(&id) {
            // A full mailbox is being worked through and will look at the disk.
            let _ = handle.commands.try_send(command);
        }
    }

    /// Tell an actor, if there is one, what is already true on disk, and wait
    /// until it shows it.
    pub async fn inform(&self, id: SessionId, command: impl FnOnce(Reply<()>) -> Command) {
        let (reply, answer) = oneshot::channel();
        self.nudge(id, command(reply));
        // Without an actor the reply is dropped at once.
        drop(answer.await);
    }

    pub fn watch(self: &Arc<Self>, id: SessionId) -> Result<Live> {
        let mut registry = self.registry.lock();
        let handle = self.actor(&mut registry, id)?;
        Ok(Live { state: handle.state.subscribe(), tail: handle.tail.clone() })
    }

    fn actor<'a>(
        self: &Arc<Self>,
        registry: &'a mut Registry,
        id: SessionId,
    ) -> Result<&'a Handle> {
        if !registry.actors.contains_key(&id) {
            if registry.ended {
                return Err(Error::unavailable("Elevenex is shutting down."));
            }
            if registry.closing.contains(&id) {
                return Err(closing());
            }
            let (commands, mailbox) = mpsc::channel(128);
            let (state, tail) = (watch::channel(None).0, Arc::new(Tail::default()));
            let actor = Actor::live(self.clone(), id, mailbox, state.clone(), tail.clone());
            self.life.spawn_graceful(actor);
            registry.actors.insert(id, Handle { commands, state, tail, task: None });
        }
        registry.actors.get(&id).ok_or_else(closing)
    }

    /// An actor has loaded and says which task it belongs to.
    pub fn joined(&self, id: SessionId, task: TaskId) {
        if let Some(handle) = self.registry.lock().actors.get_mut(&id) {
            handle.task = Some(task);
        }
    }

    /// True if the actor may end: nobody is watching and nothing was sent.
    pub fn retire(&self, id: SessionId, mailbox: &mpsc::Receiver<Command>) -> bool {
        let mut registry = self.registry.lock();
        let Some(handle) = registry.actors.get(&id) else { return true };
        if handle.state.receiver_count() > 0 || !mailbox.is_empty() {
            return false;
        }
        registry.actors.remove(&id);
        true
    }

    /// The actor is ending whether or not someone still listens.
    pub fn forget(&self, id: SessionId, state: &watch::Sender<Published>) {
        let mut registry = self.registry.lock();
        // A successor may have taken its place.
        if registry.actors.get(&id).is_some_and(|handle| handle.state.same_channel(state)) {
            registry.actors.remove(&id);
        }
    }

    /// Let no actor appear for these, and return the ones that exist.
    pub fn close_sessions(&self, ids: &[SessionId]) -> Result<Vec<SessionId>> {
        let mut registry = self.registry.lock();
        if ids.iter().any(|id| registry.closing.contains(id)) {
            return Err(closing());
        }
        registry.closing.extend(ids);
        Ok(ids.iter().copied().filter(|id| registry.actors.contains_key(id)).collect())
    }
    pub fn reopen_sessions(&self, ids: &[SessionId]) {
        let mut registry = self.registry.lock();
        for id in ids {
            registry.closing.remove(id);
        }
    }

    /// Refuse work for a task. Returns the actors that belong to it.
    pub fn reserve(&self, task: TaskId, owner: Option<SessionId>) -> Vec<SessionId> {
        let mut registry = self.registry.lock();
        registry.owners.insert(task, owner);
        registry
            .actors
            .iter()
            .filter(|(id, h)| h.task == Some(task) && Some(**id) != owner)
            .map(|(id, _)| *id)
            .collect()
    }
    pub fn allows(&self, task: TaskId, id: SessionId) -> bool {
        self.registry.lock().owners.get(&task).is_none_or(|owner| *owner == Some(id))
    }

    pub fn close_task(&self, task: TaskId) -> Vec<SessionId> {
        let mut registry = self.registry.lock();
        registry.tasks.insert(task);
        // One that is still loading asks for the checkout later, in vain.
        let mine = registry.actors.iter().filter(|(_, handle)| handle.task == Some(task));
        mine.map(|(id, _)| *id).collect()
    }
    pub fn reopen_task(&self, task: TaskId) {
        self.registry.lock().tasks.remove(&task);
    }
    pub fn check_task(&self, task: TaskId) -> Result<()> {
        if self.registry.lock().tasks.contains(&task) {
            return Err(Error::conflict("This task is being closed.").code("task-closing"));
        }
        Ok(())
    }
    pub fn end(&self) {
        self.registry.lock().ended = true;
    }

    // Live status.

    /// Record what a conversation is doing and tell lists if it looks different.
    pub fn pulse(&self, id: SessionId, task: TaskId, pulse: Option<Pulse>, listed: bool) {
        let changed = {
            let mut pulses = self.pulses.lock();
            let before = pulses.remove(&id);
            let same = match (&before, &pulse) {
                (Some(before), Some(now)) => before.looks_like(now),
                (before, now) => before.is_none() && now.is_none(),
            };
            pulses.extend(pulse.map(|pulse| (id, pulse)));
            !same
        };
        if changed || listed {
            self.stir();
            self.listed(task, [id]);
        }
    }
    /// Tell lists that these rows changed, came or went. Whoever reads one also
    /// looks at its parent, which shows how its children are.
    pub fn listed(&self, task: TaskId, rows: impl IntoIterator<Item = SessionId>) {
        for id in rows {
            self.bus.publish(Topic::Session(task, id));
        }
    }
    /// Every conversation that is doing something, all tasks or one.
    pub fn pulses(&self, task: Option<TaskId>) -> FxHashMap<SessionId, Pulse> {
        let pulses = self.pulses.lock();
        let wanted = pulses.iter().filter(|(_, pulse)| task.is_none_or(|task| pulse.task == task));
        wanted.map(|(id, pulse)| (*id, pulse.clone())).collect()
    }

    // Waiting for other conversations.

    pub fn stir(&self) {
        self.stirred.send_modify(|count| *count += 1);
    }
    pub fn stirring(&self) -> watch::Receiver<u64> {
        self.stirred.subscribe()
    }
    /// Children whose news a waiting call of this conversation will return.
    pub fn waited_for(&self, caller: SessionId) -> FxHashSet<SessionId> {
        let waits = self.waits.lock();
        waits.keys().filter(|(by, _)| *by == caller).map(|(_, child)| *child).collect()
    }

    // Coming to rest.

    /// A turn ended well and nothing followed: no prompt, news, background work or decision.
    pub fn rested(&self, rest: crate::Rest) {
        if let Some(resting) = &*self.resting.lock() {
            // Nobody listens any more when the engine closes.
            let _ = resting.send(rest);
        }
    }
    pub fn resting(&self) -> mpsc::UnboundedReceiver<crate::Rest> {
        let (sender, receiver) = mpsc::unbounded_channel();
        *self.resting.lock() = Some(sender);
        receiver
    }

    /// Something that a conversation was given may be over. What lists show is up to date.
    pub fn settled(&self, id: SessionId) {
        if let Some(settling) = &*self.settling.lock() {
            let _ = settling.send(id);
        }
    }
    pub fn settling(&self) -> mpsc::UnboundedReceiver<SessionId> {
        let (sender, receiver) = mpsc::unbounded_channel();
        *self.settling.lock() = Some(sender);
        receiver
    }

    // Idle agents.

    /// An agent became idle. Returns one to close if there are too many.
    pub fn warm(&self, id: SessionId) -> Option<SessionId> {
        let mut warm = self.warm.lock();
        warm.retain(|other| *other != id);
        warm.push(id);
        (warm.len() > self.limits.warm).then(|| warm.remove(0))
    }
    pub fn cold(&self, id: SessionId) {
        self.warm.lock().retain(|other| *other != id);
    }
    /// Whether one more idle agent would push out another.
    pub fn warm_room(&self) -> bool {
        self.warm.lock().len() < self.limits.warm
    }

    // Usage and the last choice.

    pub fn plan_usage(&self, harness: &str) -> Option<Arc<PlanUsage>> {
        self.usage.lock().plans.get(harness).cloned()
    }
    pub fn set_plan_usage(&self, harness: &'static str, usage: Arc<PlanUsage>) {
        self.usage.lock().plans.insert(harness, usage);
    }
    pub fn context(&self, id: SessionId) -> Option<ContextUsage> {
        self.usage.lock().contexts.get(&id).copied()
    }
    pub fn set_context(&self, id: SessionId, usage: Option<ContextUsage>) {
        let contexts = &mut self.usage.lock().contexts;
        match usage {
            Some(usage) => contexts.insert(id, usage),
            None => contexts.remove(&id),
        };
    }

    /// A person sent something with these settings: offer them next time.
    pub fn remember(&self, harness: &str, settings: UsedSettings) {
        let (store, harness) = (self.store.clone(), harness.to_owned());
        self.life.spawn(async move {
            let current: Setting<Used> = store.setting(USED).await?;
            let mut used = current.value.clone();
            used.harness = Some(harness.clone());
            used.settings.insert(harness, settings);
            if used != current.value {
                store.write(move |db| Setting::save(db, USED, &used, None)).await?;
            }
            Ok::<_, Error>(())
        });
    }

    /// What a new conversation starts with.
    pub async fn start_with(&self, harness: Option<&str>) -> Result<crate::choice::Start> {
        if let Some(harness) = harness {
            self.harness(harness)?;
        }
        let presets: Setting<Presets> = self.store.setting(crate::choice::PRESETS).await?;
        let used: Setting<Used> = self.store.setting(USED).await?;
        let mut known = self.harness_ids();
        let chosen = harness.is_some() || presets.value.is_chosen(&used.value, &known);
        if !chosen && let Some(able) = self.able.first(&self.life, &self.harnesses).await {
            // In front of the others, one of which may be signed out.
            known.retain(|id| *id != able);
            known.insert(0, able);
        }
        Ok(presets.value.start(&used.value, harness, &known))
    }
}

pub(crate) fn closing() -> Error {
    Error::conflict("This conversation is being closed.").code("session-closing")
}
