//! One open conversation: what callers may do with it.
//!
//! The methods talk to Codex directly. What happens as a result comes back
//! through the inbox and is reported by [`crate::stream`].

use crate::{
    asks::Shape,
    catalog::Catalogs,
    crew::{Crew, Target},
    inbox::{Inbox, Message},
    link::{CallError, Hook, Link},
    memory::Extra,
    policy::{Access, Mode, Wanted},
    server::Lease,
    wire::{Page, Terminal, Thread, ThreadReply, TurnReply, TurnSettingsUpdate},
};
use base::{Error, Life, Millis, Result};
use harness::{Conversation, Decision, Item, Later, Outcome, Prompt, Selection, SendError};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde_json::{Value, json, value::RawValue};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

/// `turn/start` answers in milliseconds. Interrupting waits for tools to end.
const CALL_LIMIT: Duration = Duration::from_secs(60);
const STOP_LIMIT: Duration = Duration::from_secs(30);
const CLOSE_LIMIT: Duration = Duration::from_secs(10);

/// What a conversation tells itself, in order with what Codex tells it.
#[derive(Debug)]
pub enum Inner {
    /// `turn/start` is about to be sent for this prompt.
    Sending(Arc<str>),
    /// `turn/steer` is.
    Steering(Arc<str>),
    /// We answered this. The extra is the question with its answer.
    Answered(Option<Extra>),
    /// `None` when Codex could not say.
    Terminals {
        thread: String,
        list: Option<Vec<Terminal>>,
    },
    Described(Box<Thread>),
    /// Only after Codex confirms that no command outlived this managed turn.
    ManagedEnd(Outcome),
    Finish,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TurnState {
    Idle,
    /// Permissions sent with turn/start, before its id is known.
    Starting(Access),
    Running {
        id: String,
        access: Access,
    },
}

/// Something Codex waits for.
#[derive(Debug)]
pub struct Pending {
    /// `None` for a question asked in passing.
    pub request: Option<Box<RawValue>>,
    pub thread: String,
    pub shape: Shape,
    pub extra: Option<Extra>,
}

/// State shared by the methods, the event stream and history.
pub struct Live {
    pub thread: String,
    pub lease: Lease,
    pub inbox: Inbox,
    pub life: Life,
    pub catalogs: Arc<Catalogs>,
    pub wanted: Mutex<Wanted>,
    /// Settings change one at a time, so that a refused change can be undone.
    changing: tokio::sync::Mutex<()>,
    pub turn: watch::Sender<TurnState>,
    pub asks: Mutex<FxHashMap<Arc<str>, Pending>>,
    pub crew: Mutex<Crew>,
    /// Tool calls that have not finished, by Codex's id. Saved history only
    /// has those that did.
    pub running: Mutex<FxHashMap<String, Item>>,
    /// Turns whose saved form changed after they ended, because a command
    /// they left running did. Grows with those only.
    pub late: Mutex<Vec<String>>,
    /// Counts what saved history cannot show by itself.
    pub version: AtomicU64,
    closing: AtomicBool,
    pub ended: CancellationToken,
}

impl Live {
    pub fn new(
        thread: String,
        lease: Lease,
        inbox: Inbox,
        life: Life,
        catalogs: Arc<Catalogs>,
        wanted: Wanted,
    ) -> Self {
        Self {
            thread,
            lease,
            inbox,
            life,
            catalogs,
            wanted: Mutex::new(wanted),
            changing: tokio::sync::Mutex::default(),
            turn: watch::Sender::new(TurnState::Idle),
            asks: Mutex::default(),
            crew: Mutex::default(),
            running: Mutex::default(),
            late: Mutex::default(),
            version: AtomicU64::new(0),
            closing: AtomicBool::new(false),
            ended: CancellationToken::new(),
        }
    }
    pub fn link(&self) -> &Arc<Link> {
        &self.lease
    }
    pub fn closing(&self) -> bool {
        self.closing.load(Ordering::Acquire)
    }
    pub fn touch(&self) {
        self.version.fetch_add(1, Ordering::AcqRel);
    }
    fn tell(&self, inner: Inner) {
        self.inbox.push(Message::Inner(inner));
    }

