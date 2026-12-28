//! Everything Claude Code reports, in order, as events.
//!
//! One task owns the process and reads its stream. A turn starts when Claude
//! Code takes one of our prompts from its queue, or when it produces output
//! without one, which it does when background work reports back. A turn ends
//! with its `result` message.

use crate::{
    asks,
    known::{Defaults, Known},
    link::{Refusal, Topic},
    live::Shared,
    locate::Home,
    reader::{Images, Reader, join},
    record::Record,
    stream::{Stream, StreamEvent},
    tasks::{self, News},
    usage::Meter,
    words::{Finished, notice, plain},
};
use base::{Error, Life, Millis};
use harness::{
    Body, Event, Events, Image, Item, ItemId, Json, Model, NoticeKind, Outcome, SendError,
    Settings, Tone, ToolCall, UserMessage, Work,
};
use memchr::memmem;
use proc::{Child, Lines, StderrTail};
use rustc_hash::FxHashMap;
use serde::Deserialize;
use serde_json::{json, value::RawValue};
use std::{borrow::Cow, sync::Arc, time::Duration};
use tokio::process::ChildStdout;

/// One message can carry several images.
const LINE_LIMIT: usize = 128 << 20;
/// How long it may take to leave once its output has ended.
const LEAVING: Duration = Duration::from_secs(5);

pub struct Pump {
    shared: Arc<Shared>,
    known: Arc<Known>,
    home: Home,
    events: Events,
    /// Collected while a message is read, then sent.
    out: Vec<Event>,

    /// The conversation id in use, and the one last announced.
    session: String,
    bound: Option<String>,
    turn: Option<Turn>,
    reader: Reader,
    stream: Stream,
    /// Items by the message that brought them, for when it is withdrawn.
    delivered: FxHashMap<String, Vec<ItemId>>,
    /// Shown only until what it says is over.
    passing: Option<ItemId>,
    meter: Meter,
    work: Vec<Work>,
    /// A tool that schedules prompts ran since the schedule was last read.
    rescheduled: bool,
    greeting: serde_json::Value,
    introduced: bool,
}

#[derive(Default)]
struct Turn {
    /// Prompts taken from the queue together. They become one message.
    opening: Vec<Arc<str>>,
}

#[derive(Deserialize)]
struct Head<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    subtype: Option<&'a str>,
    session_id: Option<&'a str>,
    parent_tool_use_id: Option<&'a str>,
    agent_id: Option<&'a str>,
}

/// Fields of single messages, read when the message is of that kind.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Fields<'a> {
    uuid: Option<&'a str>,
    state: Option<&'a str>,
    status: Option<&'a str>,
    command_uuid: Option<&'a str>,
    request_id: Option<&'a str>,
    #[serde(borrow)]
    request: Option<&'a RawValue>,
    #[serde(borrow)]
    event: Option<StreamEvent<'a>>,
    // result
    is_error: Option<bool>,
    terminal_reason: Option<&'a str>,
    #[serde(borrow)]
    result: Option<Cow<'a, str>>,
    errors: Option<Vec<String>>,
    // system/init and system/status
    #[serde(borrow)]
    model: Option<Cow<'a, str>>,
    #[serde(rename = "permissionMode")]
    permission_mode: Option<&'a str>,
    fast_mode_state: Option<&'a str>,
    compact_result: Option<&'a str>,
    #[serde(borrow)]
    compact_error: Option<Cow<'a, str>>,
    // system/api_retry
    attempt: Option<u32>,
    max_retries: Option<u32>,
    error_status: Option<u16>,
    #[serde(borrow)]
    error: Option<Cow<'a, str>>,
    // Messages taken back
    supersedes: Option<Vec<&'a str>>,
    retracted_message_uuids: Option<Vec<&'a str>>,
    scope: Option<&'a str>,
    #[serde(borrow)]
    fallback_model: Option<Cow<'a, str>>,
    // Lists
    #[serde(borrow)]
    tasks: Option<Vec<News<'a>>>,
    #[serde(borrow)]
    rate_limit_info: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct Response<'a> {
    #[serde(borrow)]
    response: Answer<'a>,
}
#[derive(Deserialize)]
struct Answer<'a> {
    subtype: &'a str,
    request_id: &'a str,
    #[serde(borrow)]
    response: Option<&'a RawValue>,
    error: Option<String>,
    error_code: Option<String>,
}

