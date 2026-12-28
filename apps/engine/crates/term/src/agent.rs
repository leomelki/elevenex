//! Terminals as agents use them: run a command where the person can see it,
//! read what it printed, answer it, stop it.
//!
//! An agent may repeat any request whose reply got lost. The handle of a
//! terminal is the only name it has for one, and only reaches terminals of its
//! own conversation.

use crate::{
    Position, Size, View,
    journal::{Journal, Run, unknown},
    services::Service,
    shell::{self, Command, Integration},
    terminal::{
        Access, Identity, Keyboard, Kind, Phase, Receipt, RunState, Setup, State, Terminal,
        TerminalId,
    },
    terminals::{PER_TASK, Terminals},
};
use base::{Context, Error, Kind as ErrorKind, Millis, Result, SessionId, TaskId, digest_hex};
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::time::Instant;

/// Output kept with a finished run, for when its terminal is gone.
const TAIL: usize = 16 * 1024;
/// Most an agent can wait in one call, and read in one page.
const LONGEST: Duration = Duration::from_secs(600);
const PAGE: std::ops::RangeInclusive<usize> = 64..=256 * 1024;
const INPUT: usize = 64 * 1024;
const RECEIPTS: usize = 256;
/// A program that has been quiet this long after an unfinished line, or in full
/// screen, probably waits for an answer.
const THINKING: Duration = Duration::from_millis(700);

/// The conversation that asks. The caller verified both.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Actor {
    pub task: TaskId,
    pub session: SessionId,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Program {
    /// One line for the plain shell: PowerShell on Windows, `/bin/sh` elsewhere.
    Line(String),
    /// A program and its arguments, passed on literally.
    Vector(Vec<String>),
    /// The person's own interactive shell.
    Shell,
}

#[derive(Clone, Debug)]
pub struct RunRequest {
    /// The same request with the same id runs once.
    pub request_id: String,
    pub program: Program,
    pub title: Option<String>,
    /// Relative to the task's checkout.
    pub cwd: Option<String>,
    /// Wait until the person has allowed it.
    pub ask: bool,
}

/// What to return.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Look {
    /// Lines that changed since a position, from the start without one.
    Since(Option<Position>),
    /// The last lines.
    #[default]
    Tail,
    /// The screen of an interactive program, with its cursor.
    Screen,
}

/// What to wait for first. The end of the program always counts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Until {
    #[default]
    Now,
    /// Something new was printed.
    Output,
    /// Something new was printed and then nothing for this long. A shell that
    /// shows its prompt again, with nothing left to run, is done at once.
    Quiet(Duration),
    End,
}

#[derive(Clone, Copy, Debug)]
pub struct ReadRequest {
    pub look: Look,
    pub until: Until,
    pub within: Duration,
    /// Bytes of text.
    pub limit: usize,
}

/// A run without its output.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRow {
    pub handle: String,
    /// The tab, while there is one.
    pub terminal_id: Option<TerminalId>,
    pub request_id: Option<String>,
    pub title: String,
    pub command: Option<String>,
    pub state: RunState,
    pub exit_code: Option<i32>,
    /// Why it could not start.
    pub detail: Option<String>,
    /// The person has the keyboard: the agent can neither type nor read on.
    pub held: bool,
    /// The person's own terminal.
    pub shared: bool,
    pub services: Vec<Service>,
    pub created_at: Option<Millis>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    #[serde(flatten)]
    pub run: RunRow,
    pub text: String,
    /// Where to read on, as `after.skip`.
    pub next: Option<String>,
    /// The page was full. More is there already.
    pub more: bool,
    /// Some output before this was not kept.
    pub gap: bool,
    /// The end of the output, when it failed and the page does not reach it.
    pub tail: Option<String>,
    pub screen: Option<View>,
    /// A guess: it stopped in the middle of a line.
    pub waiting_for_input: bool,
    /// How the last command in an interactive shell went, once it is done.
    pub last_command: Option<LastCommand>,
    /// Only the end of the output is left: the terminal was closed.
    pub archived: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastCommand {
    pub command: Option<String>,
    pub exit_code: Option<i32>,
    pub duration_ms: Option<u64>,
}