    async fn input(&self, prompt: &Prompt) -> Value {
        if self.wanted.lock().managed.is_some() {
            // Text in a forwarded message must not invoke a local skill.
            return json!([{ "type": "text", "text": prompt.text, "text_elements": [] }]);
        }
        let cwd = self.wanted.lock().cwd.clone();
        let mut input = Vec::new();
        match self.catalogs.skill_in(self.link(), &cwd, &prompt.text).await {
            // Codex knows skills by `$name`, whatever was typed.
            Some(skill) => {
                let text = format!("${}", &prompt.text[1..]);
                input.push(json!({ "type": "text", "text": text, "text_elements": [] }));
                input.push(json!({ "type": "skill", "name": skill.name, "path": skill.path }));
            }
            None if !prompt.text.is_empty() => {
                input.push(json!({ "type": "text", "text": prompt.text, "text_elements": [] }));
            }
            None => {}
        }
        for image in &prompt.images {
            // Inside the message it stays readable for as long as the message.
            let url = format!("data:{};base64,{}", image.mime, image.data);
            input.push(json!({ "type": "image", "url": url }));
        }
        Value::Array(input)
    }

    async fn send(&self, prompt: Prompt) -> Result<(), SendError> {
        let input = self.input(&prompt).await;
        // A concurrent settings change must see either the idle thread or
        // the turn that actually received these permissions.
        let _one = self.changing.lock().await;
        let (mut params, access) = {
            let wanted = self.wanted.lock();
            (wanted.turn(&self.thread), wanted.access())
        };
        params["clientUserMessageId"] = (*prompt.id).into();
        params["input"] = input;
        self.turn.send_if_modified(|turn| {
            let idle = *turn == TurnState::Idle;
            if idle {
                *turn = TurnState::Starting(access);
            }
            idle
        });
        self.tell(Inner::Sending(prompt.id));
        let (lease, hook) = (self.lease.clone(), Hook::Turn(self.inbox.clone()));
        // On its own task: a caller that gives up must not leave the stream
        // waiting for an answer that then goes nowhere.
        let call = self.life.spawn(async move {
            lease.call_with::<TurnReply>("turn/start", params, hook, CALL_LIMIT).await
        });
        match call.await {
            Ok(Some(reply)) => reply.map(drop).map_err(send_error),
            _ => Err(SendError::Unknown(Error::unavailable("The engine is shutting down."))),
        }
    }

    /// The running turn, once a turn that is starting has got its id.
    async fn running_turn(&self) -> Result<Option<(String, Access)>> {
        let mut turn = self.turn.subscribe();
        let known = turn.wait_for(|turn| !matches!(turn, TurnState::Starting(_)));
        let turn = tokio::time::timeout(STOP_LIMIT, known).await;
        match turn {
            Ok(Ok(turn)) => match &*turn {
                TurnState::Running { id, access } => Ok(Some((id.clone(), *access))),
                _ => Ok(None),
            },
            _ => Err(Error::timeout("Codex did not start the turn in time.").code("codex-timeout")),
        }
    }

    async fn steer(&self, prompt: Prompt) -> Result<(), SendError> {
        if self.wanted.lock().managed.is_some() {
            return Err(SendError::Refused(managed_only()));
        }
        let gone = || SendError::Refused(Error::conflict("That turn is over.").code("no-turn"));
        let (turn, _) = self.running_turn().await.map_err(SendError::Refused)?.ok_or_else(gone)?;
        let params = json!({
            "threadId": self.thread,
            "expectedTurnId": turn,
            "clientUserMessageId": &*prompt.id,
            "input": self.input(&prompt).await,
        });
        self.tell(Inner::Steering(prompt.id));
        match self.link().call::<Value>("turn/steer", params).await {
            Ok(_) => Ok(()),
            // Codex tells these apart only by their wording.
            Err(CallError::Refused(message))
                if message.starts_with("no active turn")
                    || message.starts_with("expected active turn id") =>
            {
                Err(gone())
            }
            Err(CallError::Refused(message)) if message.starts_with("cannot steer") => {
                let busy = "Codex cannot take a message while it reviews or compacts.";
                Err(SendError::Refused(Error::conflict(busy).code("not-steerable")))
            }
            Err(error) => Err(send_error(error)),
        }
    }

