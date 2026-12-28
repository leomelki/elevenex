//! A live conversation. One task owns the process and everything known about
//! the turn; the handle only passes it requests.

use base::{Error, Life, Millis, Result};
use harness::{
    Ask, Body, ContextUsage, Conversation, Decision, Event, Events, Item, ItemId, Later,
    NoticeKind, Outcome, Prompt, Selection, SendError, Settings, Tone,
};
use rustc_hash::FxHashMap;
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use std::{borrow::Cow, collections::VecDeque, sync::Arc, time::Duration};
use tokio::{
    sync::{mpsc, oneshot},
    time::{Instant, sleep_until},
};

use crate::{
    asks::{self, Reply},
    history,
    process::{Incoming, Process, Ready, Session, Setup, refusal},
    project::{self, Block, Blocks, Message, Projector, notice},
};

/// How long a stopped turn may take to settle before the process is ended. A
/// tool that ignores the request must not make Stop useless.
const STOP_LIMIT: Duration = Duration::from_secs(10);
const CLOSE_LIMIT: Duration = Duration::from_secs(3);

type Sent = Result<(), SendError>;

enum Request {
    Send(Prompt, oneshot::Sender<Sent>),
    Steer(Prompt, oneshot::Sender<Sent>),
    Interrupt(oneshot::Sender<Result<()>>),
    Select(Selection, oneshot::Sender<Result<()>>),
    Decide(Arc<str>, Decision, oneshot::Sender<Result<()>>),
    Close(oneshot::Sender<()>),
}

/// Dropping it ends the driver, and with it the process.
pub struct Handle(mpsc::Sender<Request>);

fn ended() -> Error {
    Error::unavailable("This Pi conversation has ended.").code("agent-exited")
}
fn unsupported(what: &'static str) -> Error {
    Error::invalid(what).code("unsupported")
}

impl Handle {
    async fn ask<T>(&self, make: impl FnOnce(oneshot::Sender<T>) -> Request) -> Option<T> {
        let (reply, answer) = oneshot::channel();
        self.0.send(make(reply)).await.ok()?;
        answer.await.ok()
    }
    async fn deliver(&self, make: impl FnOnce(oneshot::Sender<Sent>) -> Request) -> Sent {
        let (reply, answer) = oneshot::channel();
        if self.0.send(make(reply)).await.is_err() {
            return Err(SendError::Refused(ended()));
        }
        // The driver answers everything it takes, unless it is torn down.
        answer.await.unwrap_or_else(|_| Err(SendError::Unknown(ended())))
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
        Box::pin(async { self.ask(Request::Interrupt).await.unwrap_or_else(|| Err(ended())) })
    }
    fn select(&self, selection: Selection) -> Later<'_, Result<()>> {
        Box::pin(async {
            let outcome = self.ask(|reply| Request::Select(selection, reply)).await;
            outcome.unwrap_or_else(|| Err(ended()))
        })
    }
    fn set_permission_mode(&self, _mode: String) -> Later<'_, Result<()>> {
        Box::pin(async { Err(unsupported("Pi has no permission modes. It never asks.")) })
    }
    fn set_plan(&self, enabled: bool) -> Later<'_, Result<()>> {
        let outcome = if enabled { Err(unsupported("Pi has no plan mode.")) } else { Ok(()) };
        Box::pin(async { outcome })
    }
    fn decide(&self, id: Arc<str>, decision: Decision) -> Later<'_, Result<()>> {
        Box::pin(async {
            let outcome = self.ask(|reply| Request::Decide(id, decision, reply)).await;
            outcome.unwrap_or_else(|| Err(ended()))
        })
    }
    fn stop_work(&self, _id: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async { Err(unsupported("Pi has no background work.")) })
    }
    fn background(&self, _id: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async { Err(unsupported("Pi has no background work.")) })
    }
    fn close(&self) -> Later<'_, ()> {
        Box::pin(async {
            self.ask(Request::Close).await;
        })
    }
}

/// What a reply from Pi will be about.
enum Pending {
    Prompt(Arc<str>, oneshot::Sender<Sent>),
    /// The text is what Pi queued, known once it did.
    Steer {
        prompt: Arc<str>,
        queued: bool,
        reply: oneshot::Sender<Sent>,
    },
    /// Whether an accepted prompt started a run at all.
    Started,
    Compact(Arc<str>, Option<oneshot::Sender<Sent>>),
    Stats,
}

