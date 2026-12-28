//! The one server process, who uses it, and who hears about what.
//!
//! A server handles any number of directories and conversations, and an idle
//! one takes hundreds of megabytes, so everything shares a single process. It
//! starts on demand and stops once nobody has used it for a while. What it
//! holds for a directory is dropped on the same terms, so that a finished
//! task's checkout can be reused or deleted.

use crate::{
    http::{EventStream, Failure, Http, Reply},
    model::*,
    rules::Rule,
    v1::V1,
    v2::V2,
};
use base::{Context, Error, Flight, Kind, Life, Result, hex_token};
use harness::Later;
use parking_lot::Mutex;
use proc::{Child, Environments, Lines, Spec, StderrTail};
use rustc_hash::FxHashMap;
use serde::Deserialize;
use std::{
    net::{Ipv4Addr, SocketAddr, TcpListener},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::{Notify, OnceCell, mpsc};

/// The first start after an update can take long while Windows scans it.
const START: Duration = Duration::from_secs(60);
/// Facts one conversation may fall behind by before it has to read instead.
const QUEUE: usize = 4096;

pub struct Hub {
    pub life: Life,
    environments: Environments,
    linger: Duration,
    state: Mutex<State>,
    starting: Flight<(), Arc<Server>>,
    /// Held while something is dropped, so that nobody starts using it then.
    door: tokio::sync::Mutex<()>,
}

#[derive(Default)]
struct State {
    server: Option<Arc<Server>>,
    places: FxHashMap<String, Place>,
}

struct Place {
    users: usize,
    known: Arc<Known>,
}

/// What a directory's configuration says. Read when first needed and forgotten
/// together with the directory.
#[derive(Default)]
pub struct Known {
    servers: OnceCell<Vec<String>>,
    models: OnceCell<Arc<Models>>,
}

/// Keeps the server and what it knows about a directory.
pub struct Lease {
    pub server: Arc<Server>,
    pub directory: String,
    known: Arc<Known>,
    place: Held,
}

struct Held {
    hub: Arc<Hub>,
    directory: String,
}

impl Hub {
    pub fn new(environments: Environments, life: &Life, linger: Duration) -> Arc<Self> {
        Arc::new(Self {
            life: life.child(),
            environments,
            linger,
            state: Mutex::default(),
            starting: Flight::new(),
            door: tokio::sync::Mutex::default(),
        })
    }

    pub async fn home(&self) -> PathBuf {
        self.environments.login().await.home().unwrap_or_else(std::env::temp_dir)
    }

    pub async fn lease(self: &Arc<Self>, directory: &Path) -> Result<Lease> {
        let directory = directory.to_string_lossy().into_owned();
        let place = {
            let _open = self.door.lock().await;
            let mut state = self.state.lock();
            let place = state.places.entry(directory.clone());
            let place = place.or_insert_with(|| Place { users: 0, known: Arc::default() });
            place.users += 1;
            (place.known.clone(), Held { hub: self.clone(), directory: directory.clone() })
        };
        let (known, held) = place;
        Ok(Lease { server: self.server().await?, directory, known, place: held })
    }

    async fn server(self: &Arc<Self>) -> Result<Arc<Server>> {
        if self.life.ended() {
            return Err(Error::unavailable("The engine is shutting down."));
        }
        if let Some(server) = self.state.lock().server.as_ref().filter(|server| !server.is_down()) {
            return Ok(server.clone());
        }
        let hub = self.clone();
        self.starting
            .run((), || async move {
                // Another start may have finished since the check above.
                let running = hub.state.lock().server.clone().filter(|server| !server.is_down());
                if let Some(server) = running {
                    return Ok(server);
                }
                let server = Server::start(&hub).await?;
                hub.state.lock().server = Some(server.clone());
                Ok(server)
            })
            .await
    }

    /// Drop what nobody came back for.
    async fn tidy(&self, directory: &str) {
        let _closed = self.door.lock().await;
        let (server, place, all) = {
            let mut state = self.state.lock();
            let unused = state.places.get(directory).is_some_and(|place| place.users == 0);
            if unused {
                state.places.remove(directory);
            }
            let all = state.places.is_empty();
            let server = if all { state.server.take() } else { state.server.clone() };
            (server, unused, all)
        };
        match server {
            Some(server) if all => server.stop().await,
            Some(server) if place => {
                if let Err(failure) = server.wire.release(directory).await {
                    tracing::debug!(?failure, "OpenCode kept a directory");
                }
            }
            _ => {}
        }
    }

    /// Read the configuration again, for example after signing in elsewhere.
    pub async fn forget(&self, lease: &Lease) -> Result<()> {
        lease.server.wire.release(&lease.directory).await?;
        if let Some(place) = self.state.lock().places.get_mut(&lease.directory) {
            place.known = Arc::default();
        }
        Ok(())
    }

    pub async fn close(&self) {
        let server = self.state.lock().server.take();
        if let Some(server) = server {
            server.stop().await;
        }
        self.life.close(Duration::from_secs(5)).await;
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        let unused = {
            let mut state = self.hub.state.lock();
            state.places.get_mut(&self.directory).is_some_and(|place| {
                place.users -= 1;
                place.users == 0
            })
        };
        if unused && !self.hub.life.ended() {
            let (hub, directory) = (self.hub.clone(), std::mem::take(&mut self.directory));
            self.hub.life.spawn(async move {
                tokio::time::sleep(hub.linger).await;
                hub.tidy(&directory).await;
            });
        }
    }
}

/// A session that must not outlive the work it was made for. Dropping this
/// deletes it, also when the work was cancelled.
pub struct Scratch {
    hub: Arc<Hub>,
    server: Arc<Server>,
    id: Id,
    kept: bool,
}
impl Scratch {
    pub fn id(&self) -> &Id {
        &self.id
    }
    pub fn keep(mut self) {
        self.kept = true;
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        if self.kept {
            return;
        }
        let (server, id) = (self.server.clone(), self.id.clone());
        self.hub.life.spawn(async move {
            let _ = server.wire.abort(&id).await;
            if let Err(failure) = server.wire.remove(&id).await {
                tracing::warn!(?failure, "could not delete a temporary OpenCode session");
            }
        });
    }
}

impl Lease {
    /// Make a session with `request`, to be deleted unless it is kept.
    ///
    /// The request runs to its end even if the caller gives up. Otherwise the
    /// server could have made a session whose id nobody ever learned. A result
    /// nobody takes is dropped, and so deleted.
    async fn scratch<F>(&self, request: F) -> Result<Scratch>
    where
        F: for<'a> FnOnce(&'a dyn Wire) -> Later<'a, Reply<Id>> + Send + 'static,
    {
        let (hub, server) = (self.place.hub.clone(), self.server.clone());
        let life = hub.life.clone();
        let made = life.spawn_graceful(async move {
            let id = request(server.wire.as_ref()).await?;
            Ok::<_, Failure>(Scratch { hub, server, id, kept: false })
        });
        let made = made.await.context(Kind::Internal, "A conversation could not be created.")?;
        Ok(made?)
    }
    pub async fn create(&self, title: &'static str, rules: Vec<Rule>) -> Result<Scratch> {
        let directory = self.directory.clone();
        self.scratch(move |wire| {
            Box::pin(async move { wire.create(&directory, title, &rules).await })
        })
        .await
    }
    pub async fn fork(&self, id: String, before: Option<String>) -> Result<Scratch> {
        self.scratch(move |wire| Box::pin(async move { wire.fork(&id, before.as_deref()).await }))
            .await
    }
    pub fn life(&self) -> Life {
        self.place.hub.life.child()
    }
    pub fn wire(&self) -> &dyn Wire {
        self.server.wire.as_ref()
    }
    /// Names of the tool servers the person configured for this directory.
    pub async fn tool_servers(&self) -> Result<Vec<String>> {
        let read = || async { self.wire().tool_servers(&self.directory).await };
        Ok(self.known.servers.get_or_try_init(read).await?.clone())
    }
    pub async fn models(&self) -> Result<Arc<Models>> {
        let read = || async { self.wire().models(&self.directory).await.map(Arc::new) };
        Ok(self.known.models.get_or_try_init(read).await?.clone())
    }
}