    async fn interrupt(&self) -> Result<()> {
        let Some((turn, _)) = self.running_turn().await? else { return Ok(()) };
        // Codex leaves a command running when its turn is stopped. The one the
        // turn waits for is what the person wants to stop. Others were left
        // running on purpose.
        let waited_for: Vec<_> = {
            let managed = self.wanted.lock().managed.is_some();
            let crew = self.crew.lock();
            let commands =
                crew.commands(&self.thread).filter(|command| managed || !command.detached);
            commands.filter_map(|command| command.process.clone()).collect()
        };
        for process in waited_for {
            let params = json!({ "threadId": self.thread, "processId": process });
            let ended = self.link().call_with::<Value>(
                "thread/backgroundTerminals/terminate",
                params,
                Hook::None,
                Duration::from_secs(3),
            );
            if let Err(error) = ended.await {
                tracing::warn!(?error, "a command may outlive its turn");
            }
        }
        self.stop_turn(&self.thread, &turn).await
    }

    /// Returns once the turn is over, however that came about.
    async fn stop_turn(&self, thread: &str, turn: &str) -> Result<()> {
        let params = json!({ "threadId": thread, "turnId": turn });
        let stop = self.link().call_with::<Value>("turn/interrupt", params, Hook::None, STOP_LIMIT);
        match stop.await {
            Ok(_) => Ok(()),
            Err(CallError::Refused(message))
                if message.starts_with("no active turn")
                    || message.starts_with("expected active turn id") =>
            {
                Ok(())
            }
            Err(error) => {
                let unconfirmed = "Codex has not confirmed that it stopped. Try again.";
                Err(Error::unavailable(unconfirmed)
                    .code("stop-unconfirmed")
                    .source_error(Error::from(error)))
            }
        }
    }

    async fn change(&self, edit: impl FnOnce(&mut Wanted) + Send) -> Result<()> {
        let _one = self.changing.lock().await;
        let before = self.wanted.lock().clone();
        if before.managed.is_some() {
            return Err(managed_only());
        }
        let mut next = before.clone();
        edit(&mut next);
        let active =
            if before.reviewer() != next.reviewer() { self.running_turn().await? } else { None };

        // The thread setting covers future turns, including ones Codex starts.
        // It has no effect on a turn that is already using its own sandbox.
        self.update_thread(&next).await?;
        if let Some((turn, Access::Reviewable)) = active
            && let Err(error) = self.update_reviewer(&turn, &next).await
        {
            if let Err(restore) = self.update_thread(&before).await {
                tracing::warn!(?restore, "could not restore the Codex thread settings");
            }
            return Err(error);
        }
        *self.wanted.lock() = next;
        Ok(())
    }

    async fn update_thread(&self, wanted: &Wanted) -> Result<()> {
        self.link().call::<Value>("thread/settings/update", wanted.turn(&self.thread)).await?;
        Ok(())
    }

    async fn update_reviewer(&self, turn: &str, next: &Wanted) -> Result<()> {
        let params = json!({
            "threadId": self.thread, "turnId": turn, "approvalsReviewer": next.reviewer()
        });
        // The id pins the change to this turn. If it ended, the thread
        // update already covers whatever comes next.
        self.link().call::<TurnSettingsUpdate>("turn/settings/update", params).await?;
        Ok(())
    }

    async fn decide(&self, id: Arc<str>, decision: Decision) -> Result<()> {
        if self.wanted.lock().managed.is_some()
            && !matches!(decision, Decision::Decline | Decision::Deny { reason: None })
        {
            // Even a denial with a reason can start another turn via say().
            return Err(managed_only());
        }
        let over = || Error::conflict("This request was already answered or withdrawn.");
        let pending = self.asks.lock().remove(&id).ok_or_else(over)?;
        let answered = self.answer(&pending, &decision).await;
        match answered {
            Ok(extra) => {
                self.tell(Inner::Answered(extra));
                Ok(())
            }
            Err(error) => {
                self.asks.lock().insert(id, pending);
                Err(error)
            }
        }
    }

    async fn answer(&self, pending: &Pending, decision: &Decision) -> Result<Option<Extra>> {
        let Some(request) = &pending.request else {
            if let Some(text) = pending.shape.message(decision) {
                self.say(text).await?;
            }
            return Ok(None);
        };
        let reply = pending.shape.reply(decision)?;
        // Codex's refusal takes no reason, so that goes first as a message. A
        // subagent only listens to the agent that started it.
        if let Decision::Deny { reason: Some(reason) } = decision
            && pending.thread == self.thread
            && !reason.trim().is_empty()
        {
            self.say(reason.clone()).await?;
        }
        let dismissed = matches!(decision, Decision::Decline | Decision::Deny { .. });
        let extra = pending.extra.clone();
        let extra = extra.map(|it| it.ended(Millis::now(), reply.to_string(), dismissed));
        self.link().answer(request, reply).await?;
        Ok(extra)
    }