#[derive(Default)]
struct Turn {
    prompt: Option<Arc<str>>,
    /// Our prompt has not appeared in the conversation yet.
    unseen: bool,
    stopping: bool,
    /// How the newest reply ended, if not well.
    trouble: Option<Outcome>,
}

struct OpenAsk {
    reply: Reply,
    call: Option<String>,
    expires: Option<Instant>,
}

/// The reply being streamed.
struct Stream {
    id: String,
    at: Millis,
    /// Items reported so far, by their position in the reply.
    items: FxHashMap<usize, ItemId>,
}

pub struct Driver {
    setup: Setup,
    session: Session,
    events: Events,
    requests: mpsc::Receiver<Request>,
    /// `None` after a stop that had to be forced. The next prompt starts one.
    process: Option<Process>,
    wanted: Selection,
    /// What `process` was started with.
    using: Selection,
    projector: Projector,
    pending: FxHashMap<u64, Pending>,
    /// Accepted, but its run has not begun.
    starting: Option<Arc<str>>,
    stop_early: bool,
    stop_by: Option<Instant>,
    turn: Option<Turn>,
    steered: VecDeque<(Arc<str>, String)>,
    stream: Option<Stream>,
    asks: FxHashMap<Arc<str>, OpenAsk>,
    /// Someone waits for the conversation to have closed.
    closing: Option<oneshot::Sender<()>>,
}

pub async fn start(
    setup: Setup,
    mut session: Session,
    selection: Selection,
    events: Events,
) -> Result<Handle> {
    let (process, ready) = setup.open(&session, &selection).await?;
    session.file = ready.file.clone().or(session.file);
    let state = session.file.as_deref().map(history::state);
    events.send(Event::Bound { native_id: session.id.clone(), state }).await;
    let (sender, requests) = mpsc::channel(32);
    let life = setup.life.clone();
    let mut driver = Driver {
        setup,
        session,
        events,
        requests,
        process: Some(process),
        using: selection.clone(),
        wanted: selection,
        projector: Projector::new(true),
        pending: FxHashMap::default(),
        starting: None,
        stop_early: false,
        stop_by: None,
        turn: None,
        steered: VecDeque::new(),
        stream: None,
        asks: FxHashMap::default(),
        closing: None,
    };
    driver.opened(&ready).await;
    // Graceful, so that ending the engine lets Pi save first.
    life.clone().spawn_graceful(driver.run(life));
    Ok(Handle(sender))
}

impl Driver {
    async fn run(mut self, life: Life) {
        let outcome = loop {
            let deadline =
                self.asks.values().filter_map(|ask| ask.expires).chain(self.stop_by).min();
            tokio::select! {
                request = self.requests.recv() => match request {
                    Some(Request::Close(done)) => {
                        self.closing = Some(done);
                        break Ok(());
                    }
                    Some(request) => self.request(request).await,
                    // Nobody holds the conversation any more.
                    None => return,
                },
                incoming = incoming(&mut self.process) => match incoming {
                    Ok(Some(Incoming::Reply(id, outcome))) => self.reply(id, outcome).await,
                    Ok(Some(Incoming::Event(kind, line))) => self.event(&kind, &line).await,
                    Ok(None) => break self.lost(None).await,
                    Err(error) => break self.lost(Some(error)).await,
                },
                () = sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {
                    self.expire().await;
                }
                () = life.until_end() => break Ok(()),
                () = self.events.closed() => return,
            }
        };
        if outcome.is_ok() {
            self.settle().await;
        }
        for pending in std::mem::take(&mut self.pending).into_values() {
            pending.unknown();
        }
        if let Some(process) = self.process.take() {
            process.stop().await;
        }
        self.emit(Event::Closed(outcome)).await;
        if let Some(done) = self.closing.take() {
            let _ = done.send(());
        }
    }

    /// Stop a running turn before leaving, so that Pi saves the partial reply.
    async fn settle(&mut self) {
        if self.turn.is_none() || self.interrupt().await.is_err() {
            return;
        }
        let limit = Instant::now() + CLOSE_LIMIT;
        while self.turn.is_some() {
            let next = tokio::time::timeout_at(limit, incoming(&mut self.process)).await;
            match next {
                Ok(Ok(Some(Incoming::Event(kind, line)))) => self.event(&kind, &line).await,
                Ok(Ok(Some(Incoming::Reply(id, outcome)))) => self.reply(id, outcome).await,
                _ => return self.end(Outcome::Interrupted).await,
            }
        }
    }

