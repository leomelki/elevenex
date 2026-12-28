//! One terminal: a program, its output and who may type into it.

use crate::{
    Conpty, SCROLLBACK, Size,
    commands::Commands,
    history::History,
    os::Listener,
    pty::{Launch, Pty, Sink},
    services::{OVERLAP, Service, Services},
    shell::Integration,
    signals::{Signal, Signals},
};
use base::{Bus, Error, Life, Result, SessionId, TaskId, Topic};
use parking_lot::{Mutex, MutexGuard};
use serde::Serialize;
use std::{
    collections::VecDeque,
    convert::Infallible,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{runtime::Handle, sync::watch};

/// Unique for the life of the machine's engine and beyond: see `Terminals`.
pub type TerminalId = u64;

/// Lists are told about a change at most this often per terminal.
const ANNOUNCE: Duration = Duration::from_millis(250);
/// When to look for ports after something was printed. Programs that open or
/// close one practically always say so, if a little early.
const LOOKS: [Duration; 3] =
    [Duration::from_millis(200), Duration::from_millis(1000), Duration::from_millis(3000)];
/// How long ending a program may take in all.
const END: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    /// Waiting for a decision or for the program to start.
    Starting,
    /// At a prompt, and the last command went well.
    Idle,
    Running,
    /// Listening on a port.
    Serving,
    /// The last command or the program itself failed.
    Failed,
    Exited,
}

/// Who may type. The other side only watches.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Keyboard {
    Person,
    Agent,
}

/// Where a command an agent asked for has got to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RunState {
    /// The person has to allow it first.
    Asking,
    Starting,
    Running,
    Exited,
    Stopped,
    Declined,
    /// It could not be started.
    Failed,
    /// The engine ended while it ran. How it went is not known.
    Lost,
}

impl RunState {
    pub fn has_ended(self) -> bool {
        !matches!(self, Self::Asking | Self::Starting | Self::Running)
    }
}

/// A terminal as it appears in a list.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalRow {
    pub id: TerminalId,
    pub task_id: TaskId,
    /// Changes when the program is started anew. Offsets and input belong to it.
    pub generation: String,
    pub title: String,
    /// What runs in it right now, to show instead of the title.
    pub activity: Option<String>,
    pub status: Status,
    pub alive: bool,
    /// Where it was started.
    pub cwd: String,
    /// Where its shell says it is now.
    pub current_cwd: Option<String>,
    pub command: Option<String>,
    pub exit_code: Option<i32>,
    pub services: Vec<Service>,
    pub can_rerun: bool,
    pub integration: Integration,
    /// Nobody has it on screen, and it printed something since somebody had.
    pub unread: bool,
    pub agent: Option<AgentRow>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRow {
    /// What the agent calls this terminal.
    pub handle: String,
    pub session_id: SessionId,
    pub state: RunState,
    pub keyboard: Keyboard,
    /// It is the person's own terminal, which they let the agent see.
    pub shared: bool,
    /// The exact command, while the person decides about it.
    pub proposal: Option<String>,
    pub detail: Option<String>,
}

/// Fixed when the terminal is created.
pub struct Identity {
    pub id: TerminalId,
    pub task: TaskId,
    pub generation: String,
    /// The window or app that opened it, which it ends with.
    pub owner: Option<String>,
    pub kind: Kind,
    pub title: String,
    pub cwd: PathBuf,
}

/// What it was opened for, and what starting it again takes.
#[derive(Clone, Debug)]
pub enum Kind {
    Shell {
        profile: Option<crate::shell::Profile>,
        integrate: bool,
    },
    Script {
        name: String,
        command: String,
    },
    /// A command of an agent. Never started again.
    Run {
        command: String,
    },
}

pub enum Phase {
    Asking,
    Starting,
    Running(Pty),
    Ended(RunState, Option<i32>),
}

pub struct Receipt {
    pub request: String,
    pub digest: String,
    /// Where the output was just before.
    pub at: u64,
}