impl Terminals {
    /// Run a program in a new terminal of the task whose checkout is `root`.
    /// Returns its handle as soon as it runs, waits for the person, or failed
    /// to start; read it to learn which.
    pub async fn run(&self, actor: Actor, root: &Path, request: RunRequest) -> Result<String> {
        check_id(&request.request_id)?;
        let cwd = confined(root, request.cwd.as_deref().unwrap_or(".")).await?;
        let command = match &request.program {
            Program::Line(line)
                if line.trim().is_empty() || line.contains('\0') || line.len() > 32 * 1024 =>
            {
                return Err(Error::invalid("The command is empty or too long."));
            }
            Program::Line(line) => line.clone(),
            Program::Vector(words) => {
                let size: usize = words.iter().map(String::len).sum();
                if words.first().is_none_or(String::is_empty)
                    || words.len() > 256
                    || size > 30 * 1024
                    || words.iter().any(|word| word.contains('\0'))
                {
                    return Err(Error::invalid(
                        "The program is missing or its arguments are too long.",
                    ));
                }
                serde_json::to_string(words)?
            }
            Program::Shell => String::new(),
        };
        let me = self.clone();
        // Whether it runs must not depend on whether the agent waits for it.
        let work = async move { me.launch(actor, cwd, command, request).await };
        self.0.life.spawn_graceful(work).await.map_err(|error| {
            Error::internal("The command could not be started.").source_error(error)
        })?
    }

    async fn launch(
        &self,
        actor: Actor,
        cwd: PathBuf,
        command: String,
        request: RunRequest,
    ) -> Result<String> {
        let RunRequest { request_id, program, title, ask, .. } = request;
        let kind: &[u8] = match program {
            Program::Line(_) => b"line",
            Program::Vector(_) => b"vector",
            Program::Shell => b"shell",
        };
        let digest = digest_hex([kind, command.as_bytes(), cwd.as_os_str().as_encoded_bytes()]);
        let journal = &self.0.journal;
        let admission = self.0.admission.lock().await;
        if let Some(known) = journal.by_request(actor.session, request_id.clone()).await? {
            if known.digest != digest {
                return Err(Error::conflict("This request id was used for another command.")
                    .code("request-reused"));
            }
            return Ok(known.id);
        }
        let environment = self.0.environments.login().await;
        let token = base::uuid();
        // An unknown program is a failed run, not a failed request: the agent
        // may repeat this and must get the same answer.
        let plan = match &program {
            Program::Shell => {
                shell::interactive(&environment, None, &cwd, true, &token, &self.0.assets).await
            }
            Program::Line(line) => shell::command(&environment, Command::Line(line), &cwd)
                .await
                .map(shell::Shell::plain),
            Program::Vector(words) => {
                let (name, args) =
                    words.split_first().ok_or_else(|| Error::invalid("No program."))?;
                shell::command(&environment, Command::Vector(name, args), &cwd)
                    .await
                    .map(shell::Shell::plain)
            }
        };
        let title = title
            .and_then(|title| crate::signals::label(&title))
            .or_else(|| match &program {
                Program::Line(line) => crate::signals::label(line),
                Program::Vector(words) => crate::signals::label(&words.join(" ")),
                Program::Shell => None,
            })
            .unwrap_or_else(|| "Shell".into());
        let handle = base::uuid();
        let state = if ask { RunState::Asking } else { RunState::Starting };
        let access =
            Access { session: actor.session, handle: handle.clone(), shared: false, floor: 0 };
        let setup = Setup {
            size: Size { cols: 120, rows: 30 },
            integration: plan.as_ref().map_or(Integration::Unsupported, |plan| plan.integration),
            token: matches!(program, Program::Shell).then_some(token),
            phase: if ask { Phase::Asking } else { Phase::Starting },
            access: Some(access),
            conpty: self.0.conpty,
        };
        self.make_room(actor.task).await;
        let shown = if command.is_empty() { "Interactive shell".into() } else { command.clone() };
        let make = |id| Identity {
            id,
            task: actor.task,
            generation: handle.clone(),
            owner: None,
            kind: Kind::Run { command: shown },
            title: title.clone(),
            cwd: cwd.clone(),
        };
        let terminal = self.admit(actor.task, make, setup, None)?;
        let run = Run {
            id: handle.clone(),
            request: request_id,
            digest,
            title,
            command,
            cwd: cwd.to_string_lossy().into_owned(),
            state,
            detail: None,
            exit_code: None,
            tail: String::new(),
            created_at: Millis::now(),
        };
        if let Err(error) = journal.add(actor.task, actor.session, run).await {
            // There is nothing to record.
            terminal.state().recorded = true;
            self.remove(&terminal).await;
            return Err(error);
        }
        drop(admission);
        self.0.life.spawn_graceful(record_end(journal.clone(), terminal.clone()));
        let plan = match plan {
            Ok(plan) => plan.launch,
            Err(error) => {
                terminal.ended(RunState::Failed, None, Some(error.message().to_owned()));
                return Ok(handle);
            }
        };
        if !ask {
            self.start_run(&terminal, plan).await;
            return Ok(handle);
        }
        // Not before it was recorded: from here on it can be allowed.
        let mut state = terminal.state();
        if matches!(state.phase, Phase::Asking) {
            state.plan = Some(plan);
        }
        drop(state);
        Ok(handle)
    }

