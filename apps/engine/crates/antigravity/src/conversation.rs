//! A live conversation: one session of the shared process.
//!
//! One task owns everything known about the turn. Finished items come from the
//! CLI's step log (see `transcript`); the stream says when to look there and
//! supplies text while a step is being written.

use base::{Error, Life, Millis, Result, clip};
use harness::{
    Ask, Body, ContextUsage, Conversation, Decision, Event, Events, Item, ItemId, Later, Launch,
    ModelQuota, Outcome, Prompt, Selection, SendError, Settings, Work,
};
use parking_lot::Mutex;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{Value, json};
use std::{path::PathBuf, sync::Arc, time::Duration};
use tokio::{
    sync::{mpsc, oneshot, watch},
    time::{Instant, sleep, sleep_until},
};

use crate::{
    asks::{self, Permission, Reply},
    connection::{Failure, Fault, Inbox, Incoming, gone, text},
    history::{Lines, parse},
    options::{Options, Select},
    quota::exhaustion,
    server::Server,
    transcript::{Projector, text_id, thinking_id},
};

/// Runs every tool without asking. Ours, not the CLI's: it is the default mode
/// with each request granted once.
pub const FULL_ACCESS: &str = harness::UNRESTRICTED;
const DEFAULT: &str = "default";
const PLAN: &str = "plan";

/// The log trails the stream by a few milliseconds.
const LOG_LAG: Duration = Duration::from_millis(250);
const STOP_LIMIT: Duration = Duration::from_secs(10);
const CLOSE_LIMIT: Duration = Duration::from_secs(3);

type Sent = Result<(), SendError>;

enum Request {
    Send(Prompt, oneshot::Sender<Sent>),
    Steer(Prompt, oneshot::Sender<Sent>),
    Interrupt(oneshot::Sender<Result<()>>),
    Select(Selection, oneshot::Sender<Result<()>>),
    Mode(String, oneshot::Sender<Result<()>>),
    Plan(bool, oneshot::Sender<Result<()>>),
    Decide(Arc<str>, Decision, oneshot::Sender<Result<()>>),
    Close(oneshot::Sender<()>),
}

/// Dropping it ends the session.
pub struct Handle(mpsc::Sender<Request>);

fn unsupported(what: &'static str) -> Error {
    Error::invalid(what).code("unsupported")
}
fn no_turn() -> Error {
    Error::conflict("The turn has already ended.").code("no-turn")
}

impl Handle {
    async fn deliver(&self, make: impl FnOnce(oneshot::Sender<Sent>) -> Request) -> Sent {
        let (reply, answer) = oneshot::channel();
        if self.0.send(make(reply)).await.is_err() {
            return Err(SendError::Refused(gone()));
        }
        // The driver answers everything it takes, unless it is torn down.
        answer.await.unwrap_or_else(|_| Err(SendError::Unknown(gone())))
    }
    async fn ask(&self, make: impl FnOnce(oneshot::Sender<Result<()>>) -> Request) -> Result<()> {
        let (reply, answer) = oneshot::channel();
        self.0.send(make(reply)).await.map_err(|_| gone())?;
        answer.await.unwrap_or_else(|_| Err(gone()))
    }
}

impl Conversation for Handle {
    fn send(&self, prompt: Prompt) -> Later<'_, Sent> {
        Box::pin(self.deliver(|reply| Request::Send(prompt, reply)))
    }
    fn steer(&self, prompt: Prompt) -> Later<'_, Sent> {
        Box::pin(self.deliver(|reply| Request::Steer(prompt, reply)))
    }
    fn interrupt(&self) -> Later<'_, Result<()>> {
        Box::pin(self.ask(Request::Interrupt))
    }
    fn select(&self, selection: Selection) -> Later<'_, Result<()>> {
        Box::pin(self.ask(|reply| Request::Select(selection, reply)))
    }
    fn set_permission_mode(&self, mode: String) -> Later<'_, Result<()>> {
        Box::pin(self.ask(|reply| Request::Mode(mode, reply)))
    }
    fn set_plan(&self, enabled: bool) -> Later<'_, Result<()>> {
        Box::pin(self.ask(move |reply| Request::Plan(enabled, reply)))
    }
    fn decide(&self, id: Arc<str>, decision: Decision) -> Later<'_, Result<()>> {
        Box::pin(self.ask(|reply| Request::Decide(id, decision, reply)))
    }
    fn stop_work(&self, _id: Arc<str>) -> Later<'_, Result<()>> {
        let text = "Antigravity can only stop its background work together with the turn.";
        Box::pin(async move { Err(unsupported(text)) })
    }
    fn background(&self, _id: Arc<str>) -> Later<'_, Result<()>> {
        let text = "Antigravity decides by itself what runs in the background.";
        Box::pin(async move { Err(unsupported(text)) })
    }
    fn close(&self) -> Later<'_, ()> {
        Box::pin(async {
            let (reply, done) = oneshot::channel();
            if self.0.send(Request::Close(reply)).await.is_ok() {
                let _ = done.await;
            }
        })
    }
}