/// How the process ended.
enum End {
    /// Its output ended, usually because it left.
    Left,
    /// We ended it, or nobody listens any more.
    Killed,
    Broken(Error),
}

impl Pump {
    pub fn new(
        shared: Arc<Shared>,
        known: Arc<Known>,
        home: Home,
        events: Events,
        session: String,
        resumed: bool,
        greeting: serde_json::Value,
    ) -> Self {
        Self {
            shared,
            known,
            home,
            events,
            out: Vec::new(),
            bound: resumed.then(|| session.clone()),
            session,
            turn: None,
            reader: Reader::new(Images::Inline),
            stream: Stream::default(),
            delivered: FxHashMap::default(),
            passing: None,
            meter: Meter::default(),
            work: Vec::new(),
            rescheduled: false,
            greeting,
            introduced: false,
        }
    }

    pub async fn run(mut self, mut child: Child, stdout: ChildStdout, life: Life) {
        let stderr = StderrTail::default();
        if let Some(pipe) = child.stderr.take() {
            life.spawn(stderr.drain(pipe));
        }
        let mut lines = Lines::new(stdout, LINE_LIMIT);
        let shared = self.shared.clone();
        let end = loop {
            tokio::select! {
                line = lines.next() => match line {
                    Ok(Some(line)) => heavy(line.len(), || self.message(&line)),
                    Ok(None) => break End::Left,
                    Err(error) => break End::Broken(error),
                },
                () = shared.nudge.notified() => self.nudged(),
                () = shared.kill.cancelled() => break End::Killed,
                () = life.until_end() => break End::Killed,
            }
            if !self.flush().await {
                break End::Killed;
            }
        };
        if matches!(end, End::Left) {
            // Its last words on stderr may still be on the way.
            let _ = tokio::time::timeout(LEAVING, child.wait()).await;
        } else if life.ended() {
            // The engine is closing. Give it a moment to save its history.
            shared.link.finish().await;
            let _ = child.stop(LEAVING / 2).await;
        }
        child.kill();
        life.close(LEAVING).await;
        self.ended(end, &stderr.text()).await;
    }

    fn nudged(&mut self) {
        self.work_changed();
        let state = self.shared.state.lock();
        let (ready, chosen) = (state.started, state.selection.effort.is_some());
        drop(state);
        if ready && !std::mem::replace(&mut self.introduced, true) {
            self.measure();
            if chosen {
                self.shared.link.ask_for(Topic::Applied, json!({ "subtype": "get_settings" }));
            }
        }
    }

    /// Ask how full the context is and what is left of the plan. All of it is
    /// answered from memory, except the plan.
    fn measure(&mut self) {
        let link = &self.shared.link;
        link.ask_for(Topic::Context, Meter::context_request());
        if !self.shared.state.lock().metered && self.meter.plan_is_old() {
            link.ask_for(Topic::Plan, Meter::plan_request());
        }
    }

    async fn flush(&mut self) -> bool {
        for event in std::mem::take(&mut self.out) {
            tokio::select! {
                listening = self.events.send(event) => if !listening { return false },
                () = self.shared.kill.cancelled() => return false,
            }
        }
        true
    }

