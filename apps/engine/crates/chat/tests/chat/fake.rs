//! An agent that says what the test says, and saves when the test says so.

use base::{Error, Millis, Result};
use harness::{
    AgentPage, Ask, Body, Capabilities, Catalog, Command, ContextUsage, Conversation, Cut,
    Decision, Event, Events, Execution, Fork, Harness, Image, Info, Item, ItemId, Json, Later,
    Launch, Model, Notice, NoticeKind, OneShot, Outcome, Phase, Prompt, Saved, Selection,
    SendError, Timeline, Tone, ToolCall, ToolKind, ToolResult, UserMessage, WorkStatus,
};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde_json::{Value, json};
use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::mpsc;

/// What the engine asked of the agent.
#[derive(Debug)]
pub enum Call {
    Send(Prompt),
    Steer(Prompt),
    Interrupt,
    Decide(Arc<str>, Decision),
}

pub struct Fake {
    info: Info,
    talks: mpsc::UnboundedSender<Talk>,
    started: tokio::sync::Mutex<mpsc::UnboundedReceiver<Talk>>,
    /// Saved history by native id.
    pub files: Mutex<FxHashMap<String, Saves>>,
    pub reads: AtomicU64,
    ids: AtomicU64,
    /// Reading history fails with this.
    pub broken: Mutex<Option<&'static str>>,
    /// How long reading history takes.
    pub slow: Mutex<Duration>,
    /// The next start fails with this.
    pub refuse: Mutex<Option<&'static str>>,
    pub agent: Mutex<Option<AgentPage>>,
}

/// An epoch, and the items.
type Saves = (u64, Vec<Arc<Item>>);

/// The test's end of a running agent.
pub struct Talk {
    pub native_id: String,
    pub calls: mpsc::UnboundedReceiver<Call>,
    events: Events,
    items: u64,
    clock: i64,
}

struct Line {
    calls: mpsc::UnboundedSender<Call>,
    events: Events,
    keeps_full_access: bool,
}

impl Fake {
    pub fn new(id: &'static str, label: &'static str) -> Arc<Self> {
        let (talks, started) = mpsc::unbounded_channel();
        let can = Capabilities {
            steer: true,
            plan: true,
            effort: true,
            fast: true,
            images: true,
            fork: true,
            agents: true,
        };
        Arc::new(Self {
            info: Info {
                id,
                label,
                can,
                permission_modes: vec!["ask", "auto", harness::UNRESTRICTED],
            },
            talks,
            started: tokio::sync::Mutex::new(started),
            files: Mutex::default(),
            reads: AtomicU64::new(0),
            ids: AtomicU64::new(1),
            broken: Mutex::default(),
            slow: Mutex::default(),
            refuse: Mutex::default(),
            agent: Mutex::default(),
        })
    }

    pub async fn next(&self) -> Talk {
        self.started.lock().await.recv().await.expect("the fake outlives its agents")
    }

    /// Save these items. One that is there already is replaced where it is.
    pub fn save(&self, native_id: &str, items: &[Arc<Item>]) {
        let mut files = self.files.lock();
        let (_, saved) = files.entry(native_id.to_owned()).or_insert((1, vec![]));
        for item in items {
            match saved.iter_mut().find(|known| known.id == item.id) {
                Some(known) => *known = item.clone(),
                None => saved.push(item.clone()),
            }
        }
    }
}