    /// The process is gone. An idle one that leaves has lost nothing.
    async fn lost(&mut self, cause: Option<Error>) -> Result<()> {
        let busy = self.turn.is_some()
            || self.starting.is_some()
            || self.pending.values().any(|request| !request.idle());
        let Some(mut process) = self.process.take() else { return Ok(()) };
        let error = match cause {
            Some(error) => error,
            None => process.died().await,
        };
        if busy { Err(error) } else { Ok(()) }
    }

    async fn emit(&self, event: Event) {
        self.events.send(event).await;
    }
    async fn item(&self, item: Item) {
        self.events.item(item).await;
    }
    fn write(&self, message: &Value) {
        if let Some(process) = &self.process {
            process.send(message);
        }
    }
    fn expect(&mut self, command: Value, pending: Pending) {
        if let Some(process) = &mut self.process {
            let id = process.request(command);
            self.pending.insert(id, pending);
        }
    }

    // Requests from the engine.

    async fn request(&mut self, request: Request) {
        match request {
            Request::Send(prompt, reply) => self.send(prompt, reply).await,
            Request::Steer(prompt, reply) => {
                if self.turn.as_ref().is_none_or(|turn| turn.stopping) {
                    let error = Error::conflict("The turn has already ended.").code("no-turn");
                    let _ = reply.send(Err(SendError::Refused(error)));
                    return;
                }
                let mut command = command(&prompt);
                // Unlike `steer`, this cannot leave the message waiting for a
                // later prompt if the run ends first: Pi starts a run for it.
                command["streamingBehavior"] = "steer".into();
                self.expect(command, Pending::Steer { prompt: prompt.id, queued: false, reply });
            }
            Request::Interrupt(reply) => {
                let _ = reply.send(self.interrupt().await);
            }
            Request::Select(selection, reply) => {
                // Taken up by the next prompt.
                self.wanted = selection;
                let _ = reply.send(Ok(()));
            }
            Request::Decide(id, decision, reply) => {
                let _ = reply.send(self.decide(&id, decision));
            }
            // Handled by the loop, which it ends.
            Request::Close(done) => self.closing = Some(done),
        }
    }

    async fn send(&mut self, prompt: Prompt, reply: oneshot::Sender<Sent>) {
        let refuse = |error| Err(SendError::Refused(error));
        if self.turn.is_some()
            || self.starting.is_some()
            || !self.pending.values().all(Pending::idle)
        {
            let _ = reply.send(refuse(Error::conflict("Pi is still working.").code("busy")));
            return;
        }
        if (self.process.is_none() || self.using != self.wanted)
            && let Err(error) = self.restart().await
        {
            let _ = reply.send(refuse(error));
            return;
        }
        if let Some(focus) = compact(&prompt.text) {
            let mut command = json!({ "type": "compact" });
            if !focus.is_empty() {
                command["customInstructions"] = focus.into();
            }
            self.expect(command, Pending::Compact(prompt.id, Some(reply)));
            return;
        }
        self.expect(command(&prompt), Pending::Prompt(prompt.id, reply));
    }

    /// Continue the same conversation in a new process with other settings.
    async fn restart(&mut self) -> Result<()> {
        if let Some(process) = self.process.take() {
            process.stop().await;
        }
        self.pending.clear();
        let (process, ready) = self.setup.open(&self.session, &self.wanted).await?;
        self.process = Some(process);
        self.using = self.wanted.clone();
        self.opened(&ready).await;
        Ok(())
    }

    async fn opened(&mut self, ready: &Ready) {
        let differs = |asked: &Option<String>, using: &Option<String>| {
            (using.is_some() && asked != using).then(|| using.clone())
        };
        let settings = Settings {
            model: differs(&self.using.model, &ready.model),
            effort: differs(&self.using.effort, &ready.effort),
            ..Settings::default()
        };
        if settings != Settings::default() {
            self.emit(Event::Settings(settings)).await;
        }
        if let Some(reason) = &ready.without_tools {
            let title = "Elevenex tools are not available to Pi";
            self.tell(NoticeKind::Notification, Tone::Warning, title, reason).await;
        }
        self.expect(json!({ "type": "get_session_stats" }), Pending::Stats);
    }

