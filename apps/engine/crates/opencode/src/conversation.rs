//! One live conversation: carries facts to [`Turn`] and does what it asks for.

use crate::{
    http::{Failure, Reply},
    hub::{Delivery, Lease, Mail, NewSession},
    model::*,
    rules,
    turn::{Conclusion, Next, Setup, Turn, Using},
    wire::Wire,
};
use base::{Error, Life, Millis, Result};
use harness::{
    Conversation, Decision, Event, Events, Later, Launch, Mcp, Outcome, Prompt, Selection,
    SendError,
};
use parking_lot::Mutex;
use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{sync::Notify, time::Instant};

/// How long the server may take to say that it has a prompt.
const ACCEPTANCE: Duration = Duration::from_secs(60);
/// V1 saves the last words of a stopped run right after it says it is idle.
const LAST_WORDS: Duration = Duration::from_secs(2);
const STOPPING: Duration = Duration::from_secs(15);

pub struct Live {
    inner: Arc<Inner>,
}

struct Inner {
    lease: Lease,
    root: Id,
    launch: Launch,
    choices: Mutex<Choices>,
    turn: Mutex<Turn>,
    /// Something in `turn` changed.
    changed: Notify,
    /// Look whether the run is really going on.
    doubt: Notify,
    /// The server lost our tools. Connect them before the next prompt.
    tools_lost: AtomicBool,
    /// Set until the first prompt gives the session its title.
    untitled: AtomicBool,
    life: Life,
    events: Events,
}

#[derive(Clone)]
struct Choices {
    selection: Selection,
    mode: Option<String>,
    plan: bool,
}

impl Choices {
    fn using(&self) -> Using {
        Using {
            model: self.selection.model.clone(),
            effort: self.selection.effort.clone(),
            plan: self.plan,
        }
    }
}

pub async fn start(lease: Lease, launch: Launch, events: Events) -> Result<Live> {
    let choices = Choices {
        selection: launch.selection.clone(),
        mode: launch.permission_mode.clone(),
        plan: launch.plan,
    };
    check_mode(choices.mode.as_deref())?;
    let wire = lease.wire();
    let rules = rules::conversation(
        launch.session,
        choices.mode.as_deref(),
        choices.plan,
        &launch.extra_dirs,
    );
    let mut fresh = None;
    let root = match &launch.saved {
        None => {
            let made = lease.create(NewSession::Empty(rules)).await?;
            fresh.insert(made).id().clone()
        }
        Some(saved) => {
            let session = crate::history::session(wire, &saved.native_id).await?;
            if !same_directory(&session.directory, &lease.directory) {
                wire.relocate(&session.id, &lease.directory).await?;
            }
            wire.permit(&session.id, &lease.directory, choices.plan, &rules).await?;
            session.id
        }
    };
    if let Some(instructions) = &launch.instructions {
        wire.instruct(&root, instructions).await?;
    }
    let (servers, models, can_background, newest) = tokio::try_join!(
        lease.tool_servers(),
        lease.models(),
        async { Ok(wire.can_background(&lease.directory).await?) },
        async { Ok(wire.page(&root, None, 1).await?) },
    )?;
    let mail = lease.server.listen(&root);
    let edge = newest.messages.last().map(|(_, message)| (message.id.clone(), message.at));
    let turn = Turn::new(Setup {
        root: root.clone(),
        servers,
        limits: models.limits.clone(),
        can_background,
        edge,
        using: choices.using(),
    });
    let life = lease.life();
    let inner = Arc::new(Inner {
        untitled: AtomicBool::new(launch.saved.is_none()),
        tools_lost: AtomicBool::new(launch.mcp.is_some()),
        lease,
        root: root.clone(),
        launch,
        choices: Mutex::new(choices),
        turn: Mutex::new(turn),
        changed: Notify::new(),
        doubt: Notify::new(),
        life: life.clone(),
        events: events.clone(),
    });
    inner.connect_tools().await;
    if let Some(fresh) = fresh {
        fresh.keep();
    }
    events.send(Event::Bound { native_id: root.to_string(), state: None }).await;
    // It may differ from the general one: projects can bring their own.
    events.send(Event::Catalog(Arc::new(models.catalog.clone()))).await;
    life.spawn_graceful(run(inner.clone(), mail));
    Ok(Live { inner })
}

