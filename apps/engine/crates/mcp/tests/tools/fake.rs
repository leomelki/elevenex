//! An agent that acts on words in its prompt: `hold` works until it is stopped
//! or released, `question` and `permission` ask first, `break` fails. Anything
//! else is done at once.

use base::{Error, Millis, Result};
use harness::{
    AgentPage, Ask, AskKind, Body, Capabilities, Catalog, Choice, Command, Conversation, Cut,
    Decision, Event, Events, Fork, Harness, Info, Item, Json, Later, Launch, Model, OneShot,
    Outcome, Prompt, Question, Saved, Selection, SendError, Timeline, ToolCall, ToolKind,
    ToolResult, UserMessage,
};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use session::Envelope;
use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
};
use tokio::sync::{Notify, mpsc};

type Files = Arc<Mutex<FxHashMap<String, Vec<Arc<Item>>>>>;

pub struct Fake {
    info: Info,
    pub files: Files,
    /// Lets everything that holds go on.
    pub release: Arc<Notify>,
    ids: Arc<AtomicI64>,
    /// Decisions agents were given.
    pub decided: Arc<Mutex<Vec<Decision>>>,
}

enum Order {
    Prompt(Prompt),
    Interrupt,
    Decide(Decision),
}

struct Line(mpsc::UnboundedSender<Order>, Arc<Events>);

struct Agent {
    native_id: String,
    events: Arc<Events>,
    orders: mpsc::UnboundedReceiver<Order>,
    files: Files,
    release: Arc<Notify>,
    ids: Arc<AtomicI64>,
    decided: Arc<Mutex<Vec<Decision>>>,
}

impl Fake {
    pub fn new(id: &'static str) -> Arc<Self> {
        Self::with(id, vec!["default", "bypassPermissions"])
    }
    pub fn with(id: &'static str, permission_modes: Vec<&'static str>) -> Arc<Self> {
        let can = Capabilities { plan: true, effort: true, fork: true, ..Capabilities::default() };
        Arc::new(Self {
            info: Info { id, label: id, can, permission_modes },
            files: Files::default(),
            release: Arc::default(),
            ids: Arc::new(AtomicI64::new(1)),
            decided: Arc::default(),
        })
    }
}

impl Harness for Fake {
    fn info(&self) -> &Info {
        &self.info
    }
    fn catalog(&self, _: bool) -> Later<'_, Result<Arc<Catalog>>> {
        let model = |id: &str| Model {
            id: id.into(),
            label: id.to_uppercase(),
            efforts: Some(vec!["low".into(), "high".into()]),
            ..Model::default()
        };
        let models = vec![model("big"), model("small")];
        Box::pin(async {
            Ok(Arc::new(Catalog {
                models,
                default_model: Some("big".into()),
                ..Catalog::default()
            }))
        })
    }
    fn commands(&self, _: PathBuf) -> Later<'_, Result<Vec<Command>>> {
        Box::pin(async { Ok(vec![]) })
    }
    fn start_managed(
        &self,
        launch: Launch,
        events: Events,
        access: harness::ManagedAccess,
    ) -> Later<'_, Result<Arc<dyn Conversation>>> {
        assert_eq!(launch.permission_mode.as_deref(), Some("acceptEdits"));
        assert!(launch.extra_dirs.is_empty());
        assert_eq!(launch.mcp.is_some(), access == harness::ManagedAccess::Workspace);
        self.start(launch, events)
    }
    fn start(&self, launch: Launch, events: Events) -> Later<'_, Result<Arc<dyn Conversation>>> {
        Box::pin(async move {
            let native_id = launch.saved.map_or_else(
                || format!("{}-{}", self.info.id, self.ids.fetch_add(1, Ordering::SeqCst)),
                |saved| saved.native_id,
            );
            events.send(Event::Bound { native_id: native_id.clone(), state: None }).await;
            let (orders, received) = mpsc::unbounded_channel();
            let events = Arc::new(events);
            let agent = Agent {
                native_id,
                events: events.clone(),
                orders: received,
                files: self.files.clone(),
                release: self.release.clone(),
                ids: self.ids.clone(),
                decided: self.decided.clone(),
            };
            tokio::spawn(agent.live());
            Ok(Arc::new(Line(orders, events)) as Arc<dyn Conversation>)
        })
    }
    fn history(&self, saved: Saved, _: Option<Arc<Timeline>>) -> Later<'_, Result<Arc<Timeline>>> {
        Box::pin(async move {
            let items = self.files.lock().get(&saved.native_id).cloned().unwrap_or_default();
            let revision = items.len() as u64;
            Ok(Arc::new(Timeline { items, epoch: 1, revision, bookmark: Box::new(()) }))
        })
    }
    fn image(&self, _: Saved, _: Arc<str>, _: usize) -> Later<'_, Result<Vec<u8>>> {
        Box::pin(async { Err(Error::not_found("none")) })
    }
    fn agent(&self, _: Saved, _: Arc<str>, _: Option<String>) -> Later<'_, Result<AgentPage>> {
        Box::pin(async { Err(Error::not_found("none")) })
    }
    fn fork(&self, fork: Fork) -> Later<'_, Result<Saved>> {
        Box::pin(async move {
            let mut files = self.files.lock();
            let mut items = files.get(&fork.from.native_id).cloned().unwrap_or_default();
            if let Cut::Before(cut) = &fork.cut {
                let at = items.iter().position(|item| item.id == *cut);
                items.truncate(at.ok_or_else(|| Error::not_found("That message is gone."))?);
            }
            let native_id = format!("copy-{}", self.ids.fetch_add(1, Ordering::SeqCst));
            files.insert(native_id.clone(), items);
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
    fn order(&self, order: Order) -> Result<()> {
        self.0.send(order).map_err(|_| Error::unavailable("The process is gone."))
    }
}
impl Conversation for Line {
    fn send(&self, prompt: Prompt) -> Later<'_, Result<(), SendError>> {
        Box::pin(async move { self.order(Order::Prompt(prompt)).map_err(SendError::Refused) })
    }
    fn steer(&self, _: Prompt) -> Later<'_, Result<(), SendError>> {
        Box::pin(async { Err(SendError::Refused(Error::conflict("no").code("no-turn"))) })
    }
    fn interrupt(&self) -> Later<'_, Result<()>> {
        Box::pin(async move { self.order(Order::Interrupt) })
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
    fn decide(&self, _: Arc<str>, decision: Decision) -> Later<'_, Result<()>> {
        Box::pin(async move { self.order(Order::Decide(decision)) })
    }
    fn stop_work(&self, _: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn background(&self, _: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn close(&self) -> Later<'_, ()> {
        Box::pin(async {
            self.1.send(Event::Closed(Ok(()))).await;
        })
    }
}

