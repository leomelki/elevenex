//! An agent that does what the test says, when the test says so.

use base::{Error, Millis, Result};
use harness::{
    AgentPage, Body, Capabilities, Catalog, Command, Conversation, Decision, Event, Events, Fork,
    Harness, Info, Item, ItemId, Later, Launch, Model, OneShot, Outcome, Prompt, Saved, Selection,
    SendError, Timeline, UserMessage,
};
use parking_lot::Mutex;
use std::{
    collections::{HashMap, VecDeque},
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};
use tokio::sync::{mpsc, oneshot};

/// A call the engine made, waiting for the test to answer it.
#[derive(Debug)]
pub enum Call {
    Send(Prompt, oneshot::Sender<Result<(), SendError>>),
    Steer(Prompt, oneshot::Sender<Result<(), SendError>>),
    Interrupt(oneshot::Sender<Result<()>>),
    Decide(Arc<str>, Decision, oneshot::Sender<Result<()>>),
    Select(Selection, oneshot::Sender<Result<()>>),
    Mode(String, oneshot::Sender<Result<()>>),
    Plan(bool, oneshot::Sender<Result<()>>),
    StopWork(Arc<str>, oneshot::Sender<Result<()>>),
}

pub struct Fake {
    info: Info,
    pub starts: Mutex<Vec<Launch>>,
    pub managed: Mutex<Vec<harness::ManagedAccess>>,
    pub hold_managed: Mutex<Option<oneshot::Receiver<()>>>,
    /// How the next starts end instead of succeeding. `None` never returns.
    pub refuse: Mutex<VecDeque<Option<Error>>>,
    talks: mpsc::UnboundedSender<Talk>,
    started: tokio::sync::Mutex<mpsc::UnboundedReceiver<Talk>>,
    /// Saved history by native id.
    pub files: Mutex<HashMap<String, Vec<Arc<Item>>>>,
    pub reads: AtomicU64,
    epoch: AtomicU64,
    ids: AtomicU64,
    pub catalog: Mutex<Catalog>,
    pub title: Mutex<Option<String>>,
    pub asked_for_title: Mutex<Vec<String>>,
    /// Keep running when told to close.
    pub stubborn: AtomicBool,
}

/// The test's end of one running agent.
pub struct Talk {
    pub native_id: String,
    pub launch: Launch,
    pub calls: mpsc::UnboundedReceiver<Call>,
    /// Also held by the engine's end. Gone when the process is.
    events: std::sync::Weak<Events>,
    pub closed: oneshot::Receiver<()>,
}

/// The engine's end. Dropping it ends the process.
struct Line {
    calls: mpsc::UnboundedSender<Call>,
    events: Arc<Events>,
    closed: Mutex<Option<oneshot::Sender<()>>>,
}

impl Fake {
    pub fn new(id: &'static str) -> Arc<Self> {
        let can = Capabilities {
            steer: true,
            plan: true,
            effort: true,
            fast: true,
            images: true,
            fork: true,
            agents: true,
        };
        Self::with(id, can)
    }

    pub fn with(id: &'static str, can: Capabilities) -> Arc<Self> {
        let (talks, started) = mpsc::unbounded_channel();
        let model = |id: &str, efforts: &[&str], fast| Model {
            id: id.into(),
            label: id.to_uppercase(),
            efforts: Some(efforts.iter().map(|effort| (*effort).to_owned()).collect()),
            fast: Some(fast),
            resolved: None,
        };
        Arc::new(Self {
            info: Info {
                id,
                label: "Fake",
                can,
                permission_modes: vec!["ask", "auto", harness::UNRESTRICTED],
            },
            starts: Mutex::default(),
            managed: Mutex::default(),
            hold_managed: Mutex::default(),
            refuse: Mutex::default(),
            talks,
            started: tokio::sync::Mutex::new(started),
            files: Mutex::default(),
            reads: AtomicU64::new(0),
            epoch: AtomicU64::new(1),
            ids: AtomicU64::new(1),
            catalog: Mutex::new(Catalog {
                models: vec![model("big", &["low", "high"], true), model("small", &[], false)],
                default_model: Some("big".into()),
                ..Catalog::default()
            }),
            title: Mutex::default(),
            asked_for_title: Mutex::default(),
            stubborn: AtomicBool::new(false),
        })
    }

    /// The next agent to come up.
    pub async fn next(&self) -> Talk {
        self.started.lock().await.recv().await.expect("the fake outlives its agents")
    }

    pub fn save(&self, native_id: &str, items: &[Arc<Item>]) {
        self.files.lock().entry(native_id.to_owned()).or_default().extend_from_slice(items);
    }
}