impl Drop for Live {
    fn drop(&mut self) {
        self.inner.life.token().cancel();
    }
}

pub fn check_mode(mode: Option<&str>) -> Result<()> {
    match mode {
        Some(mode) if !rules::MODES.contains(&mode) => {
            Err(Error::invalid(format!("OpenCode has no permission mode called {mode}.")))
        }
        _ => Ok(()),
    }
}

pub fn same_directory(a: &str, b: &str) -> bool {
    let plain = |path: &str| {
        let path = path.replace('\\', "/");
        let path = path.trim_end_matches('/');
        if cfg!(windows) { path.to_lowercase() } else { path.to_owned() }
    };
    plain(a) == plain(b)
}

/// The conversation's own task. It is the only one that applies facts.
async fn run(inner: Arc<Inner>, mut mail: Mail) {
    // A run may be going on already: V2 continues what a crash interrupted.
    inner.catch_up().await;
    let mut settling: Option<(Instant, Option<Outcome>)> = None;
    loop {
        let deadline = settling.as_ref().map(|(at, _)| *at);
        let patience = async {
            match deadline {
                Some(at) => tokio::time::sleep_until(at).await,
                None => std::future::pending().await,
            }
        };
        let (next, patience_over) = tokio::select! {
            biased;
            () = inner.life.until_end() => break,
            () = inner.events.closed() => break,
            delivery = mail.next() => match delivery {
                Delivery::Fact(session, fact) => {
                    (inner.turn.lock().apply(&session, fact), false)
                }
                Delivery::Gap => (inner.catch_up().await, false),
                Delivery::Reset => {
                    inner.tools_lost.store(inner.launch.mcp.is_some(), Ordering::Release);
                    continue;
                }
                Delivery::Down => return inner.lose_server().await,
            },
            () = patience => {
                let outcome = settling.take().and_then(|(_, outcome)| outcome);
                (Next::Settle(outcome), true)
            }
            () = inner.doubt.notified() => (inner.catch_up().await, false),
        };
        match next {
            Next::Nothing => {}
            Next::Look => inner.look(false, false).await,
            Next::Settle(outcome) => settling = inner.settle(outcome, patience_over).await,
        }
        if inner.turn.lock().busy {
            settling = None;
        }
        inner.report().await;
    }
    inner.finish(mail).await;
}

impl Inner {
    fn wire(&self) -> &Wire {
        self.lease.wire()
    }

    /// Send what the turn has to say. Waits while the session is behind.
    async fn report(&self) {
        let (events, orphans) = {
            let mut turn = self.turn.lock();
            (turn.take_events(), turn.take_orphans())
        };
        self.changed.notify_waiters();
        for event in events {
            self.events.send(event).await;
        }
        for (session, request) in orphans {
            // Settled already in V2, which is as good.
            let _ = self.reply(&session, &request, &Decision::Decline).await;
        }
    }

    /// Read the messages of this turn.
    async fn look(&self, gap: bool, last: bool) {
        let edge = self.turn.lock().edge().cloned();
        match crate::history::since(self.wire(), &self.root, edge.as_ref()).await {
            Ok(messages) => self.turn.lock().absorb(messages, gap, last),
            Err(error) => tracing::warn!(?error, "could not read an OpenCode session"),
        }
    }

