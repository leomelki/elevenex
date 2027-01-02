//! An agent that answers by itself. What it does follows from the prompt:
//! `wait` anywhere in it pauses the answer until the test lets it go on, and
//! `edit` changes a file. It does neither for what the engine itself tells it. With
//! the ticket of a goal it is at work until the test reports for it, unless the prompt
//! says `give up`. Its history outlives the engine.

use base::{Error, Millis, Result};
use harness::{
    AgentPage, Body, Capabilities, Catalog, Command, Conversation, Decision, Event, Events, Fork,
    Harness, Info, Item, ItemId, Json, Later, Launch, Model, OneShot, Outcome, Prompt, Saved,
    Selection, SendError, Timeline, ToolCall, ToolKind, ToolResult, UserMessage,
};
use parking_lot::Mutex;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};
use tokio::sync::{Semaphore, watch};

pub struct Echo {
    info: Info,
    inner: Arc<Inner>,
}

#[derive(Default)]
struct Inner {
    files: Mutex<HashMap<String, Vec<Arc<Item>>>>,
    launches: Mutex<Vec<Launch>>,
    prompts: Mutex<Vec<String>>,
    ids: AtomicU64,
    go_on: Go,
    /// Whether the next ones to leave wait for `leave`.
    lingers: AtomicBool,
    leaving: AtomicU64,
    leave: Go,
    /// The token and the ticket of every final report.
    reports: watch::Sender<Vec<(String, String)>>,
    /// Why no agent starts, if none does.
    refusal: Mutex<Option<String>>,
}
struct Go(Semaphore);
impl Default for Go {
    fn default() -> Self {
        Self(Semaphore::new(0))
    }
}

impl Echo {
    pub fn new() -> Arc<Self> {
        let can = Capabilities {
            steer: false,
            plan: true,
            effort: true,
            fast: true,
            images: true,
            fork: true,
            agents: true,
        };
        let permission_modes = vec!["default", "auto", "bypassPermissions"];
        let info = Info { id: "claude", label: "Echo", can, permission_modes };
        Arc::new(Self { info, inner: Arc::default() })
    }
    /// Let one paused answer go on.
    pub fn go_on(&self) {
        self.inner.go_on.0.add_permits(1);
    }
    /// Agents that are told to leave take until the test lets them.
    pub fn linger(&self) {
        self.inner.lingers.store(true, Ordering::SeqCst);
    }
    /// How many are on their way out because of that.
    pub fn leaving(&self) -> u64 {
        self.inner.leaving.load(Ordering::SeqCst)
    }
    pub fn let_leave(&self) {
        self.inner.lingers.store(false, Ordering::SeqCst);
        self.inner.leave.0.add_permits(1);
    }
    pub fn reported(&self, token: &str, ticket: &str) {
        self.inner.reports.send_modify(|all| all.push((token.to_owned(), ticket.to_owned())));
    }
    /// From now on no agent starts, and this is why. `None` ends that.
    pub fn refuse(&self, why: Option<&str>) {
        *self.inner.refusal.lock() = why.map(str::to_owned);
    }
    pub fn prompts(&self) -> Vec<String> {
        self.inner.prompts.lock().clone()
    }
    pub fn launches(&self) -> Vec<Launch> {
        self.inner.launches.lock().clone()
    }
}