/// The agent that may see this terminal.
pub struct Access {
    pub session: SessionId,
    pub handle: String,
    pub shared: bool,
    /// Text that has not changed since this offset is not for the agent: it was
    /// out of sight when the agent was let in.
    pub floor: u64,
}

pub struct State {
    pub history: History,
    pub commands: Commands,
    pub phase: Phase,
    /// What to start once the person has allowed it.
    pub plan: Option<Launch>,
    pub keyboard: Keyboard,
    pub access: Option<Access>,
    pub detail: Option<String>,
    /// Someone asked for it to end.
    pub stopping: bool,
    /// The program has ended, but something it started has not.
    left: Option<Pty>,
    /// The size it should have, and the one its program was last told.
    wanted: Size,
    told: Size,
    resizing: bool,
    /// Whether the journal knows all there is to know. Agents ask it once the
    /// terminal is gone.
    pub recorded: bool,
    /// Removed from the list, or replaced by a newer generation.
    pub gone: bool,
    /// A person has looked at it.
    pub seen: bool,
    /// Input an agent sent, for when it asks again whether that arrived.
    pub receipts: VecDeque<Receipt>,
    /// Output up to here was on screen when the last view left.
    pub read: u64,
    /// Views in the order they came, and the one that has the focus.
    pub viewers: Vec<u64>,
    pub focus: Option<u64>,
    pub quiet_since: Instant,
    signals: Signals,
    services: Services,
    /// Someone is looking for ports as long as there are views.
    watching: bool,
    /// When the last look for ports began.
    looked: Option<Instant>,
    /// Output up to here was searched for printed addresses.
    searched: u64,
    /// The last title, and during which command it was set.
    title: Option<(Option<String>, Option<u64>)>,
    announced: Option<TerminalRow>,
    announced_at: Option<Instant>,
    announcing: bool,
}

pub struct Terminal {
    pub identity: Identity,
    pub runtime: Handle,
    bus: Bus,
    life: Life,
    state: Mutex<State>,
    /// Marked on every change that anyone could be waiting for.
    wake: watch::Sender<()>,
    /// Held while looking for ports.
    looking: tokio::sync::Mutex<()>,
    /// Ourselves, for work that outlives a call.
    me: std::sync::Weak<Self>,
}

pub struct Setup {
    pub size: Size,
    pub integration: Integration,
    /// The secret its shell integration was given.
    pub token: Option<String>,
    pub phase: Phase,
    pub access: Option<Access>,
    pub conpty: Option<Conpty>,
}

/// Rows kept for an agent, which may read long after they have scrolled away.
const AGENT_ROWS: usize = 10_000;

impl Terminal {
    pub fn new(identity: Identity, setup: Setup, bus: Bus, life: Life) -> Arc<Self> {
        let agent = setup.access.is_some();
        let rows = if agent { AGENT_ROWS } else { SCROLLBACK };
        let recorded = !matches!(identity.kind, Kind::Run { .. });
        Arc::new_cyclic(|me| Self {
            identity,
            runtime: Handle::current(),
            bus,
            life,
            state: Mutex::new(State {
                history: History::new(setup.size, rows, setup.conpty),
                commands: Commands::new(setup.integration),
                phase: setup.phase,
                plan: None,
                keyboard: if agent { Keyboard::Agent } else { Keyboard::Person },
                access: setup.access,
                detail: None,
                stopping: false,
                left: None,
                wanted: setup.size,
                told: setup.size,
                resizing: false,
                recorded,
                gone: false,
                seen: false,
                receipts: VecDeque::new(),
                read: 0,
                viewers: Vec::new(),
                focus: None,
                quiet_since: Instant::now(),
                signals: Signals::new(setup.token),
                services: Services::default(),
                watching: false,
                looked: None,
                searched: 0,
                title: None,
                announced: None,
                announced_at: None,
                announcing: false,
            }),
            wake: watch::Sender::new(()),
            looking: tokio::sync::Mutex::default(),
            me: me.clone(),
        })
    }