    async fn interrupt(&mut self) -> Result<()> {
        let accepting = self.pending.values().any(|pending| !pending.idle());
        match &mut self.turn {
            Some(turn) => turn.stopping = true,
            None if self.starting.is_some() || accepting => self.stop_early = true,
            None => return Err(Error::conflict("Pi is not working.").code("no-turn")),
        }
        self.stop_by.get_or_insert_with(|| Instant::now() + STOP_LIMIT);
        // Pi waits for its open dialogs before it settles.
        for id in self.asks.keys().cloned().collect::<Vec<_>>() {
            self.withdraw(&id).await;
        }
        self.write(&json!({ "type": "abort" }));
        Ok(())
    }

    fn decide(&mut self, id: &Arc<str>, decision: Decision) -> Result<()> {
        let gone = || Error::conflict("This question is no longer open.").code("not-pending");
        let ask = self.asks.get(id).ok_or_else(gone)?;
        let answer = asks::answer(id, &ask.reply, decision)?;
        self.asks.remove(id);
        self.write(&answer);
        Ok(())
    }

    async fn withdraw(&mut self, id: &Arc<str>) {
        if self.asks.remove(id).is_some() {
            self.write(&asks::cancelled(id));
            self.emit(Event::Withdrawn { id: id.clone() }).await;
        }
    }

    async fn expire(&mut self) {
        let now = Instant::now();
        let late = |ask: &OpenAsk| ask.expires.is_some_and(|at| at <= now);
        let late: Vec<_> =
            self.asks.iter().filter(|(_, ask)| late(ask)).map(|(id, _)| id.clone()).collect();
        for id in late {
            self.withdraw(&id).await;
        }
        if self.stop_by.is_some_and(|at| at <= now) {
            // Its history is on disk. The next prompt continues from there.
            tracing::warn!("Pi did not stop when asked and was ended");
            self.process = None;
            for pending in std::mem::take(&mut self.pending).into_values() {
                pending.unknown();
            }
            self.end(Outcome::Interrupted).await;
        }
    }

    // Answers from Pi.

    async fn reply(&mut self, id: u64, outcome: Result<Value, String>) {
        let Some(pending) = self.pending.remove(&id) else { return };
        match (pending, outcome) {
            (Pending::Prompt(prompt, reply), Ok(_)) => {
                let _ = reply.send(Ok(()));
                self.accepted(prompt);
            }
            (Pending::Steer { prompt, queued, reply }, Ok(_)) => {
                let _ = reply.send(Ok(()));
                if !queued {
                    // The run ended first, so this began another one.
                    self.accepted(prompt);
                }
            }
            (
                Pending::Prompt(_, reply)
                | Pending::Steer { reply, .. }
                | Pending::Compact(_, Some(reply)),
                Err(text),
            ) => {
                (self.stop_early, self.stop_by) = (false, None);
                let _ = reply.send(Err(SendError::Refused(refusal(text))));
            }
            // An extension can take a prompt without starting a run.
            (Pending::Started, Ok(state)) if state["isStreaming"] == false => {
                if let Some(prompt) = self.starting.take() {
                    self.begin(Some(prompt)).await;
                    self.end(Outcome::Done).await;
                }
            }
            (Pending::Compact(_, None), Ok(_)) => self.end(Outcome::Done).await,
            (Pending::Compact(_, None), Err(text)) => {
                let stopped = self.turn.as_ref().is_some_and(|turn| turn.stopping);
                let failed = Outcome::Failed { message: text };
                self.end(if stopped { Outcome::Interrupted } else { failed }).await;
            }
            (Pending::Compact(prompt, Some(reply)), Ok(_)) => {
                let _ = reply.send(Ok(()));
                self.begin(Some(prompt)).await;
                self.end(Outcome::Done).await;
            }
            (Pending::Stats, Ok(stats)) => {
                let usage = &stats["contextUsage"];
                let (tokens, limit) = (usage["tokens"].as_u64(), usage["contextWindow"].as_u64());
                // Unknown right after a compaction.
                if let (Some(tokens), Some(limit)) = (tokens, limit) {
                    self.emit(Event::Context(ContextUsage { tokens, limit })).await;
                }
            }
            (Pending::Started | Pending::Stats, _) => {}
        }
    }