struct Talk {
    inner: Arc<Inner>,
    native_id: String,
    cwd: PathBuf,
    token: String,
    events: Arc<Events>,
    turn: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Talk {
    fn item(&self, body: Body) -> Arc<Item> {
        let n = self.inner.ids.fetch_add(1, Ordering::SeqCst);
        Arc::new(Item { id: format!("{}/{n}", self.native_id).into(), at: Millis::now(), body })
    }
}

fn keep(inner: &Inner, native_id: &str, item: Arc<Item>) {
    inner.files.lock().entry(native_id.to_owned()).or_default().push(item);
}

impl Harness for Echo {
    fn info(&self) -> &Info {
        &self.info
    }
    fn catalog(&self, _refresh: bool) -> Later<'_, Result<Arc<Catalog>>> {
        let model = |id: &str| Model {
            id: id.into(),
            label: id.to_uppercase(),
            efforts: Some(vec!["low".into(), "high".into()]),
            fast: Some(true),
            resolved: None,
        };
        let catalog = Catalog {
            models: vec![model("big"), model("small")],
            default_model: Some("big".into()),
            ..Catalog::default()
        };
        Box::pin(async { Ok(Arc::new(catalog)) })
    }
    fn commands(&self, _cwd: PathBuf) -> Later<'_, Result<Vec<Command>>> {
        let command = Command {
            name: "tidy".into(),
            description: "Tidy up".into(),
            argument_hint: None,
            kind: "command",
        };
        Box::pin(async { Ok(vec![command]) })
    }
    fn start(&self, launch: Launch, events: Events) -> Later<'_, Result<Arc<dyn Conversation>>> {
        Box::pin(async move {
            if let Some(why) = self.inner.refusal.lock().clone() {
                return Err(Error::unavailable(why));
            }
            self.inner.launches.lock().push(launch.clone());
            let native_id = match &launch.saved {
                Some(saved) => saved.native_id.clone(),
                None => format!("echo-{}", self.inner.ids.fetch_add(1, Ordering::SeqCst)),
            };
            events.send(Event::Bound { native_id: native_id.clone(), state: None }).await;
            let talk = Talk {
                inner: self.inner.clone(),
                native_id,
                cwd: launch.cwd,
                token: launch.mcp.map(|mcp| mcp.token).unwrap_or_default(),
                events: Arc::new(events),
                turn: Mutex::default(),
            };
            Ok(Arc::new(talk) as Arc<dyn Conversation>)
        })
    }
    fn history(
        &self,
        saved: Saved,
        _previous: Option<Arc<Timeline>>,
    ) -> Later<'_, Result<Arc<Timeline>>> {
        let items = self.inner.files.lock().get(&saved.native_id).cloned().unwrap_or_default();
        let revision = items.len() as u64;
        Box::pin(async move {
            Ok(Arc::new(Timeline { items, epoch: 1, revision, bookmark: Box::new(()) }))
        })
    }
    fn image(&self, _: Saved, _: ItemId, _: usize) -> Later<'_, Result<Vec<u8>>> {
        Box::pin(async { Err(Error::not_found("none")) })
    }
    fn agent(&self, _: Saved, _: Arc<str>, _: Option<String>) -> Later<'_, Result<AgentPage>> {
        Box::pin(async { Err(Error::not_found("none")) })
    }
    fn fork(&self, fork: Fork) -> Later<'_, Result<Saved>> {
        Box::pin(async move {
            let mut files = self.inner.files.lock();
            let mut items = files.get(&fork.from.native_id).cloned().unwrap_or_default();
            if let harness::Cut::Before(cut) = &fork.cut {
                let at = items.iter().position(|item| item.id == *cut);
                items.truncate(at.ok_or_else(|| Error::not_found("That message is gone."))?);
            }
            let native_id = format!("fork-{}", self.inner.ids.fetch_add(1, Ordering::SeqCst));
            files.insert(native_id.clone(), items);
            Ok(Saved { native_id, state: None, cwd: fork.cwd })
        })
    }
    fn complete(&self, _: OneShot) -> Later<'_, Result<String>> {
        Box::pin(async { Ok("Describe the change".into()) })
    }
    fn shutdown(&self) -> Later<'_, ()> {
        Box::pin(async {})
    }
}