pub struct Server {
    pub wire: Box<dyn Wire>,
    /// Ends when the process does.
    life: Life,
    fault: Mutex<Option<Error>>,
    routes: Mutex<Routes>,
}

#[derive(Default)]
struct Routes {
    /// Conversation by session, for the conversation's own session and those
    /// of its agents.
    owner: FxHashMap<Id, Id>,
    inboxes: FxHashMap<Id, Arc<Inbox>>,
}

struct Inbox {
    queue: mpsc::Sender<(Id, Fact)>,
    /// Facts were missed.
    gap: AtomicBool,
    /// The server forgot our tools.
    reset: AtomicBool,
    disturbed: Notify,
}

/// One conversation's view of the events. Ends its route when dropped.
pub struct Mail {
    server: Arc<Server>,
    root: Id,
    queue: mpsc::Receiver<(Id, Fact)>,
    inbox: Arc<Inbox>,
}

#[expect(clippy::large_enum_variant, reason = "handled one at a time and never stored")]
pub enum Delivery {
    Fact(Id, Fact),
    /// Facts were missed. Those still queued are outdated and were dropped.
    Gap,
    Reset,
    Down,
}

impl Mail {
    pub async fn next(&mut self) -> Delivery {
        loop {
            if self.inbox.gap.swap(false, Ordering::AcqRel) {
                while self.queue.try_recv().is_ok() {}
                return Delivery::Gap;
            }
            if self.inbox.reset.swap(false, Ordering::AcqRel) {
                return Delivery::Reset;
            }
            tokio::select! {
                biased;
                () = self.server.life.until_end() => return Delivery::Down,
                () = self.inbox.disturbed.notified() => {}
                Some((session, fact)) = self.queue.recv() => return Delivery::Fact(session, fact),
            }
        }
    }
}
impl Drop for Mail {
    fn drop(&mut self) {
        let mut routes = self.server.routes.lock();
        // The conversation may have been opened again already.
        if routes.inboxes.get(&self.root).is_some_and(|inbox| Arc::ptr_eq(inbox, &self.inbox)) {
            routes.inboxes.remove(&self.root);
            routes.owner.retain(|_, root| *root != self.root);
        }
    }
}

