//! Every terminal of this engine, by task.

use crate::{
    Conpty, Size,
    commands::CommandPage,
    journal::{Journal, unknown},
    pty::{self, Launch},
    scripts,
    services::Service,
    shell::{self, Assets, Integration, Profile},
    terminal::{
        Access, Identity, Keyboard, Kind, Phase, RunState, Setup, State, Terminal, TerminalId,
        TerminalRow,
    },
    viewer::{Start, Viewer},
};
use base::{
    Bus, Error, Life, Millis, ResourceKind, Result, SessionId, TaskId, TaskResource, Topic,
};
use parking_lot::Mutex;
use proc::Environments;
use rustc_hash::FxHashSet;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, VecDeque},
    future::Future,
    path::Path,
    pin::Pin,
    sync::Arc,
    time::Duration,
};
use store::Store;
use tokio::runtime::Handle;

/// Tabs per task, and terminals in all.
pub const PER_TASK: usize = 16;
const TOTAL: usize = 128;
/// Windows and apps that have left, to remember.
const LEFT: usize = 256;

/// Cheap to clone.
#[derive(Clone)]
pub struct Terminals(pub(crate) Arc<Inner>);

pub(crate) struct Inner {
    pub journal: Journal,
    pub life: Life,
    /// Agents' requests are admitted one at a time, so that a repeated one
    /// finds the first.
    pub admission: tokio::sync::Mutex<()>,
    pub environments: Environments,
    bus: Bus,
    pub assets: Assets,
    pub conpty: Option<Conpty>,
    tabs: Mutex<Tabs>,
}