    async fn ended(mut self, end: End, stderr: &str) {
        self.shared.link.ended();
        let (busy, closing, started, last_words) = {
            let mut state = self.shared.state.lock();
            let busy = self.turn.is_some()
                || !state.sent.is_empty()
                || !state.tasks.background_ids().is_empty()
                || state.tasks.has_schedule();
            for pending in state.asks.drain(..) {
                self.out.push(Event::Withdrawn { id: pending.ask.id });
            }
            // Dropping a receipt tells its sender that nobody knows.
            state.sent.clear();
            state.tasks.clear();
            if state.last_words.is_empty() {
                stderr.clone_into(&mut state.last_words);
            }
            (busy, state.closing, state.started, state.last_words.clone())
        };
        let lost = || {
            let said = plain(&last_words);
            let shown = base::clip(said.trim(), 300).text;
            let because =
                if shown.is_empty() { String::new() } else { format!(" It said: {shown}") };
            format!("Claude Code stopped unexpectedly.{because}")
        };
        if self.turn.is_some() {
            let outcome =
                if closing { Outcome::Interrupted } else { Outcome::Failed { message: lost() } };
            self.end_turn(outcome);
        }
        self.work_changed();
        if started {
            let result = if closing || !busy {
                Ok(())
            } else {
                let error = Error::unavailable(lost()).code("agent-stopped");
                Err(match end {
                    End::Broken(cause) => error.source_error(cause),
                    End::Left | End::Killed => error,
                })
            };
            self.out.push(Event::Closed(result));
        }
        // Whoever still listens hears how it ended, unless they have stopped
        // reading.
        let events = std::mem::take(&mut self.out);
        let tell = async {
            for event in events {
                if !self.events.send(event).await {
                    break;
                }
            }
        };
        let _ = tokio::time::timeout(LEAVING, tell).await;
        self.shared.work.send_modify(|count| *count += 1);
        self.shared.ended.cancel();
    }