/// A prompt on its way. The agent does not confirm it; the first thing it does
/// about it is the proof.
struct Outgoing {
    ticket: u64,
    prompt: Arc<str>,
    /// Taken when it is known to have arrived.
    reply: Option<oneshot::Sender<Sent>>,
    /// Its step is in the log.
    seen: bool,
    /// Replies can arrive in a different order from the prompts.
    outcome: Option<Outcome>,
    /// Commands of the CLI may leave no trace in the log.
    command: bool,
}

#[derive(Default)]
struct Turn {
    stopping: bool,
    /// The agent started it, so no answer will mark its end.
    own: bool,
}

/// Text being streamed for a step that is not in the log yet.
struct Stream {
    step: Option<u64>,
    id: ItemId,
    text: String,
}

struct OpenAsk {
    request: Value,
    reply: Reply,
}

/// How often to look at the log while waiting for something only it tells.
struct Watch {
    at: Instant,
    wait: Duration,
}
impl Watch {
    const FIRST: Duration = Duration::from_millis(10);
    const LAST: Duration = Duration::from_millis(500);

    fn new() -> Self {
        Self { at: Instant::now() + Self::FIRST, wait: Self::FIRST }
    }
    fn later(&mut self) {
        self.wait = (self.wait * 2).min(Self::LAST);
        self.at = Instant::now() + self.wait;
    }
}

/// Ids of the conversations that are open, for judging a subagent's state.
pub type Live = Arc<Mutex<FxHashSet<String>>>;

struct Driver {
    server: Arc<Server>,
    id: String,
    inbox: Inbox,
    requests: mpsc::Receiver<Request>,
    events: Events,
    quota: watch::Receiver<Option<ModelQuota>>,
    log: PathBuf,
    offset: u64,
    /// The newest step in the log.
    logged: Option<u64>,
    /// The newest reply in the log called no tool: the agent has stopped.
    stopped: bool,
    projector: Projector,
    cwd: PathBuf,
    options: Options,
    wanted: Selection,
    mode: String,
    plan: bool,
    turn: Option<Turn>,
    outgoing: Vec<Outgoing>,
    stream: Option<Stream>,
    /// The stream's ids of tool calls, and ours.
    calls: FxHashMap<String, Arc<str>>,
    asks: FxHashMap<Arc<str>, OpenAsk>,
    work: Vec<Work>,
    watch: Option<Watch>,
    stop_by: Option<Instant>,
    closing: Option<oneshot::Sender<()>>,
    live: Live,
}

impl Drop for Driver {
    fn drop(&mut self) {
        self.live.lock().remove(&self.id);
    }
}