#[derive(Default)]
struct Tabs {
    next: TerminalId,
    open: BTreeMap<TerminalId, Arc<Terminal>>,
    /// Tasks that are being finished.
    blocked: FxHashSet<TaskId>,
    /// Owners that have left and never come back. One of them may still have
    /// asked for a terminal just before.
    left: VecDeque<String>,
    closed: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Create {
    /// Identifies the window or app. Its terminals end when it says so.
    pub owner: Option<String>,
    /// Run this script of the project instead of a shell.
    pub script: Option<String>,
    pub profile: Option<Profile>,
    /// `false` starts the shell exactly as the user would.
    pub integration: Option<bool>,
    pub size: Option<Size>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalList {
    pub terminals: Vec<TerminalRow>,
    pub limit: usize,
    /// Set on Windows. xterm.js needs it to handle that system's console.
    pub windows_build: Option<u32>,
}

impl Terminals {
    /// `data` is where the shells' start-up files are kept. Only one engine may
    /// have the database open: what an earlier one left running is recorded as
    /// lost.
    pub async fn open(
        store: Store,
        bus: Bus,
        life: &Life,
        environments: Environments,
        data: &Path,
    ) -> Result<Self> {
        Ok(Self(Arc::new(Inner {
            journal: Journal::open(store).await?,
            life: life.child(),
            admission: tokio::sync::Mutex::default(),
            environments,
            bus,
            assets: Assets::install(data).await?,
            #[cfg(windows)]
            conpty: crate::os::windows_build().map(Conpty),
            #[cfg(not(windows))]
            conpty: None,
            tabs: Mutex::new(Tabs {
                // Nobody opens one per second for long, so a number is never
                // used again after a restart. A window that still has an old
                // one cannot reach a new terminal with it.
                next: u64::try_from(Millis::now().seconds()).unwrap_or(1),
                ..Tabs::default()
            }),
        })))
    }

    /// How many run, in all tasks.
    pub fn live(&self) -> usize {
        let tabs = self.0.tabs.lock();
        tabs.open.values().filter(|terminal| terminal.end_state().is_none()).count()
    }

    /// End every terminal. Call before closing the store.
    pub async fn shutdown(&self) {
        let all: Vec<_> = {
            let mut tabs = self.0.tabs.lock();
            tabs.closed = true;
            tabs.open.values().cloned().collect()
        };
        if let Err(error) = self.end_all(all).await {
            tracing::warn!(?error, "a terminal did not end");
        }
        // What is left is writing down how the agents' commands ended.
        self.0.life.close(Duration::from_secs(5)).await;
    }

    // ---- for the person ----

    pub async fn list(&self, task: TaskId) -> TerminalList {
        let open = self.of_task(task);
        // Nobody watches the ports of a terminal that is not on screen.
        let looks = open.iter().filter(|terminal| !terminal.knows_services()).map(|terminal| {
            let terminal = terminal.clone();
            self.0.life.spawn(async move { terminal.look_for_services().await })
        });
        for look in looks.collect::<Vec<_>>() {
            if let Ok(Some(Err(error))) = look.await {
                tracing::warn!(?error, "ports of a terminal are unknown");
            }
        }
        TerminalList {
            terminals: open.iter().map(|terminal| terminal.current_row()).collect(),
            limit: PER_TASK,
            windows_build: self.0.conpty.map(|build| build.0),
        }
    }

    /// What agents opened in this task, waiting for the person or not: the
    /// handle and the conversation. Without looking at anything but memory.
    pub fn opened_by_agents(&self, task: TaskId) -> Vec<(String, SessionId)> {
        let terminals = self.of_task(task).into_iter();
        let theirs = terminals.filter_map(|terminal| {
            let state = terminal.state();
            let access = state.access.as_ref().filter(|access| !access.shared)?;
            Some((access.handle.clone(), access.session))
        });
        theirs.collect()
    }

    /// Open a terminal in the task's checkout. It is started once, even if the
    /// caller stops waiting.
    pub async fn create(&self, task: TaskId, cwd: &Path, create: Create) -> Result<TerminalRow> {
        if create.owner.as_ref().is_some_and(|owner| owner.is_empty() || owner.len() > 100) {
            return Err(Error::invalid("Invalid terminal owner."));
        }
        let size = match create.size {
            Some(size) => Size::new(size.cols, size.rows)
                .ok_or_else(|| Error::invalid("Invalid terminal size."))?,
            None => Size::default(),
        };
        let kind = match create.script {
            Some(name) => {
                let manager = scripts::manager_for(cwd, &name).await?;
                Kind::Script { command: format!("{manager} run {name}"), name }
            }
            None => Kind::Shell {
                profile: create.profile,
                integrate: create.integration.unwrap_or(true),
            },
        };
        self.open_terminal(task, cwd, kind, create.owner, size, None).await
    }

    /// Show a terminal. `generation` and `drawn` say what the view shows of it
    /// already, if anything.
    pub fn attach(
        &self,
        task: TaskId,
        id: TerminalId,
        generation: Option<&str>,
        drawn: u64,
    ) -> Result<Viewer> {
        let terminal = self.find(task, id)?;
        let start = match generation {
            None => Start::Blank,
            Some(known) if known == terminal.identity.generation => Start::At(drawn),
            Some(_) => Start::Stale,
        };
        terminal.state().seen = true;
        Ok(Viewer::attach(terminal, start))
    }

    /// Interrupt what runs, as Ctrl-C does, whoever has the keyboard.
    pub fn interrupt(&self, task: TaskId, id: TerminalId, generation: &str) -> Result<()> {
        let terminal = self.find_generation(task, id, generation)?;
        terminal.type_into(&mut terminal.state(), b"\x03")?;
        Ok(())
    }

    /// Run the failed command or script again. A script gets a new generation
    /// of the same terminal; the row says which.
    pub async fn rerun(
        &self,
        task: TaskId,
        id: TerminalId,
        generation: &str,
    ) -> Result<TerminalRow> {
        let nothing =
            || Error::conflict("There is no failed command to run again.").code("nothing-to-rerun");
        let terminal = self.find_generation(task, id, generation)?;
        if !terminal.current_row().can_rerun {
            return Err(nothing());
        }
        let Kind::Script { name, .. } = &terminal.identity.kind else {
            let mut state = terminal.state();
            let command = state.commands.repeatable().ok_or_else(nothing)?;
            let line = format!("{command}\r");
            terminal.type_into(&mut state, line.as_bytes())?;
            drop(state);
            return Ok(terminal.current_row());
        };
        let Identity { cwd, owner, .. } = &terminal.identity;
        let manager = scripts::manager_for(cwd, name).await?;
        let kind = Kind::Script { command: format!("{manager} run {name}"), name: name.clone() };
        let size = terminal.state().history.size();
        self.open_terminal(task, cwd, kind, owner.clone(), size, Some(&terminal)).await
    }

    /// End the program and remove the terminal.
    pub async fn close(&self, task: TaskId, id: TerminalId) -> Result<()> {
        let terminal = self.find(task, id)?;
        self.end_all(vec![terminal]).await
    }

    /// A window or app has closed: so do the terminals it opened. Agents' own
    /// belong to the task and stay.
    pub async fn close_owner(&self, owner: &str) -> Result<()> {
        let theirs: Vec<_> = {
            let mut tabs = self.0.tabs.lock();
            if !tabs.left.iter().any(|left| left == owner) {
                tabs.left.push_back(owner.to_owned());
            }
            if tabs.left.len() > LEFT {
                tabs.left.pop_front();
            }
            let theirs =
                |terminal: &&Arc<Terminal>| terminal.identity.owner.as_deref() == Some(owner);
            tabs.open.values().filter(theirs).cloned().collect()
        };
        self.end_all(theirs).await
    }

    pub fn commands(
        &self,
        task: TaskId,
        id: TerminalId,
        generation: &str,
        after: u64,
    ) -> Result<CommandPage> {
        Ok(self.find_generation(task, id, generation)?.state().commands.page(after))
    }

    /// The last lines, to be quoted in a message to an agent.
    pub fn excerpt(&self, task: TaskId, id: TerminalId, generation: &str) -> Result<String> {
        let terminal = self.find_generation(task, id, generation)?;
        Ok(terminal.state().history.screen().tail(0, 80, 8000))
    }

    /// Where to reach a port of this terminal, checked right now.
    pub async fn service(&self, task: TaskId, id: TerminalId, port: u16) -> Result<Service> {
        let terminal = self.find(task, id)?;
        terminal.look_for_services().await?;
        let row = terminal.current_row();
        row.services.into_iter().find(|service| service.port == port).ok_or_else(|| {
            Error::conflict("Nothing in this terminal listens on that port any more.")
                .code("port-closed")
        })
    }

    /// Take the keyboard from the agent. Until it is handed back, the agent
    /// neither types nor sees what happens. After that it sees what is on screen
    /// then, but not what has scrolled away meanwhile.
    pub fn take_keyboard(&self, task: TaskId, id: TerminalId, generation: &str) -> Result<()> {
        self.pass_keyboard(task, id, generation, Keyboard::Person)
    }
    pub fn hand_back(&self, task: TaskId, id: TerminalId, generation: &str) -> Result<()> {
        self.pass_keyboard(task, id, generation, Keyboard::Agent)
    }
    fn pass_keyboard(
        &self,
        task: TaskId,
        id: TerminalId,
        generation: &str,
        to: Keyboard,
    ) -> Result<()> {
        let terminal = self.find_generation(task, id, generation)?;
        {
            let mut state = terminal.state();
            let State { access: Some(access), keyboard, history, .. } = &mut *state else {
                return Err(Error::conflict("No agent uses this terminal.").code("not-shared"));
            };
            if std::mem::replace(keyboard, to) != to && to == Keyboard::Agent {
                access.floor = history.screen().out_of_sight();
            }
        }
        terminal.changed();
        Ok(())
    }

    /// Let a conversation of the task see what is on this terminal's screen and
    /// what follows, and type if `typing`. Returns the handle the agent uses.
    /// Sharing again replaces it.
    pub fn share(
        &self,
        task: TaskId,
        id: TerminalId,
        generation: &str,
        session: SessionId,
        typing: bool,
    ) -> Result<String> {
        let terminal = self.find_generation(task, id, generation)?;
        let handle = base::uuid();
        {
            let mut state = terminal.state();
            if !matches!(state.phase, Phase::Running(_)) {
                return Err(Error::conflict("The terminal has ended.").code("terminal-ended"));
            }
            if state.access.as_ref().is_some_and(|access| !access.shared) {
                return Err(Error::conflict("This terminal is the agent's own.").code("not-yours"));
            }
            let floor = state.history.screen().out_of_sight();
            let access = Access { session, handle: handle.clone(), shared: true, floor };
            state.access = Some(access);
            state.keyboard = if typing { Keyboard::Agent } else { Keyboard::Person };
            state.receipts.clear();
        }
        terminal.changed();
        Ok(handle)
    }
    pub fn unshare(&self, task: TaskId, id: TerminalId, generation: &str) -> Result<()> {
        let terminal = self.find_generation(task, id, generation)?;
        {
            let mut state = terminal.state();
            if state.access.as_ref().is_some_and(|access| access.shared) {
                state.access = None;
                state.keyboard = Keyboard::Person;
            }
        }
        terminal.changed();
        Ok(())
    }

    // ---- shared with `agent` ----

    pub(crate) fn of_task(&self, task: TaskId) -> Vec<Arc<Terminal>> {
        let tabs = self.0.tabs.lock();
        tabs.open.values().filter(|terminal| terminal.identity.task == task).cloned().collect()
    }
    pub(crate) fn find(&self, task: TaskId, id: TerminalId) -> Result<Arc<Terminal>> {
        let found = self.0.tabs.lock().open.get(&id).cloned();
        found
            .filter(|terminal| terminal.identity.task == task)
            .ok_or_else(|| Error::not_found("This terminal was closed.").code("unknown-terminal"))
    }
    pub(crate) fn find_generation(
        &self,
        task: TaskId,
        id: TerminalId,
        generation: &str,
    ) -> Result<Arc<Terminal>> {
        let terminal = self.find(task, id)?;
        if terminal.identity.generation != generation {
            return Err(Error::conflict("This terminal was started anew.").code("stale-terminal"));
        }
        Ok(terminal)
    }
    /// By the handle an agent was given.
    pub(crate) fn find_handle(
        &self,
        task: TaskId,
        session: SessionId,
        handle: &str,
    ) -> Result<Arc<Terminal>> {
        let known = |terminal: &Arc<Terminal>| {
            let state = terminal.state();
            let access = state.access.as_ref();
            access.is_some_and(|access| access.session == session && access.handle == handle)
        };
        self.of_task(task).into_iter().find(known).ok_or_else(unknown)
    }

    async fn open_terminal(
        &self,
        task: TaskId,
        cwd: &Path,
        kind: Kind,
        owner: Option<String>,
        size: Size,
        replacing: Option<&Arc<Terminal>>,
    ) -> Result<TerminalRow> {
        let (me, cwd) = (self.clone(), cwd.to_owned());
        let old = replacing.cloned();
        let work = async move {
            let environment = me.0.environments.login().await;
            let token = base::uuid();
            let (title, launch, integration) = match &kind {
                Kind::Shell { profile, integrate } => {
                    let shell = shell::interactive(
                        &environment,
                        profile.as_ref(),
                        &cwd,
                        *integrate,
                        &token,
                        &me.0.assets,
                    )
                    .await?;
                    (shell::stem(&shell.launch.program), shell.launch, shell.integration)
                }
                Kind::Script { name, command } => {
                    let manager = command.split(' ').next().unwrap_or("npm");
                    let launch = shell::script(&environment, manager, name, &cwd).await?;
                    (name.clone(), launch, Integration::Disabled)
                }
                Kind::Run { .. } => return Err(Error::internal("Runs are started elsewhere.")),
            };
            let setup = Setup {
                size,
                integration,
                token: Some(token),
                phase: Phase::Starting,
                access: None,
                conpty: me.0.conpty,
            };
            let generation = base::uuid();
            let make = |id| Identity { id, task, generation, owner, kind, title, cwd };
            let terminal = me.admit(task, make, setup, old.as_ref())?;
            if let Err(error) = me.start(&terminal, launch).await {
                me.remove(&terminal).await;
                return Err(error);
            }
            Ok(terminal.current_row())
        };
        // The terminal must not depend on whether someone waits for the reply.
        self.0.life.spawn_graceful(work).await.map_err(|error| {
            Error::internal("The terminal could not be opened.").source_error(error)
        })?
    }

    /// Give a terminal its place, before anything is started for it.
    pub(crate) fn admit(
        &self,
        task: TaskId,
        make: impl FnOnce(TerminalId) -> Identity,
        setup: Setup,
        replacing: Option<&Arc<Terminal>>,
    ) -> Result<Arc<Terminal>> {
        let mut tabs = self.0.tabs.lock();
        if tabs.closed {
            return Err(Error::unavailable("The engine is closing.").code("closing"));
        }
        if tabs.blocked.contains(&task) {
            return Err(Error::conflict("This task is being finished.").code("task-finishing"));
        }
        let id = match replacing {
            Some(old) => {
                let current = tabs.open.get(&old.identity.id);
                if !current.is_some_and(|current| Arc::ptr_eq(current, old)) {
                    return Err(
                        Error::conflict("This terminal was closed.").code("unknown-terminal")
                    );
                }
                old.identity.id
            }
            None => {
                let of_task = tabs.open.values().filter(|open| open.identity.task == task).count();
                if of_task >= PER_TASK {
                    return Err(Error::conflict(
                        "Close a terminal of this task before opening another.",
                    )
                    .code("too-many-terminals"));
                }
                if tabs.open.len() >= TOTAL {
                    return Err(Error::conflict("Too many terminals are open. Close some first.")
                        .code("too-many-terminals"));
                }
                tabs.next += 1;
                tabs.next
            }
        };
        let identity = make(id);
        if identity.owner.as_ref().is_some_and(|owner| tabs.left.contains(owner)) {
            return Err(Error::conflict("This window is closing.").code("closing"));
        }
        let terminal = Terminal::new(identity, setup, self.0.bus.clone(), self.0.life.clone());
        let old = tabs.open.insert(id, terminal.clone());
        drop(tabs);
        if let Some(old) = old {
            old.state().gone = true;
            old.changed();
        }
        terminal.changed();
        Ok(terminal)
    }

    /// Start the program. On failure the terminal has ended.
    pub(crate) async fn start(&self, terminal: &Arc<Terminal>, launch: Launch) -> Result<()> {
        let closed =
            || Error::conflict("The terminal was closed while it started.").code("terminal-ended");
        let (size, stopping) = {
            let state = terminal.state();
            (state.history.size(), state.stopping)
        };
        if stopping {
            terminal.ended(RunState::Stopped, None, None);
            return Err(closed());
        }
        let (runtime, starting) = (Handle::current(), terminal.clone());
        let started = tokio::task::spawn_blocking(move || {
            let started = pty::start(&launch, size, runtime)?;
            let pty = started.pty();
            let wanted = starting.started(started.pty(), size);
            started.run(starting)?;
            Ok((pty, wanted))
        });
        let started = started.await.unwrap_or_else(|error| {
            Err(Error::internal("The terminal could not be opened.").source_error(error))
        });
        match started {
            Ok((_, true)) => Ok(()),
            Ok((pty, false)) => {
                pty.close(terminal.until_ended()).await;
                Err(closed())
            }
            Err(error) => {
                terminal.ended(RunState::Failed, None, Some(error.message().to_owned()));
                Err(error)
            }
        }
    }

    /// Take a terminal that has ended off the list. Waits until the journal can
    /// answer for it, so that nobody who asks in between gets an older answer.
    pub(crate) async fn remove(&self, terminal: &Arc<Terminal>) {
        terminal.until(|state| state.recorded).await;
        {
            let mut tabs = self.0.tabs.lock();
            let current = tabs.open.get(&terminal.identity.id);
            if !current.is_some_and(|current| Arc::ptr_eq(current, terminal)) {
                return;
            }
            tabs.open.remove(&terminal.identity.id);
        }
        terminal.state().gone = true;
        terminal.changed();
        self.0.bus.publish(Topic::Terminals(terminal.identity.task));
    }

    /// Stop and remove these, all at once, even if the caller stops waiting.
    /// Returns the first of what went wrong.
    async fn end_all(&self, terminals: Vec<Arc<Terminal>>) -> Result<()> {
        let ends = terminals.into_iter().map(|terminal| {
            let me = self.clone();
            self.0.life.spawn_graceful(async move {
                terminal.stop().await?;
                me.remove(&terminal).await;
                Ok(())
            })
        });
        let mut result = Ok(());
        for end in ends.collect::<Vec<_>>() {
            let ended = end.await.unwrap_or_else(|error| {
                Err(Error::internal("A terminal could not be ended.").source_error(error))
            });
            result = result.and(ended);
        }
        result
    }
}

impl TaskResource for Terminals {
    fn kind(&self) -> ResourceKind {
        ResourceKind::Terminals
    }
    fn running(&self, task: TaskId) -> usize {
        self.of_task(task).iter().filter(|terminal| terminal.end_state().is_none()).count()
    }
    fn stop(&self, task: TaskId) -> Pin<Box<dyn Future<Output = Result<()>> + Send + '_>> {
        Box::pin(async move {
            self.0.tabs.lock().blocked.insert(task);
            // None can be added from here on.
            self.end_all(self.of_task(task)).await
        })
    }
    fn resume(&self, task: TaskId) {
        self.0.tabs.lock().blocked.remove(&task);
    }
}