    /// The run is over. Returns until when to wait if the turn is not.
    async fn settle(
        &self,
        outcome: Option<Outcome>,
        patience_over: bool,
    ) -> Option<(Instant, Option<Outcome>)> {
        self.look(false, true).await;
        let conclusion = self.turn.lock().conclude(outcome.clone(), patience_over);
        match conclusion {
            Conclusion::Ended => None,
            Conclusion::Wait => Some((Instant::now() + LAST_WORDS, outcome)),
            Conclusion::Again(dispatch) => {
                tracing::debug!("OpenCode skipped a prompt that joined a run as it ended");
                if let Err(failure) = self.wire().dispatch(&dispatch).await {
                    tracing::warn!(?failure, "could not repeat a prompt");
                }
                // If it still does nothing, the turn ends with an error.
                Some((Instant::now() + LAST_WORDS * 5, outcome))
            }
        }
    }

    /// Compare everything with the server after facts may have been missed.
    async fn catch_up(&self) -> Next {
        let wire = self.wire();
        let directory = &self.lease.directory;
        let read = async {
            // Who works is read last: a run that ends meanwhile is then seen
            // as over, with all its messages still to be read.
            let requests = wire.requests(directory).await?;
            let children = wire.children(&self.root).await?;
            let active = wire.active(directory).await?;
            Reply::Ok((requests, children, active))
        };
        let (requests, children, active) = match read.await {
            Ok(read) => read,
            Err(failure) => {
                tracing::warn!(?failure, "could not compare with OpenCode");
                return Next::Nothing;
            }
        };
        let next = {
            let mut turn = self.turn.lock();
            let next = turn.absorb_active(children, &active);
            turn.absorb_asks(requests, &active);
            next
        };
        if matches!(next, Next::Settle(_)) {
            return next;
        }
        if self.turn.lock().running {
            self.look(true, false).await;
        }
        Next::Nothing
    }

    async fn lose_server(&self) {
        let lost = self.turn.lock().abandon();
        self.report().await;
        let fault = self.lease.server.fault();
        let closed = match fault {
            Some(fault) if lost => Err(fault),
            None if lost => Err(Error::unavailable("OpenCode was stopped.").code("server-lost")),
            _ => Ok(()),
        };
        self.life.token().cancel();
        self.events.send(Event::Closed(closed)).await;
    }

    /// Stop what still runs, so that nothing goes on without an owner.
    async fn finish(&self, mut mail: Mail) {
        let tidy = async {
            let agents = {
                let mut turn = self.turn.lock();
                turn.stopping = true;
                let own = (turn.running || turn.is_sending()).then(|| self.root.clone());
                own.into_iter().chain(turn.running_agents()).collect::<Vec<_>>()
            };
            for session in agents {
                if let Err(failure) = self.wire().abort(&session).await {
                    tracing::warn!(?failure, "could not stop an OpenCode session");
                }
            }
            while self.turn.lock().running {
                let next = match mail.next().await {
                    Delivery::Fact(session, fact) => self.turn.lock().apply(&session, fact),
                    Delivery::Gap => self.catch_up().await,
                    Delivery::Reset => continue,
                    Delivery::Down => return,
                };
                if let Next::Settle(outcome) = next
                    && self.settle(outcome.clone(), false).await.is_some()
                {
                    tokio::time::sleep(LAST_WORDS / 4).await;
                    self.settle(outcome, true).await;
                }
                self.report().await;
            }
            if self.launch.mcp.is_some() {
                let name = rules::server_name(self.launch.session);
                let _ = self.wire().attach(&self.lease.directory, &name, None).await;
            }
        };
        if tokio::time::timeout(STOPPING, tidy).await.is_err() {
            tracing::warn!("an OpenCode session did not stop in time");
        }
        self.turn.lock().abandon();
        self.report().await;
        self.events.send(Event::Closed(Ok(()))).await;
    }

    async fn connect_tools(&self) {
        let Some(mcp) = &self.launch.mcp else { return };
        if !self.tools_lost.swap(false, Ordering::AcqRel) {
            return;
        }
        let name = rules::server_name(self.launch.session);
        // Without them the agent can still work, so this is not fatal.
        if let Err(failure) = self.attach(&name, mcp).await {
            self.tools_lost.store(true, Ordering::Release);
            tracing::warn!(?failure, "OpenCode has no access to Elevenex's tools");
        }
    }
    async fn attach(&self, name: &str, mcp: &Mcp) -> Reply<()> {
        self.wire().attach(&self.lease.directory, name, Some(mcp)).await
    }