    pub fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock()
    }
    pub fn changes(&self) -> watch::Receiver<()> {
        self.wake.subscribe()
    }
    /// Let everyone who waits look again, and tell lists if they would differ.
    pub fn changed(&self) {
        self.wake.send_replace(());
        self.announce();
    }

    fn announce(&self) {
        let mut state = self.state();
        let row = self.row(&state);
        if state.gone || state.announcing || state.announced.as_ref() == Some(&row) {
            return;
        }
        let wait =
            state.announced_at.map_or(Duration::ZERO, |at| ANNOUNCE.saturating_sub(at.elapsed()));
        if wait.is_zero() {
            state.announced = Some(row);
            state.announced_at = Some(Instant::now());
            drop(state);
            return self.bus.publish(Topic::Terminals(self.identity.task));
        }
        // Another change may follow at once. Tell about all of them together.
        state.announcing = true;
        drop(state);
        if let Some(me) = self.me.upgrade() {
            // This may be one of the terminal's own threads.
            let _runtime = self.runtime.enter();
            self.life.spawn(async move {
                tokio::time::sleep(wait).await;
                me.state().announcing = false;
                me.announce();
            });
        }
    }

    pub fn current_row(&self) -> TerminalRow {
        self.row(&self.state())
    }
    pub fn row(&self, state: &State) -> TerminalRow {
        let Identity { id, task, generation, kind, title, cwd, .. } = &self.identity;
        let commands = &state.commands;
        let (alive, run, exit) = match state.phase {
            Phase::Asking => (false, RunState::Asking, None),
            Phase::Starting => (false, RunState::Starting, None),
            Phase::Running(_) => (true, RunState::Running, None),
            Phase::Ended(run, exit) => (false, run, exit),
        };
        let failed = |code: Option<i32>| code.is_some_and(|code| code != 0);
        let last = commands.last().and_then(|command| command.exit_code);
        let status = match run {
            RunState::Asking | RunState::Starting => Status::Starting,
            RunState::Running if !state.services.all().is_empty() => Status::Serving,
            RunState::Running if !commands.is_tracking() => Status::Running,
            RunState::Running if commands.current().is_some() => Status::Running,
            RunState::Running if failed(last) => Status::Failed,
            RunState::Running => Status::Idle,
            RunState::Failed | RunState::Lost => Status::Failed,
            RunState::Exited if exit != Some(0) => Status::Failed,
            RunState::Exited | RunState::Stopped | RunState::Declined => Status::Exited,
        };
        let command = match kind {
            Kind::Shell { .. } => {
                commands.current().or(commands.last()).and_then(|command| command.command.clone())
            }
            Kind::Script { command, .. } | Kind::Run { command } => Some(command.clone()),
        };
        let can_rerun = match kind {
            Kind::Shell { .. } => {
                alive && commands.repeatable().is_some() && state.keyboard == Keyboard::Person
            }
            Kind::Script { .. } => status == Status::Failed && !alive,
            Kind::Run { .. } => false,
        };
        TerminalRow {
            id: *id,
            task_id: *task,
            generation: generation.clone(),
            title: title.clone(),
            activity: self.activity(state).filter(|_| alive),
            status,
            alive,
            cwd: cwd.to_string_lossy().into_owned(),
            current_cwd: commands.directory.as_deref().map(native_path),
            command,
            exit_code: if alive { last } else { exit },
            services: state.services.all().to_vec(),
            can_rerun,
            integration: commands.integration(),
            unread: state.is_unread(),
            agent: state.access.as_ref().map(|access| AgentRow {
                handle: access.handle.clone(),
                session_id: access.session,
                state: run,
                keyboard: state.keyboard,
                shared: access.shared,
                proposal: match kind {
                    Kind::Run { command } if run == RunState::Asking => Some(command.clone()),
                    _ => None,
                },
                detail: state.detail.clone(),
            }),
        }
    }

    /// A name for what is going on, better than the shell's own.
    fn activity(&self, state: &State) -> Option<String> {
        if !matches!(self.identity.kind, Kind::Shell { .. }) {
            return None;
        }
        let title = |during: Option<u64>| {
            state
                .title
                .as_ref()
                .filter(|(_, command)| *command == during)
                .and_then(|(title, _)| title.clone())
        };
        if !state.commands.is_tracking() {
            return title(None);
        }
        // A title set by the prompt or an earlier command says nothing now.
        let current = state.commands.current()?;
        title(Some(current.id)).or_else(|| program_name(current.command.as_deref()?))
    }

    /// The program runs, at the given size. If it was told to stop meanwhile,
    /// `false`.
    pub fn started(&self, pty: Pty, size: Size) -> bool {
        let wanted = {
            let mut state = self.state();
            state.phase = Phase::Running(pty);
            state.told = size;
            !state.stopping
        };
        // A view may have changed the size while it was starting.
        self.apply_size();
        self.changed();
        wanted
    }
    pub fn ended(&self, how: RunState, code: Option<i32>, detail: Option<String>) {
        let old = self.state().end(how, code, detail);
        self.changed();
        // This may close a console, which can wait for output to be read.
        drop(old);
    }

    /// Resolves once `done` holds. Looks again after every change.
    pub async fn until(&self, done: impl Fn(&State) -> bool) {
        let mut changes = self.changes();
        while !done(&self.state()) {
            // We hold the sender, so this cannot fail.
            let _ = changes.changed().await;
        }
    }
    pub async fn until_ended(&self) {
        self.until(|state| matches!(state.phase, Phase::Ended(..))).await;
    }

    pub fn end_state(&self) -> Option<(RunState, Option<i32>)> {
        match self.state().phase {
            Phase::Ended(run, code) => Some((run, code)),
            _ => None,
        }
    }

    /// End the program and everything it started. Resolves once it is gone, and
    /// must not be given up on half-way.
    pub async fn stop(&self) -> Result<()> {
        let running = {
            let mut state = self.state();
            state.stopping = true;
            match &state.phase {
                Phase::Running(pty) => Some(pty.clone()),
                Phase::Asking => {
                    state.end(RunState::Stopped, None, None);
                    None
                }
                // Whoever starts it sees `stopping` and ends it right away.
                Phase::Starting | Phase::Ended(..) => None,
            }
        };
        self.changed();
        let remains = || {
            Error::unavailable("A program in this terminal did not end.")
                .code("terminal-still-running")
        };
        if let Some(pty) = running {
            pty.close(self.until_ended()).await;
        }
        tokio::time::timeout(END, self.until_ended()).await.map_err(|_| remains())?;
        let left = self.state().left.clone();
        if let Some(left) = left {
            if !left.kill().await {
                return Err(remains());
            }
            self.state().left = None;
        }
        Ok(())
    }

    /// Type for a person or an agent. The caller checked who may.
    pub fn type_into(&self, state: &mut State, input: &[u8]) -> Result<u64> {
        let pty = match &state.phase {
            Phase::Running(pty) => pty,
            Phase::Asking | Phase::Starting => {
                return Err(Error::conflict("The program has not started yet.").code("not-started"));
            }
            Phase::Ended(..) => {
                return Err(Error::conflict("The terminal has ended.").code("terminal-ended"));
            }
        };
        let position = pty.write(input)?;
        state.commands.typed(input);
        Ok(position)
    }

    pub fn resize(&self, size: Size) {
        {
            let mut state = self.state();
            match &state.phase {
                Phase::Running(_) => state.wanted = size,
                Phase::Asking | Phase::Starting => {
                    state.wanted = size;
                    state.history.resize(size);
                }
                // The last screen stays as it was.
                Phase::Ended(..) => return,
            }
        }
        self.apply_size();
        self.changed();
    }
    /// Tell the program about the size it should have, in the background: while
    /// a console on Windows starts, this blocks until our answer to its first
    /// question has arrived.
    fn apply_size(&self) {
        let Some(me) = self.me.upgrade() else { return };
        {
            let mut state = self.state();
            let running = matches!(state.phase, Phase::Running(_));
            if !running || state.resizing || state.told == state.wanted {
                return;
            }
            state.resizing = true;
        }
        self.runtime.spawn_blocking(move || {
            loop {
                let (pty, size) = {
                    let mut state = me.state();
                    let size = state.wanted;
                    match &state.phase {
                        Phase::Running(pty) if state.told != size => {
                            let pty = pty.clone();
                            state.told = size;
                            // Before the program can react to it.
                            state.history.resize(size);
                            (pty, size)
                        }
                        _ => {
                            state.resizing = false;
                            return;
                        }
                    }
                };
                me.changed();
                if let Err(error) = pty.resize(size) {
                    tracing::warn!(?error, "a terminal kept its size");
                }
            }
        });
    }

    /// Look which ports are open. Callers that ask while someone else is
    /// already at it wait for a look that began after they asked.
    pub async fn look_for_services(&self) -> Result<()> {
        let asked = Instant::now();
        let _one = self.looking.lock().await;
        let began = Instant::now();
        let pty = {
            let state = self.state();
            match &state.phase {
                Phase::Running(pty) if state.looked.is_none_or(|at| at < asked) => pty.clone(),
                _ => return Ok(()),
            }
        };
        let found = tokio::task::spawn_blocking(move || pty.listeners()).await;
        let found: Vec<Listener> = match found {
            Ok(Ok(found)) => found,
            Ok(Err(error)) => return Err(unknown_ports(error)),
            Err(error) => return Err(unknown_ports(error)),
        };
        {
            let mut state = self.state();
            state.looked = Some(began);
            if !matches!(state.phase, Phase::Running(_)) {
                return Ok(());
            }
            let State { services, history, searched, .. } = &mut *state;
            let output = if found.is_empty() { Vec::new() } else { history.since(*searched) };
            services.update(found, &output);
            // Addresses printed before their port opens are searched again.
            if !services.all().is_empty() {
                *searched = history.end().saturating_sub(OVERLAP as u64);
            }
        }
        self.changed();
        Ok(())
    }
    /// Whether another look for ports would most likely find the same.
    pub fn knows_services(&self) -> bool {
        let state = self.state();
        let settled = state.quiet_since + LOOKS[1];
        !matches!(state.phase, Phase::Running(_)) || state.looked.is_some_and(|at| at > settled)
    }

    /// Watch for ports while someone looks at this terminal. Nothing happens
    /// while it is quiet.
    pub fn watch_services(&self) {
        let Some(me) = self.me.upgrade() else { return };
        if std::mem::replace(&mut self.state().watching, true) {
            return;
        }
        self.life.spawn(async move {
            let watched = |state: &State| {
                !state.viewers.is_empty() && matches!(state.phase, Phase::Running(_))
            };
            loop {
                tokio::select! {
                    never = me.follow_services() => match never {},
                    () = me.until(|state| !watched(state)) => {}
                }
                let mut state = me.state();
                state.watching = watched(&state);
                if !state.watching {
                    return;
                }
            }
        });
    }
    async fn follow_services(&self) -> Infallible {
        loop {
            let end = self.state().history.end();
            let began = tokio::time::Instant::now();
            for after in LOOKS {
                tokio::time::sleep_until(began + after).await;
                if let Err(error) = self.look_for_services().await {
                    tracing::warn!(?error, "ports of a terminal are unknown");
                }
            }
            self.until(|state| state.history.end() != end).await;
        }
    }
}