impl Server {
    pub fn is_down(&self) -> bool {
        self.life.ended()
    }
    /// Why it ended, unless we stopped it.
    pub fn fault(&self) -> Option<Error> {
        self.fault.lock().as_ref().map(Error::duplicate)
    }

    /// Receive facts about a session and the agents it starts from now on.
    pub fn listen(self: &Arc<Self>, root: &Id) -> Mail {
        let (sender, queue) = mpsc::channel(QUEUE);
        let inbox = Arc::new(Inbox {
            queue: sender,
            gap: AtomicBool::default(),
            reset: AtomicBool::default(),
            disturbed: Notify::new(),
        });
        let mut routes = self.routes.lock();
        routes.owner.insert(root.clone(), root.clone());
        routes.inboxes.insert(root.clone(), inbox.clone());
        Mail { server: self.clone(), root: root.clone(), queue, inbox }
    }

    fn dispatch(&self, signal: Signal) {
        let mut routes = self.routes.lock();
        let (session, fact) = match signal {
            Signal::Nothing => return,
            Signal::Reset => return Self::disturb(&routes, |inbox| &inbox.reset),
            Signal::Fact(session, fact) => (session, fact),
        };
        // Agents become known here and not in the conversation, because their
        // first facts follow right behind.
        let child = match &fact {
            Fact::Created(created) => {
                created.parent.clone().map(|parent| (parent, session.clone()))
            }
            Fact::Part { part: Part { kind: PartKind::Tool(tool), .. }, .. } => {
                tool.child().map(|child| (session.clone(), child.into()))
            }
            _ => None,
        };
        if let Some((parent, child)) = child
            && let Some(root) = routes.owner.get(&parent).cloned()
        {
            routes.owner.entry(child).or_insert(root);
        }
        let Some(inbox) = routes.owner.get(&session).and_then(|root| routes.inboxes.get(root))
        else {
            return;
        };
        if inbox.queue.try_send((session, fact)).is_err() {
            inbox.gap.store(true, Ordering::Release);
            inbox.disturbed.notify_one();
        }
    }