impl Harness for Fake {
    fn info(&self) -> &Info {
        &self.info
    }
    fn catalog(&self, _refresh: bool) -> Later<'_, Result<Arc<Catalog>>> {
        Box::pin(async { Ok(Arc::new(self.catalog.lock().clone())) })
    }
    fn commands(&self, _cwd: PathBuf) -> Later<'_, Result<Vec<Command>>> {
        Box::pin(async { Ok(vec![]) })
    }
    fn start(&self, launch: Launch, events: Events) -> Later<'_, Result<Arc<dyn Conversation>>> {
        Box::pin(async move {
            self.starts.lock().push(launch.clone());
            let refusal = self.refuse.lock().pop_front();
            match refusal {
                Some(Some(error)) => return Err(error),
                Some(None) => std::future::pending::<()>().await,
                None => {}
            }
            let native_id = launch.saved.as_ref().map_or_else(
                || format!("{}-{}", self.info.id, self.ids.fetch_add(1, Ordering::SeqCst)),
                |saved| saved.native_id.clone(),
            );
            events.send(Event::Bound { native_id: native_id.clone(), state: None }).await;
            let (calls, receiver) = mpsc::unbounded_channel();
            let (closed, was_closed) = oneshot::channel();
            let events = Arc::new(events);
            let talk = Talk {
                native_id,
                launch,
                calls: receiver,
                events: Arc::downgrade(&events),
                closed: was_closed,
            };
            let line = Line { calls, events, closed: Mutex::new(Some(closed)) };
            let stubborn = self.stubborn.load(Ordering::SeqCst);
            let line: Arc<dyn Conversation> =
                if stubborn { Arc::new(Stubborn(line)) } else { Arc::new(line) };
            self.talks.send(talk).ok();
            Ok(line)
        })
    }
    fn start_managed(
        &self,
        launch: Launch,
        events: Events,
        access: harness::ManagedAccess,
    ) -> Later<'_, Result<Arc<dyn Conversation>>> {
        self.managed.lock().push(access);
        let wait = self.hold_managed.lock().take();
        Box::pin(async move {
            let talk = self.start(launch, events).await?;
            if let Some(wait) = wait {
                let _ = wait.await;
            }
            Ok(talk)
        })
    }
    fn history(
        &self,
        saved: Saved,
        _previous: Option<Arc<Timeline>>,
    ) -> Later<'_, Result<Arc<Timeline>>> {
        Box::pin(async move {
            self.reads.fetch_add(1, Ordering::SeqCst);
            let items = self.files.lock().get(&saved.native_id).cloned().unwrap_or_default();
            let revision = items.len() as u64;
            let epoch = self.epoch.load(Ordering::SeqCst);
            Ok(Arc::new(Timeline { items, epoch, revision, bookmark: Box::new(()) }))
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
            let mut files = self.files.lock();
            let mut items = files.get(&fork.from.native_id).cloned().unwrap_or_default();
            if let harness::Cut::Before(cut) = &fork.cut {
                let at = items.iter().position(|item| item.id == *cut);
                items.truncate(at.ok_or_else(|| Error::not_found("That message is gone."))?);
            }
            let native_id = format!("fork-{}", self.ids.fetch_add(1, Ordering::SeqCst));
            files.insert(native_id.clone(), items);
            Ok(Saved { native_id, state: None, cwd: fork.cwd })
        })
    }
    fn complete(&self, request: OneShot) -> Later<'_, Result<String>> {
        Box::pin(async move {
            self.asked_for_title.lock().push(request.prompt);
            let title = self.title.lock().clone();
            match title {
                Some(title) => Ok(title),
                None => std::future::pending().await,
            }
        })
    }
    fn shutdown(&self) -> Later<'_, ()> {
        Box::pin(async {})
    }
}

impl Line {
    async fn call<T>(&self, call: impl FnOnce(oneshot::Sender<T>) -> Call, dead: T) -> T {
        let (reply, answer) = oneshot::channel();
        if self.calls.send(call(reply)).is_err() {
            return dead;
        }
        answer.await.unwrap_or(dead)
    }
    async fn ask(&self, call: impl FnOnce(oneshot::Sender<Result<()>>) -> Call) -> Result<()> {
        self.call(call, Err(Error::unavailable("The process is gone."))).await
    }
}

impl Conversation for Line {
    fn send(&self, prompt: Prompt) -> Later<'_, Result<(), SendError>> {
        let dead = Err(SendError::Unknown(Error::unavailable("The process is gone.")));
        Box::pin(self.call(|reply| Call::Send(prompt, reply), dead))
    }
    fn steer(&self, prompt: Prompt) -> Later<'_, Result<(), SendError>> {
        let dead = Err(SendError::Unknown(Error::unavailable("The process is gone.")));
        Box::pin(self.call(|reply| Call::Steer(prompt, reply), dead))
    }
    fn interrupt(&self) -> Later<'_, Result<()>> {
        Box::pin(self.ask(Call::Interrupt))
    }
    fn select(&self, selection: Selection) -> Later<'_, Result<()>> {
        Box::pin(self.ask(|reply| Call::Select(selection, reply)))
    }
    fn set_permission_mode(&self, mode: String) -> Later<'_, Result<()>> {
        Box::pin(self.ask(|reply| Call::Mode(mode, reply)))
    }
    fn set_plan(&self, enabled: bool) -> Later<'_, Result<()>> {
        Box::pin(self.ask(move |reply| Call::Plan(enabled, reply)))
    }
    fn decide(&self, id: Arc<str>, decision: Decision) -> Later<'_, Result<()>> {
        Box::pin(self.ask(|reply| Call::Decide(id, decision, reply)))
    }
    fn stop_work(&self, id: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(self.ask(|reply| Call::StopWork(id, reply)))
    }
    fn background(&self, _: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn close(&self) -> Later<'_, ()> {
        Box::pin(async {
            if let Some(closed) = self.closed.lock().take() {
                closed.send(()).ok();
            }
            self.events.send(Event::Closed(Ok(()))).await;
        })
    }
}