impl State {
    fn is_unread(&self) -> bool {
        self.viewers.is_empty() && self.history.end() > self.read
    }

    /// Returns the phase it was in, to be dropped without the lock.
    fn end(&mut self, how: RunState, code: Option<i32>, detail: Option<String>) -> Option<Phase> {
        if matches!(self.phase, Phase::Ended(..)) {
            return None;
        }
        // A stop is what the person asked for, whatever code it led to.
        let (how, code) = if self.stopping && how == RunState::Exited {
            (RunState::Stopped, None)
        } else {
            (how, code)
        };
        self.detail = detail;
        self.plan = None;
        self.commands.end(self.history.end());
        self.services.clear();
        Some(std::mem::replace(&mut self.phase, Phase::Ended(how, code)))
    }
}

fn unknown_ports(error: impl Into<Box<dyn std::error::Error + Send + Sync>>) -> Error {
    Error::unavailable("The ports of this terminal could not be read.")
        .code("ports-unknown")
        .source_error(error)
}

impl Sink for Terminal {
    fn output(&self, bytes: &[u8]) {
        let plain = {
            let mut state = self.state();
            state.quiet_since = Instant::now();
            let was_unread = state.is_unread();
            state.history.push(bytes);
            let signals = state.signals.feed(bytes);
            let plain = signals.is_empty() && was_unread == state.is_unread();
            for (at, signal) in signals {
                match signal {
                    Signal::Query(query) => {
                        let answer = state.history.screen_at(at).answer(query);
                        if let Phase::Running(pty) = &state.phase {
                            // Fails only once the program is gone.
                            let _ = pty.write(&answer);
                        }
                    }
                    Signal::Title(title) => {
                        let during = state.commands.current().map(|command| command.id);
                        // Windows names a console after its program's file.
                        let title =
                            title.filter(|title| !title.to_ascii_lowercase().ends_with(".exe"));
                        state.title = Some((title, during));
                    }
                    Signal::Shell(mark) => {
                        state.commands.mark(mark, at);
                    }
                }
            }
            plain
        };
        if plain {
            self.wake.send_replace(());
        } else {
            self.changed();
        }
    }
    fn wrote(&self) {
        // What was typed can also change what may be done next.
        self.changed();
    }
    fn exited(&self, code: Option<i32>, left: Option<Pty>) {
        if left.is_some() {
            tracing::warn!(id = self.identity.id, "something in a terminal did not end");
        }
        self.state().left = left;
        self.ended(RunState::Exited, code, None);
    }
}