impl crate::Antigravity {
    pub(super) async fn open(
        &self,
        launch: Launch,
        events: Events,
    ) -> Result<Arc<dyn Conversation>> {
        let mode = launch.permission_mode.unwrap_or_else(|| DEFAULT.into());
        if !self.info.permission_modes.contains(&mode.as_str()) {
            return Err(
                Error::invalid(format!("Antigravity has no mode {mode}.")).code("unknown-mode")
            );
        }
        let brain = self.servers.brain().await?;
        let server = self.servers.get().await?;
        let mut params = crate::session(&launch.cwd);
        if let Some(mcp) = &launch.mcp {
            let bearer = format!("Bearer {}", mcp.token);
            params["mcpServers"] = json!([{
                "type": "http", "name": "elevenex", "url": mcp.url,
                "headers": [{ "name": "Authorization", "value": bearer }],
            }]);
        }
        if !launch.extra_dirs.is_empty() {
            params["additionalDirectories"] = json!(launch.extra_dirs);
        }
        if let Some(instructions) = &launch.instructions {
            params["_meta"] =
                json!({ "antigravity": { "systemPrompt": { "append": instructions } } });
        }
        let method = match &launch.saved {
            Some(saved) => {
                params["sessionId"] = saved.native_id.as_str().into();
                "session/resume"
            }
            None => "session/new",
        };
        let opened = server.connection.open(method, params).await;
        let (id, opened, inbox) = opened.map_err(|failure| {
            // A conversation it does not have is reported as unreadable.
            match failure {
                Failure::Fault(fault) if fault.message.contains("Failed to read session") => {
                    Failure::Fault(Fault { code: -32002, ..fault }).into()
                }
                failure => crate::refused(&self.servers, failure),
            }
        })?;
        let state = launch.saved.and_then(|saved| saved.state);
        events.send(Event::Bound { native_id: id.clone(), state }).await;
        let log = crate::history::log(&brain, &id)?;
        let (sender, requests) = mpsc::channel(32);
        self.live.lock().insert(id.clone());
        let mut driver = Driver {
            quota: server.quotas.watch(),
            live: self.live.clone(),
            options: crate::observe(&server, &opened),
            server,
            id,
            inbox,
            requests,
            events,
            log,
            offset: 0,
            logged: None,
            stopped: true,
            projector: Projector::default(),
            cwd: launch.cwd,
            wanted: launch.selection,
            mode,
            plan: launch.plan,
            turn: None,
            outgoing: Vec::new(),
            stream: None,
            calls: FxHashMap::default(),
            asks: FxHashMap::default(),
            work: Vec::new(),
            watch: None,
            stop_by: None,
            closing: None,
        };
        driver.skip_history().await?;
        driver.report_defaults().await;
        let quota = driver.quota.borrow_and_update().clone();
        if let Some(quota) = quota {
            driver.events.send(Event::ModelQuota(quota)).await;
        }
        // Graceful, so that ending the engine closes the session first.
        self.life.spawn_graceful(driver.run(self.life.clone()));
        Ok(Arc::new(Handle(sender)))
    }
}

impl Driver {
    async fn run(mut self, life: Life) {
        let outcome = loop {
            let watch = self.watch.as_ref().map(|watch| watch.at);
            let deadline = self.stop_by.into_iter().chain(watch).min();
            tokio::select! {
                request = self.requests.recv() => match request {
                    Some(Request::Close(done)) => {
                        self.closing = Some(done);
                        break Ok(());
                    }
                    Some(request) => self.request(request).await,
                    // Nobody holds the conversation any more.
                    None => return self.server.connection.leave(&self.id),
                },
                incoming = self.inbox.recv() => match incoming {
                    Some(incoming) => self.incoming(incoming).await,
                    None => break self.lost(),
                },
                changed = self.quota.changed() => {
                    let quota = self.quota.borrow_and_update().clone();
                    if let (Ok(()), Some(quota)) = (changed, quota) {
                        self.events.send(Event::ModelQuota(quota)).await;
                    }
                }
                () = sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {
                    if self.stop_by.is_some_and(|at| at <= Instant::now()) && !self.give_up().await {
                        let text = "Antigravity did not stop, so the conversation was closed.";
                        break Err(Error::timeout(text).code("agent-stuck"));
                    }
                    self.look().await;
                }
                () = life.until_end() => break Ok(()),
                () = self.events.closed() => return self.server.connection.leave(&self.id),
            }
        };
        if outcome.is_ok() {
            self.settle().await;
        }
        for outgoing in &mut self.outgoing {
            if let Some(reply) = outgoing.reply.take() {
                let _ = reply.send(Err(SendError::Unknown(gone())));
            }
        }
        if !self.server.connection.ended() {
            let session = json!({ "sessionId": self.id });
            if let Err(error) = self.server.connection.request("session/close", session).await {
                tracing::debug!(?error, "Antigravity did not close a session");
            }
        }
        self.events.send(Event::Closed(outcome)).await;
        if let Some(done) = self.closing.take() {
            let _ = done.send(());
        }
    }

    /// Stop a running turn before leaving, so that its end is recorded.
    async fn settle(&mut self) {
        if self.turn.is_none() || self.interrupt().await.is_err() {
            return;
        }
        let limit = Instant::now() + CLOSE_LIMIT;
        while self.turn.is_some() {
            let wait = self.watch.as_ref().map_or(limit, |watch| watch.at.min(limit));
            match tokio::time::timeout_at(wait, self.inbox.recv()).await {
                Ok(Some(incoming)) => self.incoming(incoming).await,
                Err(_) if Instant::now() < limit => self.look().await,
                _ => self.end(Outcome::Interrupted).await,
            }
        }
    }

