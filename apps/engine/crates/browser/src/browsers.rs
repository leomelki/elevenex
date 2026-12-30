//! Which browser a task has, and who may do what in it.

use crate::{
    Program,
    desk::{Desk, Taker},
    host::Host,
    outcome::{Outcome, Place},
    process::{Asking, Listener, Order, Process, crashed},
    requests::{Asked, Request, Requests},
    view::{Packets, Ports, PortsFeed, Viewer},
};
use base::{Bus, Error, Kind, Life, ResourceKind, Result, SessionId, TaskId, TaskResource, Topic};
use parking_lot::Mutex;
use proc::Environments;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::value::RawValue;
use std::{
    path::PathBuf,
    pin::Pin,
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::time::Instant;

pub type Later<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// What browsers need to know of the rest of the engine.
pub trait World: Send + Sync + 'static {
    /// The task of an open conversation, if work can be done in both.
    fn task_of(&self, session: SessionId) -> Later<'_, Result<TaskId>>;
    /// Fails, for a person to read, unless work can be done in the task.
    /// [`Kind::NotFound`] if there is no such task and never will be.
    fn is_open(&self, task: TaskId) -> Later<'_, Result<()>>;
    /// Where programs of the task listen. `Topic::Terminals` tells of changes.
    fn ports(&self, task: TaskId) -> Later<'_, Vec<u16>>;
}

pub struct Options {
    pub life: Life,
    pub bus: Bus,
    pub environments: Environments,
    pub world: Arc<dyn World>,
    /// Profiles, tabs and a downloaded Chromium. For one engine only.
    pub data: PathBuf,
    /// `None` if this installation has none: then only desktops have browsers.
    pub program: Option<Program>,
    /// Loopback ports of the engine. No page may reach them.
    pub own_ports: Vec<u16>,
    pub limits: Limits,
}

#[derive(Clone, Debug)]
pub struct Limits {
    /// The host is kept for this long without a browser.
    pub idle: Duration,
    /// Chromium may have to be downloaded before the first code runs.
    pub start: Duration,
    /// Code has a deadline of its own. How much later its end is known.
    pub grace: Duration,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            idle: Duration::from_secs(60),
            start: Duration::from_secs(240),
            grace: Duration::from_secs(5),
        }
    }
}

/// Cheap to clone.
#[derive(Clone)]
pub struct Browsers(Arc<Inner>);

pub(crate) struct Inner {
    host: Host,
    world: Arc<dyn World>,
    bus: Bus,
    life: Life,
    limits: Limits,
    pub requests: Requests,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    /// Desktops with the browser of a task open, the latest last.
    desks: Vec<Arc<Taker>>,
    /// Who looks at a browser in the background.
    viewers: FxHashMap<TaskId, Arc<Packets>>,
    /// Tasks that are being closed, or are.
    closed: FxHashSet<TaskId>,
    /// Where the pages of a conversation are, and what its code remembers.
    pins: FxHashMap<SessionId, Whereabouts>,
    /// Conversations whose code runs.
    busy: FxHashSet<SessionId>,
}

#[derive(Clone, PartialEq, Eq)]
struct Whereabouts {
    task: TaskId,
    /// The name of a desktop's browser, or the one in the background.
    desk: Option<String>,
}

fn closed() -> Error {
    Error::conflict("This task is closed, and its browser with it.").code("browser-closed")
}

impl State {
    fn desk(&self, task: TaskId, name: Option<&str>) -> Option<Arc<Taker>> {
        let fits =
            |desk: &&Arc<Taker>| desk.task == task && name.is_none_or(|name| desk.name == name);
        self.desks.iter().rev().find(fits).cloned()
    }
}

impl Browsers {
    pub fn new(options: Options) -> Self {
        let Options { life, bus, environments, world, data, program, own_ports, limits } = options;
        let life = life.child();
        Self(Arc::new_cyclic(|inner| Inner {
            host: Host {
                program,
                data,
                own_ports,
                environments,
                listener: Arc::new(Ears(inner.clone())),
                life: life.clone(),
                idle: limits.idle,
                current: Mutex::default(),
                starting: tokio::sync::Mutex::default(),
            },
            world,
            bus,
            life,
            limits,
            requests: Requests::default(),
            state: Mutex::default(),
        }))
    }