/// The program at the start of a command line, if it is plainly there.
fn program_name(command: &str) -> Option<String> {
    let command = command.trim_start();
    let plain = |c: char| c.is_ascii_alphanumeric() || "_./:@%+,\\-".contains(c);
    let end = command.find(|c| !plain(c)).unwrap_or(command.len());
    let follows = command[end..].chars().next();
    if follows.is_some_and(|c| !c.is_whitespace() && !";&|<>".contains(c)) {
        // Quotes, an assignment or a substitution. Not worth guessing.
        return None;
    }
    crate::signals::label(command[..end].rsplit(['/', '\\']).next()?)
}

/// Git Bash says `/c/work` for `C:\work`.
fn native_path(path: &str) -> String {
    let bytes = path.as_bytes();
    if cfg!(windows)
        && bytes.len() >= 2
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && matches!(bytes.get(2), None | Some(b'/'))
    {
        let drive = path[1..2].to_ascii_uppercase();
        return format!("{drive}:\\{}", path.get(3..).unwrap_or_default().replace('/', "\\"));
    }
    path.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_the_program_only_when_it_is_plain() {
        for (command, name) in [
            ("npm run dev", Some("npm")),
            ("  ./bin/tool; ls", Some("tool")),
            (r"C:\tools\x.exe -v", Some("x.exe")),
            ("FOO=1 make", None),
            ("\"C:\\Program Files\\x\" -v", None),
            ("$(which x)", None),
            ("", None),
        ] {
            assert_eq!(program_name(command).as_deref(), name, "{command}");
        }
    }

    #[test]
    #[cfg(windows)]
    fn shows_windows_paths_on_windows() {
        assert_eq!(native_path("/c/work/a b"), r"C:\work\a b");
        assert_eq!(
            (native_path("/c"), native_path("/tmp"), native_path(r"D:\x")),
            ("C:\\".into(), "/tmp".into(), r"D:\x".into())
        );
    }
}