    /// The process is gone. An idle session has lost nothing.
    fn lost(&self) -> Result<()> {
        let busy = self.turn.is_some() || !self.outgoing.is_empty() || !self.work.is_empty();
        if busy { Err(gone()) } else { Ok(()) }
    }

    // Requests from the engine.

    async fn request(&mut self, request: Request) {
        match request {
            Request::Send(prompt, reply) => {
                if self.turn.is_some() || !self.outgoing.is_empty() {
                    let error = Error::conflict("Antigravity is still working.").code("busy");
                    let _ = reply.send(Err(SendError::Refused(error)));
                } else if let Err(error) = self.configure().await {
                    let _ = reply.send(Err(SendError::Refused(error)));
                } else {
                    self.prompt(prompt, reply);
                }
            }
            Request::Steer(prompt, reply) => match &self.turn {
                Some(turn) if !turn.stopping => self.prompt(prompt, reply),
                _ => drop(reply.send(Err(SendError::Refused(no_turn())))),
            },
            Request::Interrupt(reply) => {
                let _ = reply.send(self.interrupt().await);
            }
            Request::Select(selection, reply) => {
                // Taken up by the next prompt.
                self.wanted = selection;
                let _ = reply.send(Ok(()));
            }
            // Plan mode hides the other one, which must be valid all the same.
            Request::Mode(mode, reply) if !self.offers_mode(&mode) => {
                let text = format!("This account does not offer the mode {mode}.");
                let _ = reply.send(Err(Error::invalid(text).code("unknown-mode")));
            }
            Request::Mode(mode, reply) => {
                let earlier = std::mem::replace(&mut self.mode, mode);
                let outcome = self.apply_mode().await;
                if outcome.is_err() {
                    self.mode = earlier;
                }
                let _ = reply.send(outcome);
            }
            Request::Plan(enabled, reply) => {
                let earlier = std::mem::replace(&mut self.plan, enabled);
                let outcome = self.apply_mode().await;
                if outcome.is_err() {
                    self.plan = earlier;
                }
                let _ = reply.send(outcome);
            }
            Request::Decide(id, decision, reply) => {
                let _ = reply.send(self.decide(&id, decision));
            }
            // Handled by the loop, which it ends.
            Request::Close(done) => self.closing = Some(done),
        }
    }

    fn prompt(&mut self, prompt: Prompt, reply: oneshot::Sender<Sent>) {
        let mut blocks = vec![json!({ "type": "text", "text": prompt.text })];
        blocks.extend(
            prompt.images.iter().map(
                |image| json!({ "type": "image", "mimeType": image.mime, "data": image.data }),
            ),
        );
        match self.server.connection.prompt(&self.id, blocks) {
            Ok(ticket) => self.outgoing.push(Outgoing {
                ticket,
                command: prompt.text.trim_start().starts_with('/'),
                prompt: prompt.id,
                reply: Some(reply),
                seen: false,
                outcome: None,
            }),
            Err(failure) => drop(reply.send(Err(SendError::Refused(failure.into())))),
        }
        self.watch = Some(Watch::new());
    }

    async fn configure(&mut self) -> Result<()> {
        let Selection { model, effort, .. } = self.wanted.clone();
        self.choose(|options| &options.model, model, "model").await?;
        self.choose(|options| &options.effort, effort, "effort").await?;
        self.apply_mode().await
    }

    async fn choose(
        &mut self,
        which: fn(&Options) -> &Select,
        value: Option<String>,
        name: &str,
    ) -> Result<()> {
        let select = which(&self.options);
        // Without a choice the session keeps what it has.
        let Some(value) = value.filter(|value| select.current.as_ref() != Some(value)) else {
            return Ok(());
        };
        if !select.offers(&value) {
            let text = format!("Antigravity does not offer the {name} {value} here.");
            return Err(Error::invalid(text).code(format!("unknown-{name}")));
        }
        let params = json!({ "sessionId": self.id, "configId": select.id, "value": value });
        let set = self.server.connection.request("session/set_config_option", params).await?;
        // A model brings its own efforts, so take the whole answer.
        self.options.update(&set["configOptions"]);
        if which(&self.options).current.as_ref() != Some(&value) {
            let text = format!("Antigravity did not accept the {name} {value}.");
            return Err(Error::invalid(text).code(format!("unknown-{name}")));
        }
        Ok(())
    }