    /// A message of our own: into the running turn, or as a new one.
    async fn say(&self, text: String) -> Result<()> {
        let prompt = || Prompt { id: base::uuid().into(), text: text.clone(), images: Vec::new() };
        let sent = match self.steer(prompt()).await {
            Err(SendError::Refused(error)) if error.has_code("no-turn") => {
                self.send(prompt()).await
            }
            sent => sent,
        };
        sent.map_err(|error| match error {
            SendError::Refused(error) | SendError::Unknown(error) => error,
        })
    }

    async fn stop_work(&self, id: &str) -> Result<()> {
        let gone = || Error::not_found("This is not running any more.");
        match Target::parse(id).ok_or_else(gone)? {
            Target::Terminal { thread, process } => {
                if !self.crew.lock().has_terminals(&thread) {
                    return Err(gone());
                }
                let params = json!({ "threadId": thread, "processId": process });
                self.link().call::<Value>("thread/backgroundTerminals/terminate", params).await?;
                self.confirm(&thread, |left| left.iter().all(|one| one.process_id != process)).await
            }
            Target::Agent(agent) => {
                // The agent first, so that it does not start replacements.
                let family: Vec<_> = {
                    let crew = self.crew.lock();
                    let family = crew.family(&agent);
                    family.into_iter().map(|one| (one.id.clone(), one.turn.clone())).collect()
                };
                if family.is_empty() {
                    return Err(gone());
                }
                for (thread, turn) in family {
                    if let Some(turn) = turn {
                        self.stop_turn(&thread, &turn).await?;
                    }
                    self.clean(&thread).await?;
                }
                Ok(())
            }
        }
    }

    /// End a thread's commands and see that they are gone.
    async fn clean(&self, thread: &str) -> Result<()> {
        if terminals(self.link(), thread).await?.is_empty() {
            return Ok(());
        }
        let params = json!({ "threadId": thread });
        self.link().call::<Value>("thread/backgroundTerminals/clean", params).await?;
        self.confirm(thread, <[Terminal]>::is_empty).await
    }

    /// The actor may hand the checkout to a new owner after TurnEnded. A
    /// detached terminal cannot retain the previous owner's write grant.
    pub fn end_managed(self: &Arc<Self>, outcome: Outcome) {
        let live = self.clone();
        self.life.spawn_graceful(async move {
            let stopped = tokio::time::timeout(CLOSE_LIMIT, live.clean(&live.thread)).await;
            let outcome = match stopped {
                Ok(Ok(())) => outcome,
                _ => Outcome::Failed {
                    message: "Codex could not confirm that all background commands stopped. Check the checkout before resuming.".into(),
                },
            };
            live.tell(Inner::ManagedEnd(outcome));
        });
    }

    /// Ending a process is only confirmed by its absence from Codex's list.
    async fn confirm(&self, thread: &str, done: impl Fn(&[Terminal]) -> bool) -> Result<()> {
        for pause in [0, 50, 100, 200, 400, 800, 1600] {
            tokio::time::sleep(Duration::from_millis(pause)).await;
            let list = terminals(self.link(), thread).await?;
            if done(&list) {
                self.tell(Inner::Terminals { thread: thread.to_owned(), list: Some(list) });
                return Ok(());
            }
        }
        let unconfirmed = "Codex has not confirmed that the command stopped. Try again.";
        Err(Error::unavailable(unconfirmed).code("stop-unconfirmed"))
    }

    /// Stop everything and let Codex put the thread away.
    async fn finish(&self) {
        if self.closing.swap(true, Ordering::AcqRel) {
            return self.ended.cancelled().await;
        }
        let stop = async {
            let _ = self.interrupt().await;
            let agents: Vec<_> = {
                let crew = self.crew.lock();
                crew.agents().map(|agent| (agent.id.clone(), agent.turn.clone())).collect()
            };
            for (thread, turn) in &agents {
                if let Some(turn) = turn {
                    let _ = self.stop_turn(thread, turn).await;
                }
            }
            let threads = || agents.iter().map(|(id, _)| id.as_str()).chain([&*self.thread]);
            for thread in threads() {
                let running = {
                    let crew = self.crew.lock();
                    crew.has_terminals(thread) || crew.commands(thread).next().is_some()
                };
                if running && let Err(error) = self.clean(thread).await {
                    tracing::warn!(?error, "commands of a closed conversation may still run");
                }
            }
            for thread in threads() {
                let params = json!({ "threadId": thread });
                let _ = self.link().call::<Value>("thread/unsubscribe", params).await;
            }
        };
        tokio::select! {
            _ = tokio::time::timeout(CLOSE_LIMIT, stop) => {}
            () = self.ended.cancelled() => {}
        }
        self.tell(Inner::Finish);
        let _ = tokio::time::timeout(CLOSE_LIMIT, self.ended.cancelled()).await;
        self.link().unroute(&self.inbox);
    }