    fn accepted(&mut self, prompt: Arc<str>) {
        self.starting = Some(prompt);
        self.expect(json!({ "type": "get_state" }), Pending::Started);
    }

    async fn begin(&mut self, prompt: Option<Arc<str>>) {
        let unseen = prompt.is_some();
        let stopping = std::mem::take(&mut self.stop_early);
        self.turn = Some(Turn { prompt: prompt.clone(), unseen, stopping, trouble: None });
        self.emit(Event::TurnStarted { prompt }).await;
        if stopping {
            self.write(&json!({ "type": "abort" }));
        }
    }

    async fn end(&mut self, outcome: Outcome) {
        (self.stop_early, self.stop_by, self.starting) = (false, None, None);
        self.steered.clear();
        self.drop_stream().await;
        for id in self.asks.keys().cloned().collect::<Vec<_>>() {
            self.withdraw(&id).await;
        }
        if self.turn.take().is_some() {
            self.emit(Event::TurnEnded { outcome }).await;
        }
    }

    // Events from Pi.

    async fn event(&mut self, kind: &str, line: &[u8]) {
        match kind {
            "message_update" => match serde_json::from_slice::<Update>(line) {
                Ok(update) => self.update(update.assistant_message_event).await,
                Err(error) => tracing::warn!(%error, "unreadable Pi update"),
            },
            "message_start" | "message_end" => match serde_json::from_slice::<Told>(line) {
                Ok(told) if kind == "message_start" => self.message_start(&told.message).await,
                Ok(told) => self.message_end(&told.message).await,
                Err(error) => tracing::warn!(%error, "unreadable Pi message"),
            },
            // Output so far. A result means that the tool has finished.
            "tool_execution_update" => {}
            "tool_execution_end" => match serde_json::from_slice::<Execution>(line) {
                Ok(execution) => self.executed(execution).await,
                Err(error) => tracing::warn!(%error, "unreadable Pi tool result"),
            },
            "agent_start" => match &self.turn {
                None => {
                    let prompt = self.starting.take();
                    self.begin(prompt).await;
                }
                // A steered message Pi had queued keeps it going after an abort.
                Some(turn) if turn.stopping => self.write(&json!({ "type": "abort" })),
                Some(_) => {}
            },
            "agent_settled" => {
                let outcome = match &mut self.turn {
                    Some(turn) if turn.stopping => Outcome::Interrupted,
                    Some(turn) => turn.trouble.take().unwrap_or(Outcome::Done),
                    None => return,
                };
                self.end(outcome).await;
            }
            "auto_retry_start" => {
                if let Some(item) = self.projector.retrying() {
                    self.item(item).await;
                }
            }
            "queue_update" | "thinking_level_changed" | "extension_error"
            | "extension_ui_request" | "compaction_start" | "compaction_end"
            // Older versions of Pi.
            | "auto_compaction_start" | "auto_compaction_end" => {
                match serde_json::from_slice::<Value>(line) {
                    Ok(event) => self.other(kind, event).await,
                    Err(error) => tracing::warn!(%error, "unreadable Pi event"),
                }
            }
            _ => {}
        }
    }

    async fn message_start(&mut self, message: &Message<'_>) {
        if message.role == "assistant" {
            self.drop_stream().await;
            let at = message.at().unwrap_or_else(Millis::now);
            let id = self.projector.begin(at);
            self.stream = Some(Stream { id, at, items: FxHashMap::default() });
        }
    }

    async fn message_end(&mut self, message: &Message<'_>) {
        let rows = self.projector.message(message, Millis::now());
        match message.role.as_ref() {
            "user" => {
                let prompt = self.recognize(&message.content.text());
                if let (Some(prompt), Some(row)) = (prompt, rows.first()) {
                    let item = row.item.id.clone();
                    self.emit(Event::PromptSeen { prompt, item }).await;
                }
            }
            "assistant" => {
                if let Some(mut stream) = self.stream.take() {
                    // Usually none: parts that did not make it into the reply.
                    stream.items.retain(|_, id| !rows.iter().any(|row| row.item.id == *id));
                    self.remove(stream).await;
                }
                if let Some(turn) = &mut self.turn {
                    turn.trouble = match message.stop_reason.as_deref() {
                        Some("error") => {
                            Some(Outcome::Failed { message: project::failure(message) })
                        }
                        Some("aborted") => Some(Outcome::Interrupted),
                        _ => None,
                    };
                }
                self.measure();
            }
            _ => {}
        }
        for row in rows {
            self.item(row.item).await;
        }
    }