    fn offers_mode(&self, mode: &str) -> bool {
        matches!(mode, DEFAULT | FULL_ACCESS) || self.options.mode.offers(mode)
    }

    async fn apply_mode(&mut self) -> Result<()> {
        let mode = match self.mode.as_str() {
            _ if self.plan => PLAN,
            FULL_ACCESS => DEFAULT,
            mode => mode,
        };
        if mode == DEFAULT && self.options.mode.values.is_empty() {
            return Ok(());
        }
        self.choose(|options| &options.mode, Some(mode.to_owned()), "mode").await
    }

    async fn interrupt(&mut self) -> Result<()> {
        if self.turn.is_none() && self.outgoing.is_empty() {
            return Err(Error::conflict("Antigravity is not working.").code("no-turn"));
        }
        if let Some(turn) = &mut self.turn {
            turn.stopping = true;
        }
        self.stop_by.get_or_insert_with(|| Instant::now() + STOP_LIMIT);
        self.server.connection.notify("session/cancel", json!({ "sessionId": self.id }));
        self.withdraw().await;
        self.watch = Some(Watch::new());
        Ok(())
    }

    /// The stop took too long. False if only closing the session can end it.
    async fn give_up(&mut self) -> bool {
        self.stop_by = None;
        let answered = self.outgoing.iter().all(|outgoing| outgoing.outcome.is_some());
        if answered {
            self.end(Outcome::Interrupted).await;
        }
        answered
    }

    fn decide(&mut self, id: &Arc<str>, decision: Decision) -> Result<()> {
        let gone = || Error::conflict("This question is no longer open.").code("not-pending");
        let ask = self.asks.get(id).ok_or_else(gone)?;
        let answer = asks::answer(&ask.reply, decision)?;
        self.server.connection.respond(&ask.request, answer);
        self.asks.remove(id);
        Ok(())
    }

    async fn withdraw(&mut self) {
        for (id, ask) in std::mem::take(&mut self.asks) {
            self.server.connection.respond(&ask.request, asks::cancelled(&ask.reply));
            self.events.send(Event::Withdrawn { id }).await;
        }
    }

    // The turn.

    async fn begin(&mut self, prompt: Option<Arc<str>>) {
        let stopping = self.stop_by.is_some();
        self.turn = Some(Turn { stopping, own: prompt.is_none() });
        self.stopped = false;
        self.events.send(Event::TurnStarted { prompt }).await;
    }

    /// The agent reacted, so it has every prompt written before this.
    async fn arrived(&mut self) {
        for index in 0..self.outgoing.len() {
            let Some(reply) = self.outgoing[index].reply.take() else { continue };
            let _ = reply.send(Ok(()));
            if self.turn.is_none() {
                let prompt = self.outgoing[index].prompt.clone();
                self.begin(Some(prompt)).await;
            }
        }
    }

    async fn end(&mut self, outcome: Outcome) {
        self.outgoing.clear();
        self.stream = None;
        self.calls.clear();
        (self.stop_by, self.watch) = (None, None);
        self.withdraw().await;
        self.projector.settle(outcome == Outcome::Interrupted);
        self.report_work().await;
        if self.turn.take().is_some() {
            self.events.send(Event::TurnEnded { outcome }).await;
        }
    }