    /// Close every browser and end the host. False if `limit` passed first.
    pub async fn close(&self, limit: Duration) -> bool {
        self.0.life.close(limit).await
    }

    /// Run JavaScript with Playwright in the browser of the caller's task.
    /// Dropping the future stops the code.
    ///
    /// An error means that the code did not run or that nobody knows. Code that
    /// failed by itself is an [`Outcome`] with a failure.
    pub async fn run(&self, caller: SessionId, code: &str, time: Duration) -> Result<Outcome> {
        let inner = &self.0;
        let task = inner.world.task_of(caller).await?;
        let _turn = Turn::take(inner, caller)?;
        let grace = inner.limits.grace;
        let (place, reply) = match inner.choose(task, caller)? {
            Some(desk) => (Place::Desktop, desk.run(caller, code, time, grace).await),
            None => {
                let timeout_ms = u64::try_from(time.as_millis()).unwrap_or(u64::MAX);
                let order = || Order::Run { task, session: caller, code, timeout_ms };
                let asking = inner.ask_host(task, order).await?;
                (Place::Background, asking.answer_within(inner.limits.start, time + grace).await)
            }
        };
        let watched = place == Place::Desktop || self.is_watched(task);
        let outcome = Outcome::read(place, watched, &reply?)?;
        inner.requests.heard(task, place, outcome.requests.clone());
        Ok(outcome)
    }

    /// Stop the caller's code and forget what it kept. Its pages stay open. The
    /// next code may run in another browser, if a desktop has one by then.
    pub async fn reset(&self, caller: SessionId) -> Result<()> {
        let inner = &self.0;
        let task = inner.world.task_of(caller).await?;
        let pin = inner.state.lock().pins.remove(&caller).filter(|pin| pin.task == task);
        let limit = Duration::from_secs(10);
        match pin {
            // Nothing of it is left.
            None => Ok(()),
            Some(Whereabouts { desk: Some(name), .. }) => {
                let desk = inner.state.lock().desk(task, Some(&name));
                match desk {
                    Some(desk) => desk.reset(caller, limit).await.map(drop),
                    None => Ok(()),
                }
            }
            Some(Whereabouts { desk: None, .. }) => {
                if !inner.host.running().is_some_and(|process| process.is_open(task)) {
                    return Ok(());
                }
                let order = || Order::Reset { task, session: caller };
                let asking = inner.ask_host(task, order).await?;
                asking.answer_within(limit, limit).await.map(drop)
            }
        }
    }

    /// Until a person has answered what the caller asked for, or `limit` has
    /// passed: then the request is still pending.
    pub async fn wait(&self, caller: SessionId, request: &str, limit: Duration) -> Result<Asked> {
        self.0.world.task_of(caller).await?;
        self.0.requests.wait(caller, request, limit).await
    }

    /// Whether somebody can see what happens in the background.
    pub fn is_watched(&self, task: TaskId) -> bool {
        self.0.state.lock().viewers.get(&task).is_some_and(|viewer| !viewer.ended())
    }

    /// A desktop has opened the browser of a task and takes jobs for it.
    /// `name` is the same when it comes back.
    pub async fn desk(&self, task: TaskId, name: String) -> Result<Desk> {
        let inner = &self.0;
        inner.world.is_open(task).await?;
        let ports = PortsFeed::new(task, inner.ports(), &inner.bus).await;
        let desk = Desk::new(task, name, ports, inner.clone());
        let taker = desk.taker();
        let before = {
            let mut state = inner.state.lock();
            if state.closed.contains(&task) {
                return Err(closed());
            }
            let before = state.desk(task, Some(&taker.name));
            state.desks.push(taker.clone());
            before
        };
        // Its connection was lost, only nobody has noticed yet.
        if let Some(before) = before {
            before.close();
        }
        Ok(desk)
    }