    fn end(&self) -> Error {
        Error::conflict("This conversation is closed.").code("closed")
    }

    /// What the prompt asks for: a command, a skill, or an answer.
    async fn action(&self, text: &str) -> Result<Action> {
        let Some(rest) = text.strip_prefix('/') else { return Ok(Action::Prompt) };
        let (name, arguments) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
        if name == "compact" {
            return Ok(Action::Compact);
        }
        // Text may well begin with a path.
        let known = self.wire().commands(&self.lease.directory).await?;
        let known = known.into_iter().find(|command| command.name == name);
        Ok(known.map_or(Action::Prompt, |command| {
            self.wire().action(command, arguments.trim().to_owned())
        }))
    }

    async fn deliver(self: &Arc<Self>, prompt: Prompt, steered: bool) -> Result<(), SendError> {
        let refused = SendError::Refused;
        if self.life.ended() || self.lease.server.is_down() {
            return Err(refused(self.end()));
        }
        let action = self.action(&prompt.text).await.map_err(refused)?;
        if steered && action != Action::Prompt {
            let error = Error::conflict("OpenCode runs a command only as a turn of its own.");
            return Err(refused(error.code("needs-own-turn")));
        }
        self.connect_tools().await;
        if self.untitled.swap(false, Ordering::AcqRel) {
            // For the person's own list of sessions in a terminal.
            let title = prompt.text.trim().lines().next().unwrap_or("Elevenex");
            let _ = self.wire().rename(&self.root, base::clip(title, 80).text).await;
        }
        let choices = self.choices.lock().clone();
        let mut model = choices.selection.model;
        if action == Action::Compact && model.is_none() {
            let models = self.lease.models().await.map_err(refused)?;
            model = self.turn.lock().model().or_else(|| models.catalog.default_model.clone());
        }
        let message = message_id(&prompt.id, Millis::now());
        let dispatch = Arc::new(Dispatch {
            session: self.root.clone(),
            directory: self.lease.directory.clone(),
            parts: parts(&prompt, &message),
            message: message.clone(),
            action,
            plan: choices.plan,
            model,
            effort: choices.selection.effort,
            instructions: self.launch.instructions.clone(),
        });
        let accepted = self.turn.lock().register(prompt.id, dispatch.clone(), steered);
        // On its own task: a caller that gives up must not cut the request off
        // half-way, and some requests last as long as the turn.
        let inner = self.clone();
        self.life.spawn(async move { inner.request(&dispatch).await });
        match tokio::time::timeout(ACCEPTANCE, accepted).await {
            Ok(Ok(result)) => result,
            // Dropped with the conversation, when nobody could tell any more.
            Ok(Err(_)) => Err(SendError::Unknown(self.end())),
            Err(_) => {
                if let Ok(true) = self.wire().has_prompt(&self.root, &message).await {
                    self.turn.lock().accept(&message);
                    return Ok(());
                }
                let error = Error::timeout("OpenCode did not confirm the prompt.");
                self.turn.lock().reject(&message, SendError::Unknown(error.duplicate()));
                Err(SendError::Unknown(error))
            }
        }
    }

    async fn request(&self, dispatch: &Dispatch) {
        let message = &dispatch.message;
        match self.wire().dispatch(dispatch).await {
            Ok(Taken::Yes) => self.turn.lock().accept(message),
            Ok(Taken::Unproven) => {}
            Err(Failure::Lost(error)) => self.look_up(message, error).await,
            Err(failure) => self.turn.lock().reject(message, SendError::Refused(failure.into())),
        }
        self.changed.notify_waiters();
    }