    /// Anything not understood is skipped: new versions add messages freely.
    fn message(&mut self, line: &[u8]) {
        let Ok(head) = serde_json::from_slice::<Head<'_>>(line) else { return };
        let main = head.parent_tool_use_id.is_none() && head.agent_id.is_none();
        match (head.kind, head.subtype) {
            ("control_response", _) => return self.response(line),
            ("keep_alive", _) => return,
            ("assistant", _) if main => return self.assistant(line),
            ("assistant", _) => return self.agent_reply(line),
            ("user", _) if main => return self.user(line),
            ("user", _) => return,
            _ => {}
        }
        let Ok(fields) = serde_json::from_slice::<Fields<'_>>(line) else {
            tracing::debug!(kind = head.kind, subtype = head.subtype, "unreadable message");
            return;
        };
        if let Some(session) = head.session_id
            && matches!(
                (head.kind, head.subtype),
                ("command_lifecycle" | "result", _) | (_, Some("init"))
            )
        {
            self.identify(session);
        }
        match head.kind {
            "stream_event" if main => {
                if let Some(event) = fields.event {
                    self.active();
                    if event.is_start() {
                        self.passed();
                    }
                    self.stream.event(&event, &mut self.out);
                    let usage = self.stream.usage(&event);
                    let usage = usage.and_then(|usage| self.meter.replied(&usage));
                    self.out.extend(usage.map(Event::Context));
                }
            }
            "command_lifecycle" => {
                if let (Some(id), Some(state)) = (fields.command_uuid, fields.state) {
                    self.lifecycle(id, state);
                }
            }
            "control_request" => {
                if let (Some(id), Some(request)) = (fields.request_id, fields.request) {
                    self.asked(id, request);
                }
            }
            "control_cancel_request" => {
                let id = fields.request_id.unwrap_or_default();
                let mut state = self.shared.state.lock();
                if let Some(index) = state.asks.iter().position(|pending| *pending.ask.id == *id) {
                    let id = state.asks.remove(index).ask.id;
                    drop(state);
                    self.out.push(Event::Withdrawn { id });
                    self.work_changed();
                }
            }
            "result" => self.result(head.subtype, &fields),
            "rate_limit_event" => {
                let info = fields.rate_limit_info.map(Json::from_raw);
                let metered = self.shared.state.lock().metered;
                let info = info.filter(|_| !metered);
                let plan = info.and_then(|info| self.meter.limited(&info));
                self.out.extend(plan.map(Event::Plan));
            }
            "system" => self.system(head.subtype.unwrap_or_default(), &fields, line),
            _ => {}
        }
    }

    /// Announce the conversation's id, or its new one after `/clear`.
    fn identify(&mut self, session: &str) {
        if self.session != session {
            session.clone_into(&mut self.session);
        }
        if self.turn.is_some() {
            self.announce();
        }
    }
    fn announce(&mut self) {
        if self.bound.as_ref() == Some(&self.session) {
            return;
        }
        self.known.started(&self.session, &self.shared);
        self.bound = Some(self.session.clone());
        let native_id = self.session.clone();
        self.out.push(Event::Bound { native_id, state: self.home.state().json() });
    }

    // Turns

    fn begin(&mut self, prompt: Option<Arc<str>>) {
        self.announce();
        self.shared.state.lock().turn = true;
        self.turn = Some(Turn::default());
        self.out.push(Event::TurnStarted { prompt });
    }

    /// The main conversation is doing something, so a turn is running.
    fn active(&mut self) {
        if self.turn.is_none() {
            self.begin(None);
        }
        self.open();
    }

    /// What happens to one of the messages in Claude Code's queue.
    fn lifecycle(&mut self, id: &str, step: &str) {
        let mut state = self.shared.state.lock();
        let Some(sent) = state.sent.get_mut(id) else {
            drop(state);
            // It also queues messages of its own, such as scheduled prompts.
            if step == "started" && self.turn.is_none() {
                self.begin(None);
            }
            return;
        };
        let (steered, started) = (sent.steered, sent.started);
        let outcome = match step {
            "cancelled" if !started && sent.receipt.is_some() => Err(SendError::Refused(
                Error::conflict("This message was withdrawn.").code("prompt-withdrawn"),
            )),
            _ => Ok(()),
        };
        let refused = outcome.is_err();
        if let Some(receipt) = sent.receipt.take() {
            let _ = receipt.send(outcome);
        }
        if matches!(step, "completed" | "cancelled") {
            state.sent.remove(id);
        }
        drop(state);
        match step {
            "started" => self.taken(id),
            // Interrupted before it began. Whoever sent it waits for a turn.
            "cancelled" if !started && !refused && !steered && self.turn.is_none() => {
                self.begin(Some(id.into()));
                self.end_turn(Outcome::Interrupted);
            }
            _ => {}
        }
    }

    /// Claude Code took this prompt from its queue.
    fn taken(&mut self, id: &str) {
        let (prompt, more) = {
            let mut state = self.shared.state.lock();
            let Some(sent) = state.sent.get_mut(id).filter(|sent| !sent.started) else { return };
            sent.started = true;
            let id = sent.prompt.id.clone();
            (id, state.sent.values().any(|sent| !sent.started))
        };
        match &mut self.turn {
            None => {
                self.begin(Some(prompt.clone()));
                if let Some(turn) = &mut self.turn {
                    turn.opening.push(prompt);
                }
            }
            Some(turn) if !turn.opening.is_empty() => turn.opening.push(prompt),
            Some(_) => return self.show(&[prompt], true),
        }
        // Prompts waiting together may be taken together.
        if !more {
            self.open();
        }
    }

    fn open(&mut self) {
        if let Some(turn) = &mut self.turn {
            let prompts = std::mem::take(&mut turn.opening);
            self.show(&prompts, false);
        }
    }

    /// Prompts taken together become one message, with the id of the last.
    fn show(&mut self, prompts: &[Arc<str>], steered: bool) {
        let Some(last) = prompts.last() else { return };
        let mut message = UserMessage { editable: !steered, steered, ..UserMessage::default() };
        let state = self.shared.state.lock();
        for sent in prompts.iter().filter_map(|id| state.sent.get(id)) {
            join(&mut message.text, &sent.prompt.text);
            message.images.extend(
                sent.prompt.images.iter().map(|image| Image::Inline {
                    mime: image.mime.clone(),
                    data: image.data.clone(),
                }),
            );
        }
        drop(state);
        self.item(Item { id: last.clone(), at: Millis::now(), body: Body::User(message) });
        for prompt in prompts {
            self.out.push(Event::PromptSeen { prompt: prompt.clone(), item: last.clone() });
        }
    }

    fn result(&mut self, subtype: Option<&str>, fields: &Fields<'_>) {
        let errors = fields.errors.as_deref().unwrap_or_default().join("\n");
        let failed =
            fields.is_error == Some(true) || subtype.is_some_and(|kind| kind.starts_with("error_"));
        if self.turn.is_none() {
            // It could not start and says why before leaving.
            let mut state = self.shared.state.lock();
            if failed && !state.started {
                state.last_words = errors;
            }
            return;
        }
        let outcome = match fields.terminal_reason {
            Some("aborted_streaming" | "aborted_tools") => Outcome::Interrupted,
            _ if !failed => Outcome::Done,
            _ => {
                let text = fields.result.as_deref().filter(|_| errors.is_empty());
                let text = text.unwrap_or(&errors).trim();
                let text = if text.is_empty() { "Claude Code could not finish." } else { text };
                Outcome::Failed { message: plain(text).into_owned() }
            }
        };
        self.fast(fields.fast_mode_state);
        self.end_turn(outcome);
        self.measure();
        let scheduled = self.shared.state.lock().tasks.has_schedule();
        if std::mem::take(&mut self.rescheduled) || scheduled {
            self.shared.link.ask_for(Topic::Schedule, self.greeting.clone());
        }
    }

    fn end_turn(&mut self, outcome: Outcome) {
        self.open();
        self.stream.abandon(&mut self.out);
        self.passed();
        self.delivered.clear();
        self.turn = None;
        {
            let mut state = self.shared.state.lock();
            state.turn = false;
            state.sent.retain(|_, sent| !sent.started);
            state.tasks.turn_ended();
        }
        self.work_changed();
        self.out.push(Event::TurnEnded { outcome });
    }

    // Messages

    fn assistant(&mut self, line: &[u8]) {
        let Some(mut record) = Record::read(line) else { return };
        self.active();
        self.superseded(line);
        if let Some(id) = record.message.as_ref().and_then(|message| message.id) {
            record.block = self.stream.block(id);
        }
        self.record(&record, line);
    }

    fn user(&mut self, line: &[u8]) {
        let Some(record) = Record::read(line) else { return };
        // Our own prompt comes back once it is part of the conversation.
        if let Some(id) = record.uuid
            && self.shared.state.lock().sent.contains_key(id)
        {
            return self.taken(id);
        }
        self.record(&record, line);
    }

    fn record(&mut self, record: &Record<'_>, line: &[u8]) {
        let mut items = Vec::new();
        self.reader.read(record, line, &mut items);
        if let Some(uuid) = record.uuid
            && !items.is_empty()
        {
            let ids = items.iter().map(|item| item.id.clone()).collect();
            self.delivered.insert(uuid.to_owned(), ids);
        }
        for item in items {
            if let Body::Call(ToolCall { name, .. }) = &item.body {
                self.rescheduled |= schedules(name);
            }
            self.stream.finished(item, &mut self.out);
        }
        if record.is_aborted() {
            self.stream.aborted();
        }
    }

    fn superseded(&mut self, line: &[u8]) {
        if memmem::find(line, b"\"supersedes\"").is_none() {
            return;
        }
        let Ok(fields) = serde_json::from_slice::<Fields<'_>>(line) else { return };
        self.withdraw(fields.supersedes.as_deref().unwrap_or_default());
    }
    fn withdraw(&mut self, messages: &[&str]) {
        for message in messages {
            let ids = self.delivered.remove(*message).unwrap_or_default();
            self.out.extend(ids.into_iter().map(|id| Event::Remove { id }));
        }
    }

    /// Subagents' messages belong to their own transcripts. They say which
    /// model the agent uses.
    fn agent_reply(&mut self, line: &[u8]) {
        let Some(record) = Record::read(line) else { return };
        let Some(message) = &record.message else { return };
        let blocks = message.blocks();
        self.rescheduled |= blocks.iter().any(|block| block.name.as_deref().is_some_and(schedules));
        if let (Some(agent), Some(model)) = (record.agent, message.model) {
            self.shared.state.lock().tasks.model(agent, model);
            self.work_changed();
        }
    }

    fn item(&mut self, item: Item) {
        self.out.push(Event::Item(Arc::new(item)));
    }

    /// Show something that is only true for the moment.
    fn passing(&mut self, kind: NoticeKind, title: &str, detail: &str) {
        let id: ItemId = "passing".into();
        self.passing = Some(id.clone());
        let body = Body::Notice(notice(kind, Tone::Info, title, detail));
        self.item(Item { id, at: Millis::now(), body });
    }
    fn passed(&mut self) {
        self.out.extend(self.passing.take().map(|id| Event::Remove { id }));
    }

    // System messages

    fn system(&mut self, subtype: &str, fields: &Fields<'_>, line: &[u8]) {
        match subtype {
            "init" => {
                self.model(fields.model.as_deref());
                self.permission(fields.permission_mode);
                self.fast(fields.fast_mode_state);
            }
            "status" => {
                self.permission(fields.permission_mode);
                match fields.status {
                    Some("requesting") => self.active(),
                    Some("compacting") => {
                        self.active();
                        self.passing(NoticeKind::Compaction, "Compacting the conversation", "");
                    }
                    _ => {}
                }
                match fields.compact_result {
                    Some("failed") => {
                        self.passed();
                        let error = plain(fields.compact_error.as_deref().unwrap_or_default());
                        let title = "The conversation could not be compacted";
                        let body = notice(NoticeKind::Compaction, Tone::Danger, title, &error);
                        let id = fields.uuid.unwrap_or("compaction").into();
                        self.item(Item { id, at: Millis::now(), body: Body::Notice(body) });
                    }
                    Some(_) => self.passed(),
                    None => {}
                }
            }
            // Every turn ends with a result before this. If one ever does not,
            // the conversation must not look busy for good.
            "session_state_changed" if fields.state == Some("idle") && self.turn.is_some() => {
                self.end_turn(Outcome::Done);
            }
            "api_retry" => {
                self.active();
                let mut detail = match (fields.attempt, fields.max_retries) {
                    (Some(attempt), Some(most)) => format!("Attempt {attempt} of {most}"),
                    _ => String::new(),
                };
                let status = fields.error_status.map(|status| format!("Error {status}"));
                let error = fields.error.as_deref().filter(|error| *error != "unknown");
                let error = error.map(|error| error.replace('_', " "));
                if let Some(reason) = error.or(status) {
                    join(&mut detail, &reason);
                }
                self.passing(NoticeKind::Retry, "Trying again", &detail);
            }
            "background_tasks_changed" => {
                self.shared.state.lock().tasks.listed(fields.tasks.as_deref().unwrap_or_default());
                self.work_changed();
            }
            "task_started" | "task_updated" | "task_progress" | "task_notification" => {
                if let Ok(news) = serde_json::from_slice::<News<'_>>(line) {
                    self.task(subtype, &news);
                }
            }
            _ => {
                let Some(record) = Record::read(line) else { return };
                self.withdraw(fields.retracted_message_uuids.as_deref().unwrap_or_default());
                self.record(&record, line);
                if subtype == "compact_boundary" {
                    self.shared.link.ask_for(Topic::Context, Meter::context_request());
                }
                if subtype == "model_refusal_fallback" && fields.scope != Some("local") {
                    self.model(fields.fallback_model.as_deref());
                }
            }
        }
    }

    fn task(&mut self, subtype: &str, news: &News<'_>) {
        let mut items = Vec::new();
        let mut state = self.shared.state.lock();
        let tasks = &mut state.tasks;
        match subtype {
            "task_started" => {
                let call = news.tool_use_id.unwrap_or_default();
                tasks.started(news, self.reader.agents.assignment(call));
                items.extend(self.reader.agents.started(call, news.task_id, None));
            }
            "task_updated" => tasks.patched(news),
            "task_progress" => tasks.progressed(news),
            _ => {
                if tasks.finished(news) {
                    let end = Finished {
                        task: news.task_id,
                        call: news.tool_use_id,
                        status: news.status.unwrap_or_default(),
                        summary: news.summary.as_deref().unwrap_or_default(),
                        report: news.report(),
                    };
                    self.reader.finished(&end, news.run_id, Millis::now(), &mut items);
                }
            }
        }
        drop(state);
        self.out.extend(items.into_iter().map(|item| Event::Item(Arc::new(item))));
        self.work_changed();
    }

    fn work_changed(&mut self) {
        let work = {
            let state = self.shared.state.lock();
            state.tasks.work(|agent| state.is_asking(agent))
        };
        self.shared.work.send_modify(|count| *count += 1);
        if work != self.work {
            self.work.clone_from(&work);
            self.out.push(Event::Work(work));
        }
    }

    // Settings

    fn model(&mut self, model: Option<&str>) {
        let Some(model) = model else { return };
        let catalog = self.known.catalog();
        let known = |wanted: &dyn Fn(&Model) -> bool| {
            let mut models = catalog.iter().flat_map(|catalog| &catalog.models);
            models.find(|model| wanted(model))
        };
        let mut state = self.shared.state.lock();
        // At first there is only our choice to compare with, if we made one.
        let expected = state.model.replace(model.to_owned()).or_else(|| {
            let chosen = state.selection.model.as_ref()?;
            known(&|known| known.id == *chosen)?.resolved.clone()
        });
        if expected.is_none_or(|expected| expected == model) {
            return;
        }
        let same = |known: &Model| {
            known.id == model || (known.id != "default" && known.resolved.as_deref() == Some(model))
        };
        let name = known(&same).map_or_else(|| model.to_owned(), |known| known.id.clone());
        state.selection.model = Some(name.clone());
        drop(state);
        let model = Some(Some(name));
        self.out.push(Event::Settings(Settings { model, ..Settings::default() }));
    }

    fn permission(&mut self, mode: Option<&str>) {
        let news = mode.and_then(|mode| self.shared.state.lock().permission(mode));
        self.out.extend(news.map(Event::Settings));
    }

    fn fast(&mut self, state: Option<&str>) {
        let Some(on) = state.map(|state| state != "off") else { return };
        let selection = &mut self.shared.state.lock().selection;
        if std::mem::replace(&mut selection.fast, on) != on {
            self.out.push(Event::Settings(Settings { fast: Some(on), ..Settings::default() }));
        }
    }

    fn effort(&mut self, defaults: Defaults) {
        let selection = &mut self.shared.state.lock().selection;
        // Without a choice of ours there is nothing it could differ from.
        if selection.effort.is_some() && selection.effort != defaults.applied.effort {
            selection.effort.clone_from(&defaults.applied.effort);
            let effort = Some(defaults.applied.effort);
            self.out.push(Event::Settings(Settings { effort, ..Settings::default() }));
        }
    }

    // Requests and answers

    fn asked(&mut self, id: &str, request: &RawValue) {
        let Some(pending) = asks::read(id, request) else {
            // Left unanswered on purpose: an answer, even an error, could be
            // taken for a decision nobody made.
            tracing::debug!("a request this version does not know");
            return;
        };
        let ask = pending.ask.clone();
        if ask.agent_id.is_none() {
            self.active();
        }
        self.shared.state.lock().asks.push(pending);
        self.out.push(Event::Asked(ask));
        self.work_changed();
    }

    fn response(&mut self, line: &[u8]) {
        let Ok(Response { response }) = serde_json::from_slice::<Response<'_>>(line) else {
            return;
        };
        let reply = match response.subtype {
            "success" => Ok(response.response.map(Json::from_raw).unwrap_or_default()),
            _ => Err(Refusal {
                message: response.error.unwrap_or_default(),
                code: response.error_code,
            }),
        };
        let Some((topic, reply)) = self.shared.link.answered(response.request_id, reply) else {
            return;
        };
        let answer = match reply {
            Ok(answer) => answer,
            Err(refusal) => {
                tracing::debug!(?topic, ?refusal, "Claude Code did not answer");
                return;
            }
        };
        match topic {
            Topic::Context => {
                self.out.extend(self.meter.context_answer(&answer).map(Event::Context));
            }
            Topic::Plan => self.out.extend(self.meter.plan_answer(&answer).map(Event::Plan)),
            Topic::Schedule => {
                let scheduled = tasks::scheduled(&answer);
                self.shared.state.lock().tasks.schedule(scheduled);
                self.work_changed();
            }
            Topic::Applied => self.effort(answer.read().unwrap_or_default()),
        }
    }
}

/// A message with images can be megabytes. Other tasks should not wait for it.
fn heavy<T>(bytes: usize, work: impl FnOnce() -> T) -> T {
    use tokio::runtime::{Handle, RuntimeFlavor};
    // Moving the other tasks away needs a thread to move them to.
    if bytes > 256 << 10 && Handle::current().runtime_flavor() == RuntimeFlavor::MultiThread {
        return tokio::task::block_in_place(work);
    }
    work()
}

/// Tools that make Claude Code send itself a prompt later.
fn schedules(tool: &str) -> bool {
    matches!(tool, "ScheduleWakeup" | "CronCreate" | "CronDelete")
}