impl Agent {
    async fn live(mut self) {
        while let Some(order) = self.orders.recv().await {
            if let Order::Prompt(prompt) = order {
                let outcome = self.turn(prompt).await;
                self.events.send(Event::TurnEnded { outcome }).await;
            }
        }
    }

    async fn turn(&mut self, prompt: Prompt) -> Outcome {
        self.events.send(Event::TurnStarted { prompt: Some(prompt.id.clone()) }).await;
        let message =
            UserMessage { text: prompt.text.clone(), editable: true, ..UserMessage::default() };
        let item = self.item(Body::User(message)).await;
        self.events.send(Event::PromptSeen { prompt: prompt.id, item }).await;
        let text = Envelope::decode(&prompt.text).text;
        if text.contains("break") {
            return Outcome::Failed { message: "Out of credit".into() };
        }
        if text.contains("hold") {
            let release = self.release.clone();
            tokio::select! {
                () = release.notified() => {}
                order = self.orders.recv() => {
                    assert!(matches!(order, None | Some(Order::Interrupt)));
                    return Outcome::Interrupted;
                }
            }
        }
        if text.contains("question") || text.contains("permission") {
            let kind = if text.contains("question") {
                let choice = |label: &str| Choice { label: label.into(), detail: String::new() };
                AskKind::Questions {
                    message: String::new(),
                    questions: vec![Question {
                        id: "colour".into(),
                        text: "Which colour?".into(),
                        multiple: false,
                        choices: vec![choice("Red"), choice("Blue")],
                    }],
                    blocking: true,
                }
            } else {
                AskKind::Permission {
                    title: "Run a command".into(),
                    description: String::new(),
                    input: Json::from_value(&serde_json::json!({ "command": "rm -r build" })),
                    can_always: false,
                }
            };
            let ask =
                Ask { id: "ask-1".into(), at: Millis::now(), kind, call_id: None, agent_id: None };
            self.events.send(Event::Asked(ask)).await;
            match self.orders.recv().await {
                Some(Order::Decide(decision)) => self.decided.lock().push(decision),
                _ => return Outcome::Interrupted,
            }
        }
        let number = self.ids.fetch_add(1, Ordering::SeqCst);
        let call_id: Arc<str> = format!("call-{number}").into();
        self.item(Body::Call(ToolCall {
            call_id: call_id.clone(),
            kind: ToolKind::Shell,
            title: "Bash".into(),
            name: "Bash".into(),
            input: Json::from_value(&serde_json::json!({ "command": "cargo test" })),
            agent: None,
        }))
        .await;
        self.item(Body::Result(ToolResult {
            call_id,
            text: "14 tests passed in Suite_Alpha".into(),
            failed: false,
            images: vec![],
            execution: None,
            detail: None,
        }))
        .await;
        let text = format!("Done: {text}");
        self.item(Body::Assistant { text, phase: None, plan: false }).await;
        Outcome::Done
    }

    async fn item(&self, body: Body) -> Arc<str> {
        let id: Arc<str> = format!("item-{}", self.ids.fetch_add(1, Ordering::SeqCst)).into();
        let item = Arc::new(Item { id: id.clone(), at: Millis::now(), body });
        self.files.lock().entry(self.native_id.clone()).or_default().push(item.clone());
        self.events.send(Event::Item(item)).await;
        id
    }
}