    fn disturb(routes: &Routes, flag: impl Fn(&Inbox) -> &AtomicBool) {
        for inbox in routes.inboxes.values() {
            flag(inbox).store(true, Ordering::Release);
            inbox.disturbed.notify_one();
        }
    }

    async fn stop(&self) {
        self.life.close(Duration::from_secs(5)).await;
    }

    async fn start(hub: &Hub) -> Result<Arc<Self>> {
        let environment = hub.environments.login().await;
        let home = environment.home().unwrap_or_else(std::env::temp_dir);
        let program = match environment.find("opencode").await {
            Some(program) => program,
            None => {
                // Where its own installer puts it.
                let name = if cfg!(windows) { "opencode.exe" } else { "opencode" };
                let own = home.join(".opencode").join("bin").join(name);
                if !tokio::fs::try_exists(&own).await.unwrap_or(false) {
                    return Err(Error::unavailable("OpenCode is not installed on this machine.")
                        .code("missing-program"));
                }
                own
            }
        };
        let password = hex_token(32);
        let spec = Spec::new(program, home, environment)
            // V1 and V2 read different names. Neither minds the other's.
            .env("OPENCODE_SERVER_USERNAME", "opencode")
            .env("OPENCODE_SERVER_PASSWORD", &password)
            .env("OPENCODE_PASSWORD", &password)
            // The person's installation is theirs to update.
            .env("OPENCODE_DISABLE_AUTOUPDATE", "true")
            .args(["serve", "--hostname", "127.0.0.1", "--port"]);
        let mut attempts = 3;
        let (child, address, stderr) = loop {
            attempts -= 1;
            // With port 0, V1 takes its well-known port when that is free, and
            // the person's own `opencode serve` would then end up elsewhere.
            // Another program can take ours before OpenCode does.
            let port = free_port()?;
            match Self::launch(&spec, port, &hub.life).await {
                Ok((child, stderr)) => {
                    break (child, SocketAddr::from((Ipv4Addr::LOCALHOST, port)), stderr);
                }
                Err(error) if attempts == 0 || !error.has_code("port-taken") => return Err(error),
                Err(error) => tracing::debug!(?error, "OpenCode lost its port, trying another"),
            }
        };
        let http = Http::new(address, &password)?;
        let wire = identify(http.clone()).await?;
        let mut events = http.events(wire.events()).await?;
        // The first event says that nothing after it will be missed.
        events.next().await?;
        let server = Arc::new(Self {
            wire,
            life: hub.life.child(),
            fault: Mutex::default(),
            routes: Mutex::default(),
        });
        let supervised = server.clone();
        server.life.spawn_graceful(supervised.supervise(child, stderr, http, events));
        Ok(server)
    }

    /// Start the process and wait until it says that it listens.
    async fn launch(spec: &Spec, port: u16, life: &Life) -> Result<(Child, StderrTail)> {
        let mut child = spec.clone().arg(port.to_string()).spawn()?;
        // Neither version reads its input, and an open one keeps nothing alive.
        child.stdin = None;
        let stderr = StderrTail::default();
        let drained = child.stderr.take().map(|pipe| life.spawn(stderr.drain(pipe)));
        let missing = || Error::internal("OpenCode started without its output.");
        let mut lines = Lines::new(child.stdout.take().ok_or_else(missing)?, 64 * 1024);
        let expected = format!("http://127.0.0.1:{port}");
        let mut said = String::new();
        let ready = async {
            while let Some(line) = lines.next().await? {
                let line = String::from_utf8_lossy(&line);
                if line.contains(&expected) {
                    return Ok(true);
                }
                if said.len() < 4096 {
                    said.push_str(&line);
                    said.push('\n');
                }
            }
            Ok::<_, Error>(false)
        };
        let ready = tokio::time::timeout(START, ready)
            .await
            .map_err(|_| Error::timeout("OpenCode took too long to start."))??;
        if ready {
            // It may go on printing. Nobody reads it, but a full pipe blocks.
            life.spawn(async move { while let Ok(Some(_)) = lines.next().await {} });
            return Ok((child, stderr));
        }
        if let Some(drained) = drained {
            let _ = tokio::time::timeout(Duration::from_secs(2), drained).await;
        }
        said.push_str(&stderr.text());
        let taken = said.contains("EADDRINUSE") || said.contains("in use");
        let error = Error::unavailable(
            "OpenCode could not start. Run `opencode serve` in a terminal to see why.",
        )
        .code(if taken { "port-taken" } else { "start-failed" });
        Err(error.source_error(said))
    }