    async fn start_run(&self, terminal: &Arc<Terminal>, plan: crate::pty::Launch) {
        // A failure is in the terminal's state, where the agent reads it.
        if self.start(terminal, plan).await.is_ok() {
            let id = terminal.identity.generation.clone();
            if let Err(error) = self.0.journal.update(id, RunState::Running).await {
                tracing::warn!(?error, "a running command is still recorded as starting");
            }
        }
    }

    /// The person decides about a command that waits for them.
    pub async fn decide(
        &self,
        task: TaskId,
        id: TerminalId,
        generation: &str,
        allow: bool,
    ) -> Result<()> {
        let terminal = self.find_generation(task, id, generation)?;
        let plan = {
            let mut state = terminal.state();
            let plan = state.plan.take().filter(|_| matches!(state.phase, Phase::Asking));
            let plan = plan.ok_or_else(|| {
                Error::conflict("This command is not waiting for a decision.")
                    .code("already-decided")
            })?;
            if allow {
                state.phase = Phase::Starting;
            }
            plan
        };
        if !allow {
            terminal.ended(RunState::Declined, None, None);
            self.remove(&terminal).await;
            return Ok(());
        }
        terminal.changed();
        let me = self.clone();
        let work = async move { me.start_run(&terminal, plan).await };
        let _ = self.0.life.spawn_graceful(work).await;
        Ok(())
    }

    /// Wait as asked, then return output. Dropping this stops waiting and
    /// nothing else.
    pub async fn read(&self, actor: Actor, handle: &str, request: ReadRequest) -> Result<Page> {
        let limit = request.limit.clamp(*PAGE.start(), *PAGE.end());
        let Ok(terminal) = self.find_handle(actor.task, actor.session, handle) else {
            let run = self.0.journal.find(actor.task, actor.session, handle.to_owned()).await?;
            return Ok(archived(run, limit));
        };
        let from = match request.look {
            Look::Since(Some(position)) => position,
            // Everything counts as new.
            Look::Since(None) => Position::default(),
            // Only what is printed from now on does.
            Look::Tail | Look::Screen => {
                Position { after: terminal.state().history.end(), skip: 0 }
            }
        };
        wait(&terminal, handle, from, request.until, request.within.min(LONGEST)).await;
        let mut state = terminal.state();
        if revoked(&state, handle) {
            // It was taken back while we waited.
            return Err(unknown());
        }
        Ok(page(&terminal, &mut state, request.look, limit))
    }

    /// Type into a terminal. Returns the position before the input, to read
    /// what came of it. The same request id types once.
    pub fn write(
        &self,
        actor: Actor,
        handle: &str,
        request_id: &str,
        input: &[u8],
    ) -> Result<Position> {
        check_id(request_id)?;
        if input.is_empty() || input.len() > INPUT {
            return Err(Error::invalid("The input is empty or too long."));
        }
        let terminal = self.find_handle(actor.task, actor.session, handle)?;
        let digest = digest_hex([input]);
        let mut state = terminal.state();
        if revoked(&state, handle) {
            return Err(unknown());
        }
        if let Some(known) = state.receipts.iter().find(|known| known.request == request_id) {
            if known.digest != digest {
                return Err(Error::conflict("This request id was used for other input.")
                    .code("request-reused"));
            }
            return Ok(Position { after: known.at, skip: 0 });
        }
        if state.keyboard == Keyboard::Person {
            return Err(Error::forbidden("The person has the keyboard of this terminal.")
                .code("person-typing"));
        }
        let at = state.history.end();
        terminal.type_into(&mut state, input)?;
        if state.receipts.len() == RECEIPTS {
            state.receipts.pop_front();
        }
        state.receipts.push_back(Receipt { request: request_id.to_owned(), digest, at });
        Ok(Position { after: at, skip: 0 })
    }