    async fn answered(&mut self, ticket: u64, outcome: Result<Value, Fault>) {
        let Some(position) = self.outgoing.iter().position(|sent| sent.ticket == ticket) else {
            return;
        };
        let answer = match outcome {
            Ok(answer) => answer,
            Err(fault) => {
                if let Some(reply) = self.outgoing[position].reply.take() {
                    self.outgoing.remove(position);
                    let _ = reply.send(Err(SendError::Refused(Failure::Fault(fault).into())));
                    return;
                }
                let message = Error::from(Failure::Fault(fault)).message().to_owned();
                return self.end(Outcome::Failed { message }).await;
            }
        };
        self.outgoing[position].outcome = Some(match answer["stopReason"].as_str() {
            Some("cancelled") => Outcome::Interrupted,
            Some("refusal") => Outcome::Failed { message: "The model declined to answer.".into() },
            _ => Outcome::Done,
        });
        // Also when it answers an earlier prompt: that is how the agent takes
        // one that joins the turn.
        self.arrived().await;
        if self.outgoing.iter().any(|sent| sent.outcome.is_none()) {
            return;
        }
        self.wait_for(|driver| {
            let written =
                |stream: &Stream| stream.step.is_none_or(|step| driver.logged >= Some(step));
            driver.stream.as_ref().is_none_or(written)
                && driver.outgoing.iter().all(|sent| sent.seen || sent.command)
        })
        .await;
        let Some(mut outcome) = self.outgoing.last_mut().and_then(|sent| sent.outcome.take())
        else {
            return;
        };
        if let Some(message) = self.failure().await
            && outcome != Outcome::Interrupted
        {
            outcome = Outcome::Failed { message };
        }
        self.judge_quota(&outcome);
        self.end(outcome).await;
    }

    /// A failure is streamed as text marked with a warning sign, for a step
    /// that never reaches the log. Anything the model says does.
    async fn failure(&mut self) -> Option<String> {
        let stream = self.stream.take()?;
        let text = stream.text.trim().strip_prefix('⚠')?.trim_start_matches('\u{fe0f}').trim();
        let text = clip(text, 4000).text.to_owned();
        let body = Body::Error { text: text.clone() };
        self.events.item(Item { id: stream.id, at: Millis::now(), body }).await;
        Some(text)
    }

    fn judge_quota(&self, outcome: &Outcome) {
        let Some(model) = self.options.model.current.as_deref() else { return };
        match outcome {
            Outcome::Done => self.server.quotas.usable(model),
            Outcome::Failed { message } => {
                if let Some(resets_at) = exhaustion(message, Millis::now()) {
                    let label = self.options.model.label(model).unwrap_or(model);
                    self.server.quotas.exhausted(model, label, resets_at);
                }
            }
            Outcome::Interrupted => {}
        }
    }

    // Messages from the agent.

    async fn incoming(&mut self, incoming: Incoming) {
        match incoming {
            Incoming::Update(update) => self.update(update).await,
            Incoming::Request { id, method, params } => self.asked(id, &method, &params).await,
            Incoming::Answer { ticket, outcome } => self.answered(ticket, outcome).await,
        }
    }

    async fn update(&mut self, update: Value) {
        match update["sessionUpdate"].as_str().unwrap_or_default() {
            "agent_message_chunk" => self.chunk(&update, false).await,
            "agent_thought_chunk" => self.chunk(&update, true).await,
            "tool_call" => self.called(&update).await,
            "tool_call_update" => {
                let call = self.calls.get(update["toolCallId"].as_str().unwrap_or_default());
                let done = matches!(update["status"].as_str(), Some("completed" | "failed"));
                match call.cloned().filter(|_| done) {
                    Some(call) => self.wait_for(|driver| driver.projector.answered(&call)).await,
                    None => self.sync().await,
                }
            }
            "usage_update" => {
                let (tokens, limit) = (update["used"].as_u64(), update["size"].as_u64());
                if let (Some(tokens), Some(limit @ 1..)) = (tokens, limit) {
                    self.events.send(Event::Context(ContextUsage { tokens, limit })).await;
                }
                self.sync().await;
            }
            "available_commands_update" => {
                self.server.announce(&self.cwd, &update["availableCommands"]);
            }
            "config_option_update" => {
                let before = self.options.clone();
                self.options.update(&update["configOptions"]);
                self.report_changes(&before).await;
            }
            "current_mode_update" => {
                let before = self.options.clone();
                self.options.mode.current = Some(text(&update["currentModeId"]));
                self.report_changes(&before).await;
            }
            _ => {}
        }
    }

    /// Something happens in the conversation. Without a prompt of ours it is
    /// the agent waking up, for example because a server it started has ended.
    async fn active(&mut self) {
        self.arrived().await;
        if self.turn.is_none() {
            self.begin(None).await;
        }
        if self.turn.as_ref().is_some_and(|turn| turn.own) {
            self.watch = Some(Watch::new());
        }
    }