impl Harness for Fake {
    fn info(&self) -> &Info {
        &self.info
    }
    fn catalog(&self, _refresh: bool) -> Later<'_, Result<Arc<Catalog>>> {
        let model = |id: &str, efforts: &[&str], fast| Model {
            id: id.into(),
            label: id.to_uppercase(),
            efforts: Some(efforts.iter().map(|effort| (*effort).to_owned()).collect()),
            fast: Some(fast),
            resolved: Some(format!("{id}-2026")),
        };
        Box::pin(async move {
            Ok(Arc::new(Catalog {
                models: vec![model("big", &["low", "high"], true), model("small", &[], false)],
                default_model: Some("big".into()),
                ..Catalog::default()
            }))
        })
    }
    fn commands(&self, _cwd: PathBuf) -> Later<'_, Result<Vec<Command>>> {
        let command = |name: &str, kind| Command {
            name: name.into(),
            description: "d".repeat(500),
            argument_hint: None,
            kind,
        };
        Box::pin(async move {
            Ok(vec![
                command("review", "skill"),
                command("compact", "builtin"),
                command("not a token", "command"),
                command("review", "command"),
            ])
        })
    }
    fn start(&self, launch: Launch, events: Events) -> Later<'_, Result<Arc<dyn Conversation>>> {
        Box::pin(async move {
            if let Some(why) = self.refuse.lock().take() {
                return Err(Error::unavailable(why));
            }
            let native_id = launch.saved.as_ref().map_or_else(
                || format!("native-{}", self.ids.fetch_add(1, Ordering::SeqCst)),
                |saved| saved.native_id.clone(),
            );
            events.send(Event::Bound { native_id: native_id.clone(), state: None }).await;
            let (calls, receiver) = mpsc::unbounded_channel();
            let items = self.files.lock().get(&native_id).map_or(0, |(_, items)| items.len());
            let talk = Talk {
                native_id,
                calls: receiver,
                events: events.clone(),
                items: items as u64 * 1000,
                clock: 1_800_000_000_000 + items as i64 * 1000,
            };
            self.talks.send(talk).ok();
            let keeps_full_access = self.info.id == "codex"
                && launch.permission_mode.as_deref() == Some(harness::UNRESTRICTED);
            let line: Arc<dyn Conversation> = Arc::new(Line { calls, events, keeps_full_access });
            Ok(line)
        })
    }
    fn history(
        &self,
        saved: Saved,
        previous: Option<Arc<Timeline>>,
    ) -> Later<'_, Result<Arc<Timeline>>> {
        Box::pin(async move {
            self.reads.fetch_add(1, Ordering::SeqCst);
            let read = || self.files.lock().get(&saved.native_id).cloned().unwrap_or((1, vec![]));
            let (epoch, items) = read();
            if let Some(why) = *self.broken.lock() {
                return Err(Error::unavailable(why));
            }
            let slow = *self.slow.lock();
            if !slow.is_zero() {
                tokio::time::sleep(slow).await;
            }
            let same = |previous: &Arc<Timeline>| {
                let mut pairs = previous.items.iter().zip(&items);
                previous.epoch == epoch
                    && previous.items.len() == items.len()
                    && pairs.all(|(a, b)| Arc::ptr_eq(a, b))
            };
            if let Some(previous) = previous.filter(same) {
                return Ok(previous);
            }
            let revision = self.ids.fetch_add(1, Ordering::SeqCst);
            Ok(Arc::new(Timeline { items, epoch, revision, bookmark: Box::new(()) }))
        })
    }
    fn image(&self, _: Saved, _: ItemId, index: usize) -> Later<'_, Result<Vec<u8>>> {
        Box::pin(async move { Ok(vec![index as u8 + 1; 5]) })
    }
    fn agent(&self, _: Saved, id: Arc<str>, _: Option<String>) -> Later<'_, Result<AgentPage>> {
        let page = self.agent.lock().clone().filter(|page| page.agent_id == id);
        Box::pin(async move { page.ok_or_else(|| Error::not_found("No such agent.")) })
    }
    fn fork(&self, fork: Fork) -> Later<'_, Result<Saved>> {
        Box::pin(async move {
            let mut files = self.files.lock();
            let mut history = files.get(&fork.from.native_id).cloned().unwrap_or_default();
            if let Cut::Before(cut) = &fork.cut {
                let at = history.1.iter().position(|item| item.id == *cut);
                history.1.truncate(at.ok_or_else(|| Error::not_found("That message is gone."))?);
            }
            let native_id = format!("fork-{}", self.ids.fetch_add(1, Ordering::SeqCst));
            files.insert(native_id.clone(), history);
            Ok(Saved { native_id, state: None, cwd: fork.cwd })
        })
    }
    fn complete(&self, _: OneShot) -> Later<'_, Result<String>> {
        Box::pin(std::future::pending())
    }
    fn shutdown(&self) -> Later<'_, ()> {
        Box::pin(async {})
    }
}

impl Line {
    fn tell(&self, call: Call) -> Result<()> {
        self.calls.send(call).map_err(|_| Error::unavailable("The process is gone."))
    }
    fn hand_over(&self, call: Call) -> Result<(), SendError> {
        self.tell(call).map_err(SendError::Unknown)
    }
}
impl Conversation for Line {
    fn turn_keeps_full_access(&self) -> bool {
        self.keeps_full_access
    }

    fn send(&self, prompt: Prompt) -> Later<'_, Result<(), SendError>> {
        Box::pin(async move { self.hand_over(Call::Send(prompt)) })
    }
    fn steer(&self, prompt: Prompt) -> Later<'_, Result<(), SendError>> {
        Box::pin(async move { self.hand_over(Call::Steer(prompt)) })
    }
    fn interrupt(&self) -> Later<'_, Result<()>> {
        Box::pin(async move { self.tell(Call::Interrupt) })
    }
    fn select(&self, _: Selection) -> Later<'_, Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn set_permission_mode(&self, _: String) -> Later<'_, Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn set_plan(&self, _: bool) -> Later<'_, Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn decide(&self, id: Arc<str>, decision: Decision) -> Later<'_, Result<()>> {
        Box::pin(async move { self.tell(Call::Decide(id, decision)) })
    }
    fn stop_work(&self, _: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn background(&self, _: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn close(&self) -> Later<'_, ()> {
        Box::pin(async {
            self.events.send(Event::Closed(Ok(()))).await;
        })
    }
}