    /// Which of our prompts this message is.
    fn recognize(&mut self, text: &str) -> Option<Arc<str>> {
        if let Some(position) = self.steered.iter().position(|(_, queued)| queued == text) {
            return self.steered.remove(position).map(|(prompt, _)| prompt);
        }
        let turn = self.turn.as_mut().filter(|turn| turn.unseen)?;
        turn.unseen = false;
        turn.prompt.clone()
    }

    async fn update(&mut self, update: Delta<'_>) {
        let Some(stream) = &mut self.stream else { return };
        let (index, at) = (update.content_index, stream.at);
        let text = update.delta.into_owned();
        let item = match update.r#type.as_ref() {
            "text_delta" | "thinking_delta" if text.is_empty() => return,
            "text_delta" | "thinking_delta" => {
                if let Some(id) = stream.items.get(&index) {
                    let id = id.clone();
                    return self.emit(Event::Append { id, text }).await;
                }
                let body = if update.r#type == "text_delta" {
                    Body::Assistant { text, phase: None, plan: false }
                } else {
                    Body::Thinking { text }
                };
                Item { id: format!("{}:{index}", stream.id).into(), at, body }
            }
            "toolcall_end" => {
                let Some(call) = &update.tool_call else { return };
                self.projector.call(&stream.id, index, call, at)
            }
            _ => return,
        };
        stream.items.insert(index, item.id.clone());
        self.item(item).await;
    }

    async fn drop_stream(&mut self) {
        if let Some(stream) = self.stream.take() {
            self.remove(stream).await;
        }
    }
    async fn remove(&self, stream: Stream) {
        for id in stream.items.into_values() {
            self.emit(Event::Remove { id }).await;
        }
    }

    async fn executed(&mut self, execution: Execution<'_>) {
        let id = &execution.tool_call_id;
        let asked = self.asks.iter().find(|(_, ask)| ask.call.as_deref() == Some(id));
        if let Some(ask) = asked.map(|(ask, _)| ask.clone()) {
            self.withdraw(&ask).await;
        }
        let result = execution.result.unwrap_or_default();
        let result = (&result.content, result.details, execution.is_error);
        let item = self.projector.result(id, &execution.tool_name, result, Millis::now());
        self.item(item).await;
    }

    async fn other(&mut self, kind: &str, event: Value) {
        let text = |key: &str| event[key].as_str().unwrap_or_default().to_owned();
        match kind {
            "queue_update" => {
                let newest = event["steering"].as_array().and_then(|queue| queue.last()?.as_str());
                // Emitted before Pi answers the request that queued it.
                let asked = self.pending.values_mut().find_map(|pending| match pending {
                    Pending::Steer { prompt, queued, .. } if !*queued => Some((prompt, queued)),
                    _ => None,
                });
                if let (Some(text), Some((prompt, queued))) = (newest, asked) {
                    *queued = true;
                    self.steered.push_back((prompt.clone(), text.to_owned()));
                }
            }
            "thinking_level_changed" => {
                let effort = Some(event["level"].as_str().map(str::to_owned));
                self.emit(Event::Settings(Settings { effort, ..Settings::default() })).await;
            }
            "extension_error" => {
                let title = "A Pi extension failed";
                self.tell(NoticeKind::Notification, Tone::Warning, title, &text("error")).await;
            }
            "extension_ui_request" if event["method"] == "notify" => {
                let tone = match event["notifyType"].as_str() {
                    Some("error") => Tone::Danger,
                    Some("warning") => Tone::Warning,
                    _ => Tone::Info,
                };
                self.tell(NoticeKind::Notification, tone, &text("message"), "").await;
            }
            "extension_ui_request" => self.asked(&event).await,
            _ if kind.ends_with("compaction_start") => {
                let waiting = self.pending.values_mut().find_map(|pending| match pending {
                    Pending::Compact(prompt, reply) => Some((prompt.clone(), reply.take()?)),
                    _ => None,
                });
                if let Some((prompt, reply)) = waiting {
                    let _ = reply.send(Ok(()));
                    self.begin(Some(prompt)).await;
                }
            }
            _ => {
                let result = &event["result"];
                if let Some(summary) = result["summary"].as_str() {
                    let before = result["tokensBefore"].as_u64();
                    self.item(project::compaction(summary, before, Millis::now())).await;
                } else if event["aborted"] != true {
                    let title = "The context could not be compacted";
                    let reason = text("errorMessage");
                    self.tell(NoticeKind::Compaction, Tone::Warning, title, &reason).await;
                }
                self.measure();
            }
        }
    }

    async fn asked(&mut self, request: &Value) {
        let (Some(id), Some(asked)) = (request["id"].as_str(), asks::read(request)) else {
            return;
        };
        let id: Arc<str> = id.into();
        if self.turn.as_ref().is_some_and(|turn| turn.stopping) {
            return self.write(&asks::cancelled(&id));
        }
        let expires = request["timeout"].as_u64().filter(|limit| *limit > 0);
        let expires = expires.map(|limit| Instant::now() + Duration::from_millis(limit));
        let call_id = asked.call.as_deref().and_then(|call| self.projector.call_id(call));
        let ask = OpenAsk { reply: asked.reply, call: asked.call, expires };
        self.asks.insert(id.clone(), ask);
        let kind = asked.kind;
        self.emit(Event::Asked(Ask { id, at: Millis::now(), kind, call_id, agent_id: None })).await;
    }

    /// Something Pi reports once and does not save.
    async fn tell(&self, kind: NoticeKind, tone: Tone, title: &str, detail: &str) {
        let id = format!("n{}", base::uuid());
        self.item(notice(id, Millis::now(), kind, tone, title, detail)).await;
    }

    fn measure(&mut self) {
        if !self.pending.values().any(|pending| matches!(pending, Pending::Stats)) {
            self.expect(json!({ "type": "get_session_stats" }), Pending::Stats);
        }
    }
}