    async fn chunk(&mut self, update: &Value, thinking: bool) {
        let mut chunk = update["content"]["text"].as_str().unwrap_or_default();
        if chunk.is_empty() {
            return;
        }
        let step = update["messageId"].as_str().and_then(|id| id.strip_prefix("step-"));
        let step = step.and_then(|step| step.parse::<u64>().ok());
        self.active().await;
        if let Some(step) = step {
            // Earlier steps come first, our own prompt among them.
            self.wait_for(|driver| step == 0 || driver.logged >= Some(step - 1)).await;
            if self.logged >= Some(step) {
                return;
            }
        }
        let same = |stream: &Stream| match step {
            Some(step) if thinking => *stream.id == *thinking_id(step),
            Some(step) => *stream.id == *text_id(step),
            // Replies of the CLI itself, such as to `/usage`, have no step.
            None => stream.step.is_none(),
        };
        if let Some(stream) = self.stream.as_mut().filter(|stream| same(stream)) {
            stream.text.push_str(chunk);
            let (id, text) = (stream.id.clone(), chunk.to_owned());
            self.events.send(Event::Append { id, text }).await;
            return;
        }
        // Separates replies for clients that show them as one text.
        chunk = chunk.strip_prefix("\n\n").unwrap_or(chunk);
        let id: ItemId = match step {
            Some(step) if thinking => thinking_id(step).into(),
            Some(step) => text_id(step).into(),
            None => format!("live:{}", base::uuid()).into(),
        };
        let text = chunk.to_owned();
        self.stream = Some(Stream { step, id: id.clone(), text: text.clone() });
        let body = if thinking {
            Body::Thinking { text }
        } else {
            Body::Assistant { text, phase: None, plan: false }
        };
        self.events.item(Item { id, at: Millis::now(), body }).await;
    }

    async fn called(&mut self, update: &Value) {
        let native = text(&update["toolCallId"]);
        // `<conversation>:<call>` belongs to a subagent and is in its own log.
        if native.contains(':') || self.calls.contains_key(&native) {
            return self.sync().await;
        }
        self.active().await;
        let name = text(&update["name"]);
        let limit = Instant::now() + LOG_LAG;
        // The reply with this call reaches the log just after the stream.
        let call = loop {
            self.sync().await;
            if let Some(call) = self.projector.claim(&name) {
                break Some(call);
            }
            if Instant::now() >= limit {
                break None;
            }
            sleep(Duration::from_millis(5)).await;
        };
        match call {
            Some(call) => drop(self.calls.insert(native, call)),
            None => tracing::debug!(name, "a tool call did not reach Antigravity's log in time"),
        }
    }

    async fn asked(&mut self, request: Value, method: &str, params: &Value) {
        let (kind, reply) = match method {
            "session/request_permission" => {
                let granted = self.mode == FULL_ACCESS && !self.plan;
                let allow = granted.then(|| Permission::read(params).allow()).flatten();
                if let Some(allow) = allow {
                    self.called(&params["toolCall"]).await;
                    return self.server.connection.respond(&request, allow);
                }
                asks::permission(params)
            }
            "elicitation/create" => asks::form(params),
            _ => {
                tracing::debug!(method, "Antigravity asked for something unknown");
                return self.server.connection.decline(&request);
            }
        };
        if self.turn.as_ref().is_some_and(|turn| turn.stopping) {
            return self.server.connection.respond(&request, asks::cancelled(&reply));
        }
        let call = &params["toolCall"];
        let native = call["toolCallId"].as_str().or_else(|| params["toolCallId"].as_str());
        let native = native.unwrap_or_default().to_owned();
        if call.is_object() {
            self.called(call).await;
        } else {
            self.active().await;
        }
        let agent_id = native.split_once(':').map(|(agent, _)| agent.into());
        let call_id = self.calls.get(&native).cloned();
        let id: Arc<str> = base::uuid().into();
        self.asks.insert(id.clone(), OpenAsk { request, reply });
        self.events
            .send(Event::Asked(Ask { id, at: Millis::now(), kind, call_id, agent_id }))
            .await;
    }

    // The log.

    /// A resumed conversation continues after what is already there.
    async fn skip_history(&mut self) -> Result<()> {
        let log = self.log.clone();
        let read = tokio::task::spawn_blocking(move || {
            let mut last = None;
            let Some(mut lines) = Lines::open(&log, 0)? else { return Ok((0, None)) };
            while let Some(line) = lines.next()? {
                last = parse(line).map(|step| step.step_index).or(last);
            }
            Ok((lines.offset, last))
        });
        let read = read.await.unwrap_or_else(|_| Err(Error::internal("Reading a log failed.")));
        (self.offset, self.logged) = read?;
        Ok(())
    }