impl Conversation for Talk {
    fn send(&self, prompt: Prompt) -> Later<'_, Result<(), SendError>> {
        let (inner, events, native) =
            (self.inner.clone(), self.events.clone(), self.native_id.clone());
        let text = prompt.text.clone();
        let told = session::Envelope::decode(&text);
        let reminder =
            told.from.as_ref().is_some_and(|from| from.title.as_deref() == Some("Elevenex"));
        let body = if reminder { String::new() } else { told.text };
        let ticket = told.note.as_deref().and_then(|note| {
            Some(note.split_once("\"ticket\":\"")?.1.split_once('"')?.0.to_owned())
        });
        let ticket = ticket.filter(|_| !body.contains("give up"));
        inner.prompts.lock().push(text.to_string());
        let asked = self.item(Body::User(UserMessage {
            text: text.clone(),
            editable: true,
            ..UserMessage::default()
        }));
        let answer = |text: String| Body::Assistant { text, phase: None, plan: false };
        let first = self.item(answer("Echo: ".into()));
        let last = Arc::new(Item { body: answer(format!("Echo: {text}")), ..(*first).clone() });
        let call_id: Arc<str> = format!("call-{}", first.id).into();
        let input = serde_json::json!({ "file_path": "edited.txt", "content": "edited\n" });
        let edit = [
            self.item(Body::Call(ToolCall {
                call_id: call_id.clone(),
                kind: ToolKind::Edit,
                title: "Write".into(),
                name: "Write".into(),
                input: Json::from_value(&input),
                agent: None,
            })),
            self.item(Body::Result(ToolResult {
                call_id,
                text: "Done.".into(),
                failed: false,
                images: vec![],
                execution: None,
                detail: None,
            })),
        ];
        let (cwd, token) = (self.cwd.clone(), self.token.clone());
        *self.turn.lock() = Some(tokio::spawn(async move {
            events.send(Event::TurnStarted { prompt: Some(prompt.id.clone()) }).await;
            events.send(Event::Item(asked.clone())).await;
            keep(&inner, &native, asked.clone());
            events.send(Event::PromptSeen { prompt: prompt.id, item: asked.id.clone() }).await;
            events.send(Event::Item(first.clone())).await;
            if body.contains("wait") {
                inner.go_on.0.acquire().await.expect("never closed").forget();
            } else if let Some(ticket) = ticket {
                // Or for a later one, which waits for the end of this turn.
                let mut reports = inner.reports.subscribe();
                let of = |all: &[(String, String)]| all.iter().filter(|one| one.0 == token).count();
                let before = of(&reports.borrow());
                let over = |all: &Vec<(String, String)>| {
                    all.iter().any(|one| one.1 == ticket) || of(all) > before
                };
                let _ = reports.wait_for(over).await;
            }
            events.send(Event::Append { id: first.id.clone(), text: text.clone() }).await;
            if body.contains("edit") {
                std::fs::write(cwd.join("edited.txt"), "edited\n").unwrap();
                for item in edit {
                    keep(&inner, &native, item.clone());
                    events.send(Event::Item(item)).await;
                }
            }
            keep(&inner, &native, last.clone());
            events.send(Event::Item(last)).await;
            events.send(Event::TurnEnded { outcome: Outcome::Done }).await;
        }));
        Box::pin(async { Ok(()) })
    }
    fn steer(&self, _: Prompt) -> Later<'_, Result<(), SendError>> {
        Box::pin(async { Err(SendError::Refused(Error::conflict("no").code("no-turn"))) })
    }
    fn interrupt(&self) -> Later<'_, Result<()>> {
        if let Some(turn) = self.turn.lock().take() {
            turn.abort();
        }
        Box::pin(async {
            self.events.send(Event::TurnEnded { outcome: Outcome::Interrupted }).await;
            Ok(())
        })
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
    fn decide(&self, _: Arc<str>, _: Decision) -> Later<'_, Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn stop_work(&self, _: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn background(&self, _: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn close(&self) -> Later<'_, ()> {
        if let Some(turn) = self.turn.lock().take() {
            turn.abort();
        }
        Box::pin(async {
            if self.inner.lingers.load(Ordering::SeqCst) {
                self.inner.leaving.fetch_add(1, Ordering::SeqCst);
                self.inner.leave.0.acquire().await.expect("never closed").forget();
            }
            self.events.send(Event::Closed(Ok(()))).await;
        })
    }
}