    /// What the background browser of a task shows. Its tabs are read, but no
    /// Chromium is started for that.
    pub async fn state(&self, task: TaskId) -> Result<Box<RawValue>> {
        let inner = &self.0;
        inner.world.is_open(task).await?;
        let ports = inner.world.ports(task).await;
        let asking = inner.ask_host(task, || Order::State { task, ports: &ports }).await?;
        asking.answer().await
    }

    /// Look at the background browser of a task. Whoever did so before no
    /// longer does.
    pub async fn view(&self, task: TaskId) -> Result<Viewer> {
        let inner = &self.0;
        inner.world.is_open(task).await?;
        let ports = PortsFeed::new(task, inner.ports(), &inner.bus).await;
        for _ in 0..TRIES {
            let process = inner.host.process().await?;
            let (packets, incoming) = Packets::new();
            let (number, asking) = {
                let mut state = inner.state.lock();
                if state.closed.contains(&task) {
                    return Err(closed());
                }
                let viewed = process.view(task, ports.known(), packets.clone())?;
                let Some(viewed) = viewed else { continue };
                state.viewers.retain(|_, viewer| !viewer.ended());
                if let Some(before) = state.viewers.insert(task, packets.clone()) {
                    before.take();
                }
                viewed
            };
            // From here on, dropping it tells the host.
            let viewer = Viewer::new(task, number, process, packets, incoming, ports);
            asking.answer().await?;
            return Ok(viewer);
        }
        Err(crashed())
    }

    /// Delete what browsers kept for tasks that no longer exist.
    pub async fn collect(&self) -> Result<()> {
        let Ok(mut folders) = tokio::fs::read_dir(self.0.host.data.join("tasks")).await else {
            return Ok(());
        };
        while let Some(folder) = folders.next_entry().await? {
            let name = folder.file_name();
            let Some(task) = name.to_str().and_then(|name| name.parse().ok()) else { continue };
            let open = self.0.world.is_open(task).await;
            if open.is_err_and(|error| error.kind() == Kind::NotFound) {
                tokio::fs::remove_dir_all(folder.path()).await?;
            }
        }
        Ok(())
    }

    /// Until the task can have no browser any more, or `limit` has passed. For
    /// a desktop that keeps pages of tasks nobody looks at.
    pub async fn until_closed(&self, task: TaskId, limit: Duration) -> Result<bool> {
        let inner = &self.0;
        let end = Instant::now() + limit;
        let mut changes = inner.bus.subscribe();
        loop {
            match inner.world.is_open(task).await {
                Err(error) if matches!(error.kind(), Kind::NotFound | Kind::Conflict) => {
                    return Ok(true);
                }
                open => open?,
            }
            let wanted = |topic| topic == Topic::Task(task) || topic == Topic::Projects;
            tokio::select! {
                _ = changes.wait(wanted) => {}
                () = tokio::time::sleep_until(end) => return Ok(false),
            }
        }
    }
}

/// Starting a host again and again is not what makes one work.
const TRIES: usize = 3;

impl Inner {
    /// Where code of a conversation runs: where its pages are, or else in front
    /// of the person, or else in the background.
    fn choose(&self, task: TaskId, session: SessionId) -> Result<Option<Arc<Taker>>> {
        let in_background = self.host.running().is_some_and(|process| process.is_open(task));
        let mut state = self.state.lock();
        if state.closed.contains(&task) {
            return Err(closed());
        }
        let pin = state.pins.get(&session).filter(|pin| pin.task == task).cloned();
        match pin {
            Some(Whereabouts { desk: Some(name), .. }) => {
                let desk = state.desk(task, Some(&name));
                if desk.is_none() {
                    // Said once. Whoever goes on after that knows.
                    state.pins.remove(&session);
                    return Err(Error::conflict("Your pages are in the browser on the user's desktop, and that is not open now: the user may be looking at another task. Nothing was run. Ask the user to open this task's browser, or run the code again to continue in a new browser in the background.")
                        .code("browser-away"));
                }
                Ok(desk)
            }
            Some(Whereabouts { desk: None, .. }) if in_background => Ok(None),
            _ => {
                let desk = state.desk(task, None);
                let name = desk.as_ref().map(|desk| desk.name.clone());
                state.pins.insert(session, Whereabouts { task, desk: name });
                Ok(desk)
            }
        }
    }