    /// Stop a command the agent started. Its output stays.
    pub async fn stop_run(&self, actor: Actor, handle: &str) -> Result<RunRow> {
        let Ok(terminal) = self.find_handle(actor.task, actor.session, handle) else {
            let run = self.0.journal.find(actor.task, actor.session, handle.to_owned()).await?;
            return Ok(recorded(&run));
        };
        owned(&terminal)?;
        let ending = terminal.clone();
        // It must end even if the agent stops waiting for that.
        let stop = self.0.life.spawn_graceful(async move { ending.stop().await });
        stop.await.map_err(|error| {
            Error::internal("The command could not be stopped.").source_error(error)
        })??;
        Ok(row(&terminal, &terminal.state()))
    }

    /// Close the tab of a command that has ended.
    pub async fn release(&self, actor: Actor, handle: &str) -> Result<()> {
        let terminal = self.find_handle(actor.task, actor.session, handle)?;
        owned(&terminal)?;
        if terminal.end_state().is_none() {
            return Err(
                Error::conflict("It is still running. Stop it first.").code("still-running")
            );
        }
        self.remove(&terminal).await;
        Ok(())
    }

    /// Terminals shared with this conversation and what it ran, newest first.
    /// Pass the last row's time and handle for more.
    pub async fn runs(
        &self,
        actor: Actor,
        before: Option<(Millis, String)>,
        limit: u32,
    ) -> Result<Vec<RunRow>> {
        let live = self.of_task(actor.task);
        let mut rows = Vec::new();
        if before.is_none() {
            for terminal in &live {
                let state = terminal.state();
                let shared = state.access.as_ref().filter(|access| access.shared);
                if shared.is_some_and(|access| access.session == actor.session) {
                    rows.push(row(terminal, &state));
                }
            }
        }
        for run in self.0.journal.recent(actor.task, actor.session, before, limit.min(100)).await? {
            let open = live.iter().find(|terminal| terminal.identity.generation == run.id);
            rows.push(match open {
                Some(terminal) => RunRow {
                    request_id: Some(run.request),
                    created_at: Some(run.created_at),
                    ..row(terminal, &terminal.state())
                },
                None => recorded(&run),
            });
        }
        Ok(rows)
    }

    /// What became of a request whose reply was lost.
    pub async fn run_by_request(&self, actor: Actor, request_id: &str) -> Result<Option<RunRow>> {
        let run = self.0.journal.by_request(actor.session, request_id.to_owned()).await?;
        Ok(run.map(|run| match self.find_handle(actor.task, actor.session, &run.id) {
            Ok(terminal) => RunRow {
                request_id: Some(run.request),
                created_at: Some(run.created_at),
                ..row(&terminal, &terminal.state())
            },
            Err(_) => recorded(&run),
        }))
    }

    /// Make way for a new run by closing the oldest one that has ended and that
    /// no person has looked at.
    async fn make_room(&self, task: TaskId) {
        let open = self.of_task(task);
        if open.len() < PER_TASK {
            return;
        }
        let done = open.iter().find(|terminal| {
            let state = terminal.state();
            matches!(terminal.identity.kind, Kind::Run { .. })
                && matches!(state.phase, Phase::Ended(..))
                && !state.seen
        });
        if let Some(done) = done {
            self.remove(done).await;
        }
    }
}

fn check_id(request_id: &str) -> Result<()> {
    let plain = |c: char| c.is_ascii_alphanumeric() || "._-:".contains(c);
    let valid = (1..=128).contains(&request_id.len()) && request_id.chars().all(plain);
    valid.then_some(()).ok_or_else(|| Error::invalid("Invalid request id."))
}

fn owned(terminal: &Terminal) -> Result<()> {
    let state = terminal.state();
    if state.access.as_ref().is_some_and(|access| access.shared) {
        return Err(Error::forbidden("This terminal belongs to the person.").code("not-yours"));
    }
    if state.keyboard == Keyboard::Person {
        return Err(
            Error::forbidden("The person has the keyboard of this terminal.").code("person-typing")
        );
    }
    Ok(())
}