impl Pending {
    /// Whether the engine may send a prompt while this is outstanding.
    fn idle(&self) -> bool {
        matches!(self, Self::Stats | Self::Started)
    }
    /// Pi is gone, and may or may not have acted on it.
    fn unknown(self) {
        if let Self::Prompt(_, reply) | Self::Steer { reply, .. } | Self::Compact(_, Some(reply)) =
            self
        {
            let _ = reply.send(Err(SendError::Unknown(ended())));
        }
    }
}

/// Never resolves without a process, so the driver just waits for requests.
async fn incoming(process: &mut Option<Process>) -> Result<Option<Incoming>> {
    match process {
        Some(process) => process.next().await,
        None => std::future::pending().await,
    }
}

fn command(prompt: &Prompt) -> Value {
    let mut command = json!({ "type": "prompt", "message": prompt.text });
    if !prompt.images.is_empty() {
        let image = |image: &harness::PromptImage| json!({ "type": "image", "data": image.data, "mimeType": image.mime });
        command["images"] = prompt.images.iter().map(image).collect();
    }
    command
}

/// `/compact` is a command of Pi's terminal interface, not of its agent. The
/// text after it says what to focus on.
fn compact(text: &str) -> Option<&str> {
    let rest = text.trim().strip_prefix("/compact")?;
    (rest.is_empty() || rest.starts_with(char::is_whitespace)).then(|| rest.trim())
}

#[derive(Deserialize)]
struct Told<'a> {
    #[serde(borrow)]
    message: Message<'a>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Update<'a> {
    #[serde(borrow)]
    assistant_message_event: Delta<'a>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Delta<'a> {
    #[serde(borrow)]
    r#type: Cow<'a, str>,
    #[serde(default)]
    content_index: usize,
    #[serde(borrow, default)]
    delta: Cow<'a, str>,
    #[serde(borrow, default)]
    tool_call: Option<Block<'a>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Execution<'a> {
    tool_call_id: String,
    #[serde(default)]
    tool_name: String,
    #[serde(borrow, default)]
    result: Option<Output<'a>>,
    #[serde(default)]
    is_error: bool,
}

#[derive(Default, Deserialize)]
struct Output<'a> {
    #[serde(borrow, default)]
    content: Blocks<'a>,
    #[serde(borrow, default)]
    details: Option<&'a RawValue>,
}