    pub fn refresh_terminals(self: &Arc<Self>, thread: String) {
        let live = self.clone();
        self.life.spawn(async move {
            let list = terminals(live.link(), &thread).await;
            let list = list
                .inspect_err(|error| tracing::warn!(?error, "could not list background commands"));
            live.tell(Inner::Terminals { thread, list: list.ok() });
        });
    }
    /// Learn an agent's name, which the news of it leaves out.
    pub fn describe(self: &Arc<Self>, agent: String) {
        let live = self.clone();
        self.life.spawn(async move {
            let params = json!({ "threadId": agent });
            match live.link().call::<ThreadReply>("thread/read", params).await {
                Ok(reply) => live.tell(Inner::Described(Box::new(reply.thread))),
                Err(error) => tracing::debug!(?error, "no details about a subagent"),
            }
        });
    }
}

async fn terminals(link: &Link, thread: &str) -> Result<Vec<Terminal>> {
    let mut list = Vec::new();
    let mut cursor = None;
    // Nobody runs hundreds. The bound is against a cursor that never ends.
    for _ in 0..4 {
        let params = json!({ "threadId": thread, "limit": 100, "cursor": cursor });
        let page: Page<Terminal> = link.call("thread/backgroundTerminals/list", params).await?;
        list.extend(page.data);
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    Ok(list)
}

fn send_error(error: CallError) -> SendError {
    match error {
        CallError::Unsure(error) => SendError::Unknown(error),
        refused => SendError::Refused(refused.into()),
    }
}

fn managed_only() -> Error {
    Error::forbidden("Manage this conversation through Inbox.").code("managed-session")
}

/// The caller's end. Dropping it closes the conversation.
pub struct Handle {
    pub live: Arc<Live>,
    runtime: tokio::runtime::Handle,
}
impl Handle {
    pub fn new(live: Arc<Live>) -> Self {
        Self { live, runtime: tokio::runtime::Handle::current() }
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        if !self.live.closing() && !self.live.ended.is_cancelled() {
            let _runtime = self.runtime.enter();
            let live = self.live.clone();
            self.live.life.spawn_graceful(async move { live.finish().await });
        }
    }
}

impl Conversation for Handle {
    fn turn_keeps_full_access(&self) -> bool {
        matches!(*self.live.turn.borrow(), TurnState::Running { access: Access::Unrestricted, .. })
    }

    fn send(&self, prompt: Prompt) -> Later<'_, Result<(), SendError>> {
        Box::pin(self.live.send(prompt))
    }
    fn steer(&self, prompt: Prompt) -> Later<'_, Result<(), SendError>> {
        Box::pin(self.live.steer(prompt))
    }
    fn interrupt(&self) -> Later<'_, Result<()>> {
        Box::pin(self.live.interrupt())
    }
    fn select(&self, selection: Selection) -> Later<'_, Result<()>> {
        Box::pin(self.live.change(|wanted| wanted.selection = selection))
    }
    fn set_permission_mode(&self, mode: String) -> Later<'_, Result<()>> {
        Box::pin(async move {
            let mode = Mode::parse(&mode)?;
            self.live.change(|wanted| wanted.mode = mode).await
        })
    }
    fn set_plan(&self, enabled: bool) -> Later<'_, Result<()>> {
        Box::pin(self.live.change(move |wanted| wanted.plan = enabled))
    }
    fn decide(&self, id: Arc<str>, decision: Decision) -> Later<'_, Result<()>> {
        Box::pin(self.live.decide(id, decision))
    }
    fn stop_work(&self, id: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async move { self.live.stop_work(&id).await })
    }
    fn background(&self, _: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async {
            let message = "Codex decides by itself what runs in the background.";
            Err(Error::invalid(message).code("unsupported"))
        })
    }
    fn close(&self) -> Later<'_, ()> {
        Box::pin(self.live.finish())
    }
}