    /// Report the steps that reached the log since the last look.
    async fn sync(&mut self) {
        let (log, offset) = (self.log.clone(), self.offset);
        let read = tokio::task::spawn_blocking(move || -> Result<_> {
            let mut found: Vec<Vec<u8>> = Vec::new();
            let Some(mut lines) = Lines::open(&log, offset)? else { return Ok((found, offset)) };
            while let Some(line) = lines.next()? {
                found.push(line.to_owned());
            }
            Ok((found, lines.offset))
        });
        let (lines, offset) = match read.await {
            Ok(Ok(read)) => read,
            Ok(Err(error)) => return tracing::warn!(?error, "could not follow Antigravity's log"),
            Err(_) => return,
        };
        self.offset = offset;
        for line in &lines {
            let Some(step) = parse(line) else { continue };
            self.logged = Some(step.step_index);
            self.stopped = step.is_last();
            if self.stream.as_ref().is_some_and(|stream| stream.step == self.logged) {
                self.stream = None;
            }
            let rows = self.projector.step(&step);
            if step.is_prompt()
                && let Some(index) = self.outgoing.iter().position(|sent| !sent.seen)
            {
                self.arrived().await;
                self.outgoing[index].seen = true;
                let prompt = self.outgoing[index].prompt.clone();
                if let Some(row) = rows.first() {
                    let item = row.item.id.clone();
                    self.events.send(Event::PromptSeen { prompt, item }).await;
                }
            }
            for row in rows {
                self.events.item(row.item).await;
            }
        }
        if !lines.is_empty() {
            self.report_work().await;
        }
    }

    /// Follow the log until it says this, or long enough to give up on it.
    async fn wait_for(&mut self, said: impl Fn(&Self) -> bool) {
        let limit = Instant::now() + LOG_LAG;
        loop {
            self.sync().await;
            if said(self) || Instant::now() >= limit {
                return;
            }
            sleep(Duration::from_millis(5)).await;
        }
    }

    /// The timer for things only the log tells: that a prompt arrived, and
    /// that a turn the agent started by itself is over.
    async fn look(&mut self) {
        self.sync().await;
        let own = self.turn.as_ref().is_some_and(|turn| turn.own);
        if own && self.stopped && self.outgoing.is_empty() && self.stream.is_none() {
            let stopping = self.turn.as_ref().is_some_and(|turn| turn.stopping);
            let outcome = if stopping { Outcome::Interrupted } else { Outcome::Done };
            return self.end(outcome).await;
        }
        let waiting = own || self.outgoing.iter().any(|sent| sent.reply.is_some());
        match &mut self.watch {
            Some(watch) if waiting => watch.later(),
            watch => *watch = None,
        }
    }

    // Facts.

    async fn report_work(&mut self) {
        let work = self.projector.work();
        if work != self.work {
            self.work = work.clone();
            self.events.send(Event::Work(work)).await;
        }
    }

    /// What the agent uses where the person chose nothing.
    async fn report_defaults(&self) {
        let unless = |chosen: &Option<String>, select: &Select| {
            (chosen.is_none() && select.current.is_some()).then(|| select.current.clone())
        };
        let settings = Settings {
            model: unless(&self.wanted.model, &self.options.model),
            effort: unless(&self.wanted.effort, &self.options.effort),
            ..Settings::default()
        };
        if settings != Settings::default() {
            self.events.send(Event::Settings(settings)).await;
        }
    }

    /// Settings that changed without us. Our own changes were taken from the
    /// answer, so the updates that follow them bring nothing new.
    async fn report_changes(&mut self, before: &Options) {
        let changed = |now: &Select, then: &Select| {
            (now.current != then.current).then(|| now.current.clone())
        };
        let mut settings = Settings {
            model: changed(&self.options.model, &before.model),
            effort: changed(&self.options.effort, &before.effort),
            ..Settings::default()
        };
        if let Some(Some(mode)) = changed(&self.options.mode, &before.mode) {
            self.plan = mode == PLAN;
            settings.plan = Some(self.plan);
            if !self.plan && !(mode == DEFAULT && self.mode == FULL_ACCESS) {
                self.mode = mode;
                settings.permission_mode = Some(self.mode.clone());
            }
        }
        if settings != Settings::default() {
            self.events.send(Event::Settings(settings)).await;
        }
    }
}