    /// Nothing reaches the host for a task that is being closed.
    async fn ask_host<'a>(&self, task: TaskId, order: impl Fn() -> Order<'a>) -> Result<Asking> {
        for _ in 0..TRIES {
            let process = self.host.process().await?;
            let state = self.state.lock();
            if state.closed.contains(&task) {
                return Err(closed());
            }
            if let Some(asking) = process.ask(order())? {
                return Ok(asking);
            }
        }
        Err(crashed())
    }

    fn ports(&self) -> Ports {
        let world = self.world.clone();
        Arc::new(move |task| {
            let world = world.clone();
            Box::pin(async move { world.ports(task).await })
        })
    }

    pub fn desk_left(&self, taker: &Arc<Taker>) {
        self.state.lock().desks.retain(|desk| !Arc::ptr_eq(desk, taker));
    }
}

/// One script at a time for each conversation: they share what they remember.
struct Turn<'a> {
    inner: &'a Inner,
    session: SessionId,
}
impl<'a> Turn<'a> {
    fn take(inner: &'a Inner, session: SessionId) -> Result<Self> {
        if !inner.state.lock().busy.insert(session) {
            return Err(Error::conflict("Your earlier browser code is still running. Wait for it, or stop it with browser_reset.")
                .code("browser-busy"));
        }
        Ok(Self { inner, session })
    }
}
impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.inner.state.lock().busy.remove(&self.session);
    }
}

struct Ears(Weak<Inner>);

impl Listener for Ears {
    fn requests(&self, task: TaskId, requests: Vec<Request>) {
        if let Some(inner) = self.0.upgrade() {
            inner.requests.heard(task, Place::Background, requests);
        }
    }
    fn closed(&self, task: TaskId) {
        if let Some(inner) = self.0.upgrade() {
            inner.requests.closed(task, Place::Background);
        }
    }
    fn ask(&self, process: &Process, ask: u64, task: TaskId, session: SessionId) {
        let Some(inner) = self.0.upgrade() else { return };
        let (world, process) = (inner.world.clone(), process.clone());
        inner.life.spawn(async move {
            let open = world.task_of(session).await.is_ok_and(|of| of == task);
            process.tell(Order::Answer { ask, open });
        });
    }
}

impl TaskResource for Browsers {
    fn kind(&self) -> ResourceKind {
        ResourceKind::Browser
    }

    fn running(&self, task: TaskId) -> usize {
        let inner = &self.0;
        let hosted = inner.host.running().is_some_and(|process| process.is_open(task));
        let working =
            inner.state.lock().desks.iter().any(|desk| desk.task == task && desk.is_busy());
        usize::from(hosted || working)
    }

    fn stop(&self, task: TaskId) -> Pin<Box<dyn Future<Output = Result<()>> + Send + '_>> {
        Box::pin(async move {
            let inner = &self.0;
            let (desks, viewer) = {
                let mut state = inner.state.lock();
                state.closed.insert(task);
                state.pins.retain(|_, pin| pin.task != task);
                let ours = |desk: &mut Arc<Taker>| desk.task == task;
                (state.desks.extract_if(.., ours).collect::<Vec<_>>(), state.viewers.remove(&task))
            };
            desks.iter().for_each(|desk| desk.close());
            if let Some(viewer) = viewer {
                viewer.end();
            }
            for place in [Place::Desktop, Place::Background] {
                inner.requests.closed(task, place);
            }
            let Some(process) = inner.host.current.lock().clone() else { return Ok(()) };
            match process.ask(Order::Close { task })? {
                Some(asking) => match asking.answer().await {
                    Err(error) if error.has_code("browser-crashed") => {
                        process.until_gone().await;
                        Ok(())
                    }
                    reply => reply.map(drop),
                },
                None => {
                    process.until_gone().await;
                    Ok(())
                }
            }
        })
    }

    fn resume(&self, task: TaskId) {
        self.0.state.lock().closed.remove(&task);
    }
}