/// The directory a command runs in: inside the checkout, whatever links say.
async fn confined(root: &Path, relative: &str) -> Result<PathBuf> {
    let outside = || {
        Error::invalid("Choose a directory inside the task's checkout.").code("outside-checkout")
    };
    let path = Path::new(relative);
    if path.is_absolute() || path.has_root() || relative.len() > 4096 {
        return Err(outside());
    }
    let gone = "The working directory does not exist.";
    let root = tokio::fs::canonicalize(root).await.context(ErrorKind::NotFound, gone)?;
    let target =
        tokio::fs::canonicalize(root.join(path)).await.context(ErrorKind::NotFound, gone)?;
    if !target.starts_with(&root) {
        return Err(outside());
    }
    Ok(plain_path(target))
}
/// Windows spells resolved paths `\\?\C:\...`, which many programs reject.
fn plain_path(path: PathBuf) -> PathBuf {
    match path.to_str().and_then(|text| text.strip_prefix(r"\\?\")) {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest.into(),
        _ => path,
    }
}

/// Write down how a run ended, with the end of its output.
async fn record_end(journal: Journal, terminal: Arc<Terminal>) {
    terminal.until_ended().await;
    let (run, code, detail, tail) = {
        let mut state = terminal.state();
        let Phase::Ended(run, code) = state.phase else { return };
        // What a person typed there is not for the agent to read later.
        let tail = if readable(&state) { tail(&mut state, TAIL) } else { String::new() };
        (run, code, state.detail.clone(), tail)
    };
    let id = terminal.identity.generation.clone();
    if let Err(error) = journal.finish(id, run, code, detail, tail).await {
        tracing::error!(?error, "the end of a command was not recorded");
    }
    terminal.state().recorded = true;
    terminal.changed();
}

/// Wait for what the agent asked for, or until the person takes the keyboard or
/// gives it back.
async fn wait(terminal: &Terminal, handle: &str, from: Position, until: Until, within: Duration) {
    /// Output usually comes in several pieces. Take them together.
    const TOGETHER: Duration = Duration::from_millis(40);
    const AT_MOST: Duration = Duration::from_millis(250);
    /// A shell, even a busy one, reads what was typed ahead within this time.
    const AHEAD: Duration = Duration::from_secs(1);
    let deadline = Instant::now() + within;
    let mut changes = terminal.changes();
    let mut first_seen: Option<Instant> = None;
    let allowed = readable(&terminal.state());
    if until == Until::Now {
        return;
    }
    loop {
        changes.borrow_and_update();
        let look_again = {
            let mut state = terminal.state();
            if matches!(state.phase, Phase::Ended(..))
                || revoked(&state, handle)
                || readable(&state) != allowed
            {
                return;
            }
            let quiet_since = Instant::from_std(state.quiet_since);
            if first_seen.is_none() && until != Until::End && has_news(&mut state, from) {
                first_seen = Some(Instant::now());
            }
            first_seen.map(|first| match until {
                Until::Quiet(pause) => {
                    let back = state.commands.prompt().is_some_and(|at| at > from.after);
                    quiet_since
                        + match (back, state.commands.is_untouched()) {
                            (true, true) => TOGETHER,
                            (true, false) => pause.min(AHEAD),
                            (false, _) => pause,
                        }
                }
                _ => (quiet_since + TOGETHER).min(first + AT_MOST),
            })
        };
        let next = look_again.unwrap_or(deadline).min(deadline);
        if next <= Instant::now() {
            return;
        }
        tokio::select! {
            _ = changes.changed() => {}
            () = tokio::time::sleep_until(next) => {}
        }
    }
}

/// Whether reading from this position would return anything.
fn has_news(state: &mut State, from: Position) -> bool {
    if !readable(state) || state.history.end() <= from.after {
        return false;
    }
    let after = from.after.max(floor(state));
    state.history.screen().has_news(after)
}
fn revoked(state: &State, handle: &str) -> bool {
    state.access.as_ref().is_none_or(|access| access.handle != handle)
}
fn readable(state: &State) -> bool {
    let shared = state.access.as_ref().is_some_and(|access| access.shared);
    shared || state.keyboard == Keyboard::Agent
}
fn floor(state: &State) -> u64 {
    state.access.as_ref().map_or(0, |access| access.floor)
}
/// Command metadata can contain text that has already scrolled out of
/// sight. Apply the same boundary as for the screen's history.
fn visible_command(state: &State, command: &crate::commands::Command) -> bool {
    let floor = floor(state);
    floor == 0 || command.output_start.is_some_and(|start| start > floor)
}
/// The end of what the agent may see.
fn tail(state: &mut State, limit: usize) -> String {
    let floor = floor(state);
    if state.history.end() == 0 {
        return String::new();
    }
    state.history.screen().tail(floor, usize::MAX, limit)
}

fn row(terminal: &Terminal, state: &State) -> RunRow {
    let row = terminal.row(state);
    let access = state.access.as_ref();
    let shared = access.is_some_and(|access| access.shared);
    let command = if shared {
        state
            .commands
            .current()
            .or(state.commands.last())
            .filter(|command| visible_command(state, command))
            .and_then(|command| command.command.clone())
    } else {
        row.command
    };
    RunRow {
        handle: access.map(|access| access.handle.clone()).unwrap_or_default(),
        terminal_id: Some(row.id),
        request_id: None,
        title: row.title,
        command,
        state: row.agent.as_ref().map_or(RunState::Running, |agent| agent.state),
        exit_code: if row.alive { None } else { row.exit_code },
        detail: state.detail.clone(),
        held: !shared && state.keyboard == Keyboard::Person,
        shared,
        services: row.services,
        created_at: None,
    }
}
fn recorded(run: &Run) -> RunRow {
    RunRow {
        handle: run.id.clone(),
        terminal_id: None,
        request_id: Some(run.request.clone()),
        title: run.title.clone(),
        command: Some(run.command.clone()).filter(|command| !command.is_empty()),
        state: run.state,
        exit_code: run.exit_code,
        detail: run.detail.clone(),
        held: false,
        shared: false,
        services: Vec::new(),
        created_at: Some(run.created_at),
    }
}

fn page(terminal: &Terminal, state: &mut State, look: Look, limit: usize) -> Page {
    let mut page = Page {
        run: row(terminal, state),
        text: String::new(),
        next: None,
        more: false,
        gap: false,
        tail: None,
        screen: None,
        waiting_for_input: false,
        last_command: None,
        archived: false,
    };
    if !readable(state) {
        return page;
    }
    let failed = page.run.state == RunState::Exited && page.run.exit_code != Some(0);
    match look {
        Look::Since(from) => {
            let mut from = from.unwrap_or_default();
            if from.after < floor(state) {
                from = Position { after: floor(state), skip: 0 };
            }
            let mut text = state.history.screen().changed(from, limit);
            if failed && text.more {
                // The reason is most likely at the end.
                let half = limit / 2;
                text = state.history.screen().changed(from, half);
                page.tail = Some(tail(state, limit - half));
            }
            page.next = Some(text.next.to_string());
            (page.text, page.more, page.gap) = (text.text, text.more, text.gap);
        }
        Look::Tail => {
            page.text = tail(state, limit);
            page.next = Some(Position { after: state.history.end(), skip: 0 }.to_string());
        }
        Look::Screen => {
            let screen = state.history.screen();
            page.next = Some(Position { after: screen.at(), skip: 0 }.to_string());
            page.screen = Some(screen.view(limit));
        }
    }
    if matches!(state.phase, Phase::Running(_)) {
        let at_prompt = state.commands.prompt().is_some();
        if at_prompt {
            page.last_command =
                state.commands.last().filter(|last| visible_command(state, last)).map(|last| {
                    LastCommand {
                        command: last.command.clone(),
                        exit_code: last.exit_code,
                        duration_ms: last.duration_ms,
                    }
                });
        }
        let quiet = state.quiet_since.elapsed() >= THINKING;
        let screen = state.history.screen();
        page.waiting_for_input = quiet && !at_prompt && screen.is_unfinished();
    }
    page
}

fn archived(run: Run, limit: usize) -> Page {
    let start = run.tail.len().saturating_sub(limit);
    Page {
        run: recorded(&run),
        text: run.tail[run.tail.ceil_char_boundary(start)..].to_owned(),
        next: None,
        more: false,
        gap: start > 0 || run.tail.len() + 4 >= TAIL,
        tail: None,
        screen: None,
        waiting_for_input: false,
        last_command: None,
        archived: true,
    }
}