    /// The answer was lost, so ask what became of the prompt.
    async fn look_up(&self, message: &str, error: Error) {
        for wait in [50, 500, 2000] {
            tokio::time::sleep(Duration::from_millis(wait)).await;
            if let Ok(true) = self.wire().has_prompt(&self.root, message).await {
                self.turn.lock().accept(message);
                return;
            }
        }
        // It is not there now, which does not prove that it never will be.
        self.turn.lock().reject(message, SendError::Unknown(error));
    }

    /// Wait until `done`, or fail after `limit`.
    async fn wait_for(&self, limit: Duration, done: impl Fn(&Turn) -> bool) -> bool {
        let wait = async {
            loop {
                let changed = self.changed.notified();
                tokio::pin!(changed);
                changed.as_mut().enable();
                if done(&self.turn.lock()) {
                    return true;
                }
                tokio::select! {
                    () = changed => {}
                    () = self.life.until_end() => return false,
                }
            }
        };
        tokio::time::timeout(limit, wait).await.unwrap_or(false)
    }

    async fn permit(&self, choices: &Choices) -> Result<()> {
        let extra: &[PathBuf] = &self.launch.extra_dirs;
        let mode = choices.mode.as_deref();
        let rules = rules::conversation(self.launch.session, mode, choices.plan, extra);
        self.wire().permit(&self.root, &self.lease.directory, choices.plan, &rules).await?;
        Ok(())
    }

    async fn interrupt(self: &Arc<Self>) -> Result<()> {
        // A prompt on its way would start right after we stopped nothing.
        self.wait_for(STOPPING, |turn| !turn.is_sending() && (turn.busy || !turn.running)).await;
        {
            let mut turn = self.turn.lock();
            if !turn.running {
                return Ok(());
            }
            turn.stopping = true;
        }
        if let Err(failure) = self.wire().abort(&self.root).await {
            self.turn.lock().stopping = false;
            return Err(failure.into());
        }
        // It says so in an event. Ask if that does not come.
        let inner = self.clone();
        self.life.spawn(async move {
            if !inner.wait_for(LAST_WORDS * 2, |turn| !turn.running).await {
                inner.doubt.notify_one();
            }
        });
        Ok(())
    }

    async fn decide(&self, id: &str, decision: Decision) -> Result<()> {
        let gone =
            || Error::conflict("This question no longer needs an answer.").code("not-pending");
        let (session, request) = self.turn.lock().take_ask(id).ok_or_else(gone)?;
        match self.reply(&session, &request, &decision).await {
            Ok(()) => Ok(()),
            Err(failure) if failure.is_missing() => Err(gone()),
            Err(failure) => {
                self.turn.lock().restore_ask(session, request);
                Err(failure.into())
            }
        }
    }

    async fn reply(&self, session: &str, request: &Request, decision: &Decision) -> Reply<()> {
        let (wire, directory, id) = (self.wire(), &self.lease.directory, &request.id);
        let wrong = || Failure::Unsent(Error::invalid("This is not an answer to the question."));
        match &request.kind {
            RequestKind::Permission { .. } => {
                let (verdict, reason) = match decision {
                    Decision::Approve { always: true } => (Verdict::Always, None),
                    Decision::Approve { always: false } => (Verdict::Once, None),
                    Decision::Deny { reason } => (Verdict::Reject, reason.as_deref()),
                    Decision::Decline => (Verdict::Reject, None),
                    Decision::Answers(_) => return Err(wrong()),
                };
                wire.permission(session, directory, id, verdict, reason).await
            }
            RequestKind::Form { fields, .. } => {
                let answers = match decision {
                    Decision::Answers(answers) => Some(&answers[..]),
                    // The page was opened.
                    Decision::Approve { .. }
                        if fields.iter().all(|field| field.kind == FieldKind::Link) =>
                    {
                        Some(&[][..])
                    }
                    Decision::Approve { .. } => return Err(wrong()),
                    Decision::Deny { .. } | Decision::Decline => None,
                };
                wire.answer(session, directory, id, fields, answers).await
            }
        }
    }