/// Ignores `close`, like an agent that hangs on exit.
struct Stubborn(Line);
impl Conversation for Stubborn {
    fn send(&self, prompt: Prompt) -> Later<'_, Result<(), SendError>> {
        self.0.send(prompt)
    }
    fn steer(&self, prompt: Prompt) -> Later<'_, Result<(), SendError>> {
        self.0.steer(prompt)
    }
    fn interrupt(&self) -> Later<'_, Result<()>> {
        self.0.interrupt()
    }
    fn select(&self, selection: Selection) -> Later<'_, Result<()>> {
        self.0.select(selection)
    }
    fn set_permission_mode(&self, mode: String) -> Later<'_, Result<()>> {
        self.0.set_permission_mode(mode)
    }
    fn set_plan(&self, enabled: bool) -> Later<'_, Result<()>> {
        self.0.set_plan(enabled)
    }
    fn decide(&self, id: Arc<str>, decision: Decision) -> Later<'_, Result<()>> {
        self.0.decide(id, decision)
    }
    fn stop_work(&self, id: Arc<str>) -> Later<'_, Result<()>> {
        self.0.stop_work(id)
    }
    fn background(&self, id: Arc<str>) -> Later<'_, Result<()>> {
        self.0.background(id)
    }
    fn close(&self) -> Later<'_, ()> {
        Box::pin(std::future::pending())
    }
}

impl Talk {
    /// Report something. False if the engine has ended this agent.
    pub async fn emit(&self, event: Event) -> bool {
        match self.events.upgrade() {
            Some(events) => events.send(event).await,
            None => false,
        }
    }
    pub fn is_alive(&self) -> bool {
        self.events.strong_count() > 0
    }

    pub async fn next(&mut self) -> Call {
        self.calls.recv().await.expect("the engine ended this agent")
    }
    /// Answer the next call, which has to be a new turn.
    pub async fn takes(&mut self) -> Prompt {
        match self.next().await {
            Call::Send(prompt, reply) => {
                reply.send(Ok(())).ok();
                prompt
            }
            other => panic!("expected a prompt, got {other:?}"),
        }
    }
    pub async fn takes_steer(&mut self) -> Prompt {
        match self.next().await {
            Call::Steer(prompt, reply) => {
                reply.send(Ok(())).ok();
                prompt
            }
            other => panic!("expected a steered prompt, got {other:?}"),
        }
    }

    pub async fn starts(&mut self, prompt: &Prompt) -> ItemId {
        self.emit(Event::TurnStarted { prompt: Some(prompt.id.clone()) }).await;
        self.shows(prompt).await
    }
    /// The prompt appears in the conversation.
    pub async fn shows(&mut self, prompt: &Prompt) -> ItemId {
        let message = UserMessage { text: prompt.text.clone(), ..UserMessage::default() };
        let id = self.item(Body::User(message)).await;
        self.emit(Event::PromptSeen { prompt: prompt.id.clone(), item: id.clone() }).await;
        id
    }
    pub async fn item(&mut self, body: Body) -> ItemId {
        // A resumed native thread continues its transcript across launches.
        let id: ItemId = base::uuid().into();
        self.emit(Event::Item(Arc::new(Item { id: id.clone(), at: Millis::now(), body }))).await;
        id
    }
    pub async fn says(&mut self, text: &str) -> ItemId {
        self.item(Body::Assistant { text: text.into(), phase: None, plan: false }).await
    }
    pub async fn ends(&self) {
        self.emit(Event::TurnEnded { outcome: Outcome::Done }).await;
    }
    pub async fn fails(&self, message: &str) {
        self.emit(Event::TurnEnded { outcome: Outcome::Failed { message: message.into() } }).await;
    }

    /// A whole turn: take the next prompt and answer it.
    pub async fn turn(&mut self, answer: &str) -> Prompt {
        let prompt = self.takes().await;
        self.starts(&prompt).await;
        self.says(answer).await;
        self.ends().await;
        prompt
    }
    /// The process dies.
    pub async fn dies(&self, message: &str) {
        self.emit(Event::Closed(Err(Error::unavailable(message.to_owned())))).await;
    }
}