    async fn supervise(
        self: Arc<Self>,
        mut child: Child,
        stderr: StderrTail,
        http: Http,
        mut events: EventStream,
    ) {
        let fault = tokio::select! {
            () = self.life.until_end() => None,
            exit = child.wait() => {
                let code = exit.ok().and_then(|exit| exit.code);
                let detail = format!("exit code {code:?}: {}", stderr.text());
                Some(Error::unavailable("OpenCode stopped unexpectedly.").source_error(detail))
            }
            error = self.follow(&http, &mut events) => Some(error),
        };
        if let Some(fault) = &fault {
            tracing::warn!(?fault, "lost the OpenCode server");
        }
        *self.fault.lock() = fault.map(|fault| fault.code("server-lost"));
        self.life.token().cancel();
        // Windows has no way to ask a server without a console to leave.
        let patience = if cfg!(windows) { Duration::ZERO } else { Duration::from_secs(2) };
        let _ = child.stop(patience).await;
    }

    /// Pass on events until the server cannot be reached any more.
    async fn follow(&self, http: &Http, events: &mut EventStream) -> Error {
        loop {
            let mut error = loop {
                match events.next().await {
                    Ok(event) => match self.wire.decode(&event) {
                        Ok(signal) => self.dispatch(signal),
                        // Read the session instead of guessing what it said.
                        Err(error) => {
                            tracing::warn!(?error, "could not read an OpenCode event");
                            Self::disturb(&self.routes.lock(), |inbox| &inbox.gap);
                        }
                    },
                    Err(error) => break error,
                }
            };
            let mut wait = Duration::from_millis(50);
            loop {
                tracing::debug!(?error, "reconnecting to OpenCode's events");
                match reopen(http, self.wire.events()).await {
                    Ok(reopened) => {
                        *events = reopened;
                        break;
                    }
                    Err(_) if wait > Duration::from_secs(5) => return error,
                    Err(next) => error = next,
                }
                tokio::time::sleep(wait).await;
                wait *= 2;
            }
            // Only now, so that whatever happens from here on is an event.
            Self::disturb(&self.routes.lock(), |inbox| &inbox.gap);
        }
    }
}

async fn reopen(http: &Http, path: &str) -> Result<EventStream> {
    let mut events = http.events(path).await?;
    events.next().await?;
    Ok(events)
}

fn free_port() -> Result<u16> {
    Ok(TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?.local_addr()?.port())
}

/// Ask the server for its version. Asking the program would start it twice.
async fn identify(http: Http) -> Result<Box<dyn Wire>> {
    #[derive(Deserialize)]
    struct Version {
        version: String,
    }
    // V2 answers unknown paths with a web page, which is not a version.
    if http.get::<Version>("/global/health").await.is_ok() {
        return Ok(Box::new(V1(http)));
    }
    let found = http.get::<Version>("/api/info").await;
    match found {
        Ok(Version { version }) if !version.starts_with("1.") => Ok(Box::new(V2(http))),
        Ok(_) | Err(Failure::Refused { .. } | Failure::Lost(_)) => Err(Error::unavailable(
            "This version of OpenCode is not supported. Update it to 1.18 or later.",
        )
        .code("unsupported-version")),
        Err(Failure::Unsent(error)) => Err(error),
    }
}