    async fn stop_work(&self, id: &str) -> Result<()> {
        if !self.turn.lock().is_agent_running(id) {
            return Err(Error::conflict("This agent is not running any more.").code("not-running"));
        }
        self.wire().abort(id).await?;
        if self.wait_for(STOPPING, |turn| !turn.is_agent_running(id)).await {
            return Ok(());
        }
        self.doubt.notify_one();
        Err(Error::timeout("OpenCode did not confirm that the agent stopped."))
    }
}

/// V1 orders messages created in the same millisecond by id, so ours begin
/// with the time as its own do. The rest is our prompt's id, which makes every
/// later copy of the message recognizable.
pub fn message_id(prompt: &str, at: Millis) -> Id {
    let time = (u64::try_from(at.0).unwrap_or_default() << 12) & 0xffff_ffff_ffff;
    let rest: String = prompt.chars().filter(char::is_ascii_alphanumeric).collect();
    format!("msg_{time:012x}{rest}").into()
}

fn parts(prompt: &Prompt, message: &str) -> Vec<Part> {
    // Known in advance, so that sending twice replaces instead of adding.
    let id = |index: usize| Id::from(format!("prt_{}{index:03}", &message[4..]));
    let pictures = prompt.images.iter().map(|image| {
        PartKind::Picture(Picture { mime: image.mime.clone(), data: image.data.clone() })
    });
    std::iter::once(PartKind::Text(prompt.text.clone()))
        .chain(pictures)
        .enumerate()
        .map(|(index, kind)| Part { id: id(index), kind })
        .collect()
}

impl Conversation for Live {
    fn send(&self, prompt: Prompt) -> Later<'_, Result<(), SendError>> {
        Box::pin(self.inner.deliver(prompt, false))
    }

    fn steer(&self, prompt: Prompt) -> Later<'_, Result<(), SendError>> {
        Box::pin(async move {
            if !self.inner.turn.lock().running {
                let error = Error::conflict("The turn ended before the message arrived.");
                return Err(SendError::Refused(error.code("no-turn")));
            }
            self.inner.deliver(prompt, true).await
        })
    }

    fn interrupt(&self) -> Later<'_, Result<()>> {
        Box::pin(self.inner.interrupt())
    }

    fn select(&self, selection: Selection) -> Later<'_, Result<()>> {
        Box::pin(async move {
            let mut choices = self.inner.choices.lock();
            choices.selection = selection;
            self.inner.turn.lock().choose(choices.using());
            Ok(())
        })
    }

    fn set_permission_mode(&self, mode: String) -> Later<'_, Result<()>> {
        Box::pin(async move {
            check_mode(Some(&mode))?;
            let wanted = Choices { mode: Some(mode), ..self.inner.choices.lock().clone() };
            self.inner.permit(&wanted).await?;
            self.inner.choices.lock().mode = wanted.mode;
            Ok(())
        })
    }

    fn set_plan(&self, enabled: bool) -> Later<'_, Result<()>> {
        Box::pin(async move {
            let wanted = Choices { plan: enabled, ..self.inner.choices.lock().clone() };
            self.inner.permit(&wanted).await?;
            let mut choices = self.inner.choices.lock();
            choices.plan = enabled;
            self.inner.turn.lock().choose(choices.using());
            Ok(())
        })
    }

    fn decide(&self, id: Arc<str>, decision: Decision) -> Later<'_, Result<()>> {
        Box::pin(async move { self.inner.decide(&id, decision).await })
    }

    fn stop_work(&self, id: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async move { self.inner.stop_work(&id).await })
    }

    fn background(&self, id: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async move {
            if !self.inner.turn.lock().is_agent_running(&id) {
                return Err(Error::conflict("This agent is not running any more."));
            }
            Ok(self.inner.wire().background(&self.inner.root).await?)
        })
    }

    fn close(&self) -> Later<'_, ()> {
        Box::pin(async move {
            self.inner.life.close(STOPPING + Duration::from_secs(5)).await;
        })
    }
}