impl Talk {
    pub async fn emit(&self, event: Event) {
        self.events.send(event).await;
    }
    /// Say something that shows in the state once everything before it does.
    pub async fn mark(&mut self) -> u64 {
        self.items += 1;
        let tokens = self.items;
        self.emit(Event::Context(ContextUsage { tokens, limit: 1_000_000 })).await;
        tokens
    }
    pub async fn call(&mut self) -> Call {
        self.calls.recv().await.expect("the engine ended this agent")
    }
    /// The next prompt, as a new turn or into the running one.
    pub async fn prompt(&mut self) -> Prompt {
        loop {
            if let Call::Send(prompt) | Call::Steer(prompt) = self.call().await {
                return prompt;
            }
        }
    }
    pub async fn begins(&mut self, prompt: &Prompt) -> Arc<Item> {
        self.emit(Event::TurnStarted { prompt: Some(prompt.id.clone()) }).await;
        self.shows(prompt, false).await
    }
    /// The prompt appears in the conversation.
    pub async fn shows(&mut self, prompt: &Prompt, steered: bool) -> Arc<Item> {
        let images = prompt
            .images
            .iter()
            .map(|image| Image::Inline { mime: image.mime.clone(), data: image.data.clone() });
        let message = UserMessage {
            text: prompt.text.clone(),
            images: images.collect(),
            editable: !steered,
            steered,
        };
        let item = self.item(Body::User(message)).await;
        self.emit(Event::PromptSeen { prompt: prompt.id.clone(), item: item.id.clone() }).await;
        item
    }
    pub fn make(&mut self, body: Body) -> Arc<Item> {
        self.items += 1;
        self.clock += 1000;
        let id: ItemId = match &body {
            Body::Result(result) => format!("{}:result", result.call_id).into(),
            Body::Call(call) => call.call_id.clone(),
            _ => format!("{}/{}", self.native_id, self.items).into(),
        };
        Arc::new(Item { id, at: Millis(self.clock), body })
    }
    pub async fn item(&mut self, body: Body) -> Arc<Item> {
        let item = self.make(body);
        self.emit(Event::Item(item.clone())).await;
        item
    }
    pub async fn says(&mut self, text: &str) -> Arc<Item> {
        self.item(said(text, None)).await
    }
    pub async fn appends(&self, item: &mut Arc<Item>, more: &str) {
        if let Body::Assistant { text, .. } | Body::Thinking { text } =
            &mut Arc::make_mut(item).body
        {
            text.push_str(more);
        }
        self.emit(Event::Append { id: item.id.clone(), text: more.into() }).await;
    }
    pub async fn calls(&mut self, id: &str, kind: ToolKind, input: Value) -> Arc<Item> {
        self.item(call(id, kind, input)).await
    }
    pub async fn returns(&mut self, id: &str, text: &str) -> Arc<Item> {
        self.item(result(id, text)).await
    }
    pub async fn asks(&self, ask: Ask) {
        self.emit(Event::Asked(ask)).await;
    }
    pub async fn ends(&self) {
        self.emit(Event::TurnEnded { outcome: Outcome::Done }).await;
    }
}

pub fn said(text: &str, phase: Option<Phase>) -> Body {
    Body::Assistant { text: text.into(), phase, plan: false }
}
pub fn call(id: &str, kind: ToolKind, input: Value) -> Body {
    Body::Call(ToolCall {
        call_id: id.into(),
        kind,
        title: format!("{kind:?}").into(),
        name: kind.as_str().into(),
        input: Json::from_value(&input),
        agent: None,
    })
}
pub fn result(id: &str, text: &str) -> Body {
    Body::Result(ToolResult {
        call_id: id.into(),
        text: text.into(),
        failed: false,
        images: vec![],
        execution: None,
        detail: None,
    })
}
pub fn exited(id: &str, text: &str, code: i64) -> Body {
    Body::Result(ToolResult {
        call_id: id.into(),
        text: text.into(),
        failed: code != 0,
        images: vec![],
        execution: Some(Execution {
            exit_code: Some(code),
            output_is_text: true,
            ..Execution::default()
        }),
        detail: None,
    })
}
pub fn notice(kind: NoticeKind, tone: Tone, title: &str) -> Body {
    Body::Notice(Notice { kind, tone, title: title.into(), detail: String::new(), inbound: None })
}
pub fn shell(command: &str) -> Value {
    json!({ "command": command })
}
pub fn agent_page(id: &str, items: Vec<Arc<Item>>) -> AgentPage {
    AgentPage {
        agent_id: id.into(),
        title: "Map the checkout".into(),
        name: Some("Atlas".into()),
        role: Some("explorer".into()),
        status: WorkStatus::Completed,
        prompt: "Look around".into(),
        model: Some("small".into()),
        context: None,
        items,
        before: Some("older".into()),
        starting: false,
        partial: true,
        reported: Some("Done.".into()),
    }
}
