//! The owner of one conversation.
//!
//! An actor is a task with a mailbox. It is the only one that changes the
//! conversation while it lives, so every rule about turns, queueing and
//! delivery is a sequence of steps here, not a race. It never waits for an
//! agent: calls run beside it in `calls` and come back as [`Done`]. It does
//! wait for the database, whose writes take well under a millisecond, because
//! "recorded before it happens" is what the guarantees rest on.
//!
//! It exists while an agent runs, someone watches, or something is unsaved, and
//! costs a few kilobytes without an agent.

mod agent;
mod change;
mod publish;
mod queue;
mod turn;

use crate::{
    By, Completion, Origin, Queued, Receipt, Settings, SettingsChange, Undelivered,
    choice::UsedSettings,
    hub::Hub,
    images::Images,
    prompt::{self, NewPrompt, Open},
    row::Facts,
    tail::Tail,
    view::Published,
};
use agent::Agent;
use base::{Error, Millis, Result, SessionId};
use futures_util::FutureExt;
use harness::{
    Ask, Catalog, Conversation, Decision, Harness, ItemId, ModelQuota, Saved, SendError, Work,
};
use publish::Publisher;
use queue::Waiting;
use std::{
    collections::{HashMap, VecDeque},
    panic::AssertUnwindSafe,
    pin::Pin,
    sync::Arc,
    time::Duration,
};
use store::{Outcome, Transaction};
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::JoinSet,
    time::Instant,
};
use turn::{Running, Sending, Stage, Stop};

pub(crate) type Reply<T> = oneshot::Sender<Result<T>>;

pub(crate) enum Command {
    Send {
        new: Box<NewPrompt>,
        reply: Reply<Receipt>,
    },
    /// Withdraw a queued prompt or dismiss an undelivered one.
    Discard {
        id: Arc<str>,
        reply: Reply<()>,
    },
    Retry {
        id: Arc<str>,
        anyway: bool,
        reply: Reply<()>,
    },
    Promote {
        id: Arc<str>,
        reply: Reply<()>,
    },
    Reorder {
        ids: Vec<Arc<str>>,
        reply: Reply<()>,
    },
    Resume {
        reply: Reply<()>,
    },
    Interrupt {
        by: By,
        clear: bool,
        reply: Reply<()>,
    },
    Decide {
        id: Arc<str>,
        decision: Decision,
        reply: Reply<()>,
    },
    StopWork {
        id: Arc<str>,
        reply: Reply<()>,
    },
    Background {
        id: Arc<str>,
        reply: Reply<()>,
    },
    Configure {
        change: SettingsChange,
        expected: Option<i64>,
        reply: Reply<Settings>,
    },
    Choose {
        harness: String,
        start: UsedSettings,
        reply: Reply<Settings>,
    },
    Edit {
        item: ItemId,
        new: Box<NewPrompt>,
        reply: Reply<Receipt>,
    },
    /// Start the agent ahead of a prompt if that is worth it.
    Prewarm,
    /// Close the agent if it still has nothing to do.
    Cool,
    /// Go on with a new process once that cuts nothing off. Answered when the
    /// one from before is gone.
    Renew {
        reply: Reply<()>,
    },
    /// Look at what waits in the database.
    Wake,
    /// The engine has something to say, which only a conversation at rest gets.
    Remind {
        new: Box<NewPrompt>,
        reply: Reply<bool>,
    },
    /// Delegated work has news for this conversation.
    News,
    Restored {
        reply: Reply<()>,
    },
    Seen {
        at: Millis,
        reply: Reply<()>,
    },
    /// Take no more work. Refused if something runs and `consent` is false.
    Hold {
        consent: bool,
        reply: Reply<()>,
    },
    Release,
    /// End the agent, then answer.
    Leave {
        then: Then,
        reply: Reply<()>,
    },
}

/// What becomes of a conversation whose agent was ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Then {
    /// It can go on later.
    Stay,
    Archived,
    Gone,
}

/// Something the actor started has finished.
enum Done {
    Placed(Result<crate::Place>),
    Started(Result<Arc<dyn Conversation>>),
    /// The observer was told of this prompt, or took too long. The number says
    /// for which process.
    Observed(Arc<str>, u8),
    Compared(u64),
    Sent(Arc<str>, Result<(), SendError>),
    Steered(Arc<str>, Result<(), SendError>),
    Stopped(u64, Result<()>),
    Decided(Arc<str>, Result<()>),
    Applied(Result<()>),
    Forked(Result<Saved>),
    /// Nothing to do but look again.
    Nothing,
}

pub(crate) struct Actor {
    hub: Arc<Hub>,
    id: SessionId,
    mailbox: mpsc::Receiver<Command>,
    tail: Arc<Tail>,
    publisher: Publisher,
    facts: Facts,
    harness: Arc<dyn Harness>,

    agent: Agent,
    /// Calls to the running agent. They end with it.
    calls: JoinSet<Done>,
    /// Work that does not depend on the agent's process.
    chores: JoinSet<Done>,

    queue: VecDeque<Waiting>,
    undelivered: Vec<Undelivered>,
    /// The prompt that is about to start a turn.
    sending: Option<Sending>,
    /// The prompt being added to the running turn.
    steering: Option<Arc<Queued>>,
    /// Taken by the agent and not in the transcript yet; true once accepted.
    given: Vec<(Arc<Queued>, bool)>,
    /// Pictures of what the agent took, until the turn is over.
    taken: Vec<Arc<Queued>>,
    /// When prompts that joined a finished turn are given up on.
    given_until: Option<Instant>,
    turn: Option<Running>,
    /// Turns so far. Numbers them.
    turns: u64,
    stop: Option<Stop>,
    /// A [`crate::TurnObserver`] still compares the last turn; wait until then.
    comparing: Option<(u64, Instant)>,
    /// Delegated work is settled when background work stays finished until then.
    settle_at: Option<Instant>,

    asks: Vec<Ask>,
    /// An automatic decision has no caller waiting for the result.
    answering: HashMap<Arc<str>, Option<Reply<()>>>,
    /// The decision that delegators were last told of.
    blocked_on: Option<Arc<str>>,
    work: Vec<Work>,
    reported: harness::Settings,
    quota: Option<Arc<ModelQuota>>,
    catalog: Option<Arc<Catalog>>,
    error: Option<Arc<str>>,

    change: Option<change::Applying>,
    /// Changes asked for while one is being applied.
    changes: VecDeque<(SettingsChange, Option<i64>, Reply<Settings>)>,
    rewrite: Option<change::Rewrite>,

    /// There may be news of delegated work on disk.
    news: bool,
    /// The last turn ended well, and nobody was told yet that nothing followed. True if it
    /// began with a reminder.
    rested: Option<bool>,
    /// The reminder that the turn began with.
    reminded: Option<Arc<str>>,
    held: bool,
    leaving: Option<Leaving>,
    /// Who waits for a process that knows more than the one that runs.
    renewals: Vec<Reply<()>>,
    idle_since: Option<Instant>,
    /// Unsaved items were checked against history since the agent ended.
    reconciled: bool,
    /// Weight of the tail at which it is checked while the agent runs.
    relief: usize,
    /// Work may be over, which is told once the state behind it is published.
    settled: bool,
    /// Replies that go out once the state behind them is published.
    answers: Vec<Box<dyn FnOnce() + Send + Sync>>,
}

struct Leaving {
    then: Then,
    replies: Vec<Reply<()>>,
}

impl Actor {
    /// The whole life of an actor.
    pub async fn live(
        hub: Arc<Hub>,
        id: SessionId,
        mut mailbox: mpsc::Receiver<Command>,
        state: watch::Sender<Published>,
        tail: Arc<Tail>,
    ) {
        let (facts, harness, Open { queue, undelivered, .. }) = match load(&hub, id).await {
            Ok(loaded) => loaded,
            Err(error) => {
                // Everyone who asked gets the reason, then it is forgotten.
                let error = Arc::new(error);
                state.send_replace(Some(Err(error.clone())));
                hub.forget(id, &state);
                mailbox.close();
                while let Some(command) = mailbox.recv().await {
                    command.refuse(&error);
                }
                return;
            }
        };
        hub.joined(id, facts.task);
        let actor = Self {
            error: facts.failure.as_deref().map(Into::into),
            publisher: Publisher::new(state, hub.limits.publish),
            relief: hub.limits.tail,
            news: facts.delegates && !facts.paused,
            hub,
            id,
            mailbox,
            tail,
            facts,
            harness,
            agent: Agent::Off,
            calls: JoinSet::new(),
            chores: JoinSet::new(),
            queue: queue.into_iter().map(Waiting::new).collect(),
            undelivered,
            sending: None,
            steering: None,
            given: vec![],
            taken: vec![],
            given_until: None,
            turn: None,
            turns: 0,
            stop: None,
            comparing: None,
            settle_at: None,
            asks: vec![],
            answering: HashMap::new(),
            blocked_on: None,
            work: vec![],
            reported: harness::Settings::default(),
            quota: None,
            catalog: None,
            change: None,
            changes: VecDeque::new(),
            rewrite: None,
            rested: None,
            reminded: None,
            held: false,
            leaving: None,
            renewals: vec![],
            idle_since: None,
            reconciled: true,
            settled: false,
            answers: vec![],
        };
        Box::pin(actor.run()).await;
    }

    async fn run(mut self) {
        let life = self.hub.life.clone();
        self.publish();
        loop {
            self.advance().await;
            self.rest();
            if self.finished() {
                break;
            }
            let now = Instant::now();
            let wake = self.deadline();
            if wake.is_some_and(|wake| wake <= now) {
                self.tick(now).await;
                continue;
            }
            tokio::select! {
                biased;
                () = life.until_end(), if self.leaving.is_none() => {
                    self.leave(Then::Gone, None).await;
                }
                Some(command) = self.mailbox.recv() => self.command(command).await,
                Some(done) = self.calls.join_next(), if !self.calls.is_empty() => {
                    self.done(done.unwrap_or(Done::Nothing)).await;
                }
                Some(done) = self.chores.join_next(), if !self.chores.is_empty() => {
                    self.done(done.unwrap_or(Done::Nothing)).await;
                }
                event = self.agent.event(), if self.agent.speaks() => self.event(event).await,
                () = until(wake), if wake.is_some() => {}
                () = self.publisher.unwatched(), if self.may_retire() => {}
            }
        }
    }

    /// Whether to end. Being told to go wins over being watched.
    fn finished(&mut self) -> bool {
        if self.leaving.as_ref().is_some_and(|leaving| leaving.then == Then::Gone) {
            return self.left();
        }
        self.may_retire() && self.hub.retire(self.id, &self.mailbox)
    }

    fn may_retire(&self) -> bool {
        self.agent.is_off()
            && self.leaving.is_none()
            && self.sending.is_none()
            && self.rewrite.is_none()
            && self.change.is_none()
            && self.chores.is_empty()
            && !self.held
            && self.publisher.is_current()
            && self.tail.is_empty()
    }

    async fn command(&mut self, command: Command) {
        match command {
            Command::Send { new, reply } => {
                let result = self.accept_new(*new).await;
                self.answer(reply, result);
            }
            Command::Discard { id, reply } => {
                let result = self.discard(&id).await;
                self.answer(reply, result);
            }
            Command::Retry { id, anyway, reply } => {
                let result = self.retry(&id, anyway).await;
                self.answer(reply, result);
            }
            Command::Promote { id, reply } => {
                let result = self.promote(&id).await;
                self.answer(reply, result);
            }
            Command::Reorder { ids, reply } => {
                let result = self.reorder(&ids).await;
                self.answer(reply, result);
            }
            Command::Resume { reply } => {
                let result = self.resume().await;
                self.answer(reply, result);
            }
            Command::Interrupt { by, clear, reply } => self.interrupt(by, clear, reply).await,
            Command::Decide { id, decision, reply } => self.decide(id, decision, reply),
            Command::StopWork { id, reply } => self
                .with_work(id, reply, |talk, id| Box::pin(async move { talk.stop_work(id).await })),
            Command::Background { id, reply } => self.with_work(id, reply, |talk, id| {
                Box::pin(async move { talk.background(id).await })
            }),
            Command::Configure { change, expected, reply } => {
                self.configure(change, expected, reply).await;
            }
            Command::Choose { harness, start, reply } => {
                let result = self.choose(harness, start).await;
                self.answer(reply, result);
            }
            Command::Edit { item, new, reply } => self.edit(item, *new, reply).await,
            Command::Prewarm => self.prewarm(),
            Command::Cool => {
                if self.idle_since.is_some() {
                    self.close_agent();
                }
            }
            Command::Renew { reply } => self.renewals.push(reply),
            Command::News => {
                self.facts.delegates = true;
                self.news = true;
            }
            Command::Seen { at, reply } => {
                if let Some(completion) = &mut self.facts.completion {
                    completion.seen |= completion.at == at;
                }
                self.answer(reply, Ok(()));
            }
            Command::Hold { consent, reply } => {
                let answer = if (self.sending.is_some() || self.occupied()) && !consent {
                    Err(Error::conflict("This conversation is running. Confirm to stop it.")
                        .code("confirm-stop"))
                } else {
                    self.held = true;
                    Ok(())
                };
                self.answer(reply, answer);
            }
            Command::Wake => {}
            Command::Remind { new, reply } => {
                let result = self.remind(*new).await;
                self.answer(reply, result);
            }
            Command::Restored { reply } => {
                self.facts.archived = false;
                self.facts.paused = true;
                self.answer(reply, Ok(()));
            }
            Command::Release => self.held = false,
            Command::Leave { then, reply } => self.leave(then, Some(reply)).await,
        }
        self.publish();
    }

    /// Answer a caller with the next publication, so that what it did is
    /// visible by the time it looks.
    fn answer<T: Send + Sync + 'static>(&mut self, reply: Reply<T>, answer: Result<T>) {
        // The caller may have stopped waiting. It happened all the same.
        self.answers.push(Box::new(move || drop(reply.send(answer))));
    }

    async fn done(&mut self, done: Done) {
        match done {
            Done::Placed(place) => self.placed(place).await,
            Done::Started(talk) => self.started(talk).await,
            Done::Observed(id, start) => self.observed(&id, start).await,
            Done::Compared(turn) => {
                self.comparing.take_if(|(comparing, _)| *comparing == turn);
            }
            Done::Sent(id, result) => self.sent(&id, result).await,
            Done::Steered(id, result) => self.steered(&id, result).await,
            Done::Stopped(turn, result) => {
                if turn == self.turns {
                    self.stop_answered(result);
                }
            }
            Done::Decided(id, result) => self.decided(&id, result).await,
            Done::Applied(result) => self.applied(result).await,
            Done::Forked(saved) => self.forked(saved).await,
            Done::Nothing => {}
        }
        self.publish();
    }

    /// The next moment something is due without anyone asking.
    fn deadline(&self) -> Option<Instant> {
        let limits = &self.hub.limits;
        [
            self.publisher.due(),
            self.idle_since.filter(|_| self.agent.is_ready()).map(|since| since + limits.idle),
            self.agent.until(),
            self.stop_deadline(),
            self.turn.as_ref().and_then(|turn| turn.until),
            self.given_until,
            self.comparing.map(|(_, until)| until),
            self.settle_at,
        ]
        .into_iter()
        .flatten()
        .min()
    }

    async fn tick(&mut self, now: Instant) {
        let due = |at: Option<Instant>| at.is_some_and(|at| at <= now);
        if due(self.publisher.due()) {
            self.publish();
        }
        if due(self.idle_since.map(|since| since + self.hub.limits.idle)) {
            self.close_agent();
        }
        if due(self.agent.until()) {
            self.kill("The agent did not exit in time.").await;
        }
        if due(self.stop_deadline()) {
            self.stop_overdue().await;
        }
        if due(self.turn.as_ref().and_then(|turn| turn.until)) {
            self.turn_overdue().await;
        }
        if due(self.given_until) {
            self.give_up_on_given("The turn ended before the agent showed this message.").await;
        }
        self.comparing.take_if(|(_, until)| *until <= now);
        if due(self.settle_at) {
            self.settle_delegated().await;
        }
        self.publish();
    }

    /// Do everything that can be done now.
    async fn advance(&mut self) {
        let mut moved = false;
        while self.step().await {
            moved = true;
        }
        if moved {
            self.publish();
        }
        if self.left()
            && let Some(leaving) = self.leaving.take_if(|leaving| leaving.then != Then::Gone)
        {
            self.held = false;
            self.facts.archived |= leaving.then == Then::Archived;
            for reply in leaving.replies {
                self.answer(reply, Ok(()));
            }
            self.publish();
        }
    }

    /// True if something changed that may allow another step.
    async fn step(&mut self) -> bool {
        if self.leaving.is_some() {
            return false;
        }
        if !self.renewals.is_empty() && self.step_renew() {
            return true;
        }
        // It reported after all, or its checkout has another owner now.
        if !self.hub.allows(self.facts.task, self.id) && self.unsay().await {
            self.settle_over().await;
            return true;
        }
        if self.rewrite.is_some() {
            return self.step_rewrite();
        }
        if self.sending.is_some() {
            return self.step_sending().await;
        }
        if self.held
            || self.facts.archived
            || self.change.is_some()
            || !self.hub.allows(self.facts.task, self.id)
        {
            return false;
        }
        if self.turn.is_some() { self.step_steer().await } else { self.step_start().await }
    }

    /// Stop working: nothing new begins, and the agent is closed.
    async fn leave(&mut self, then: Then, reply: Option<Reply<()>>) {
        self.held = true;
        self.unsay().await;
        if self.turn.is_some() || !self.queue.is_empty() || self.sending.is_some() {
            // Going on is a person's choice after this.
            self.pause(true).await;
        }
        let leaving = self.leaving.get_or_insert(Leaving { then, replies: vec![] });
        leaving.then = if leaving.then == Then::Gone { Then::Gone } else { then };
        leaving.replies.extend(reply);
        self.recall().await;
        self.settle_over().await;
        for (_, _, reply) in std::mem::take(&mut self.changes) {
            self.answer(reply, Err(crate::hub::closing()));
        }
        if let Some(rewrite) = self.rewrite.take() {
            self.answer(rewrite.reply, Err(crate::hub::closing()));
        }
        self.close_agent();
    }

    /// Whether nothing of the agent is left.
    fn left(&self) -> bool {
        self.leaving.is_some()
            && self.agent.is_off()
            && self.sending.is_none()
            && self.calls.is_empty()
    }

    /// Whether ending the agent now would lose something.
    fn occupied(&self) -> bool {
        self.turn.is_some()
            || (self.sending.is_some() && !self.is_ours())
            || self.steering.is_some()
            || !self.given.is_empty()
            || !self.asks.is_empty()
            || !self.work.is_empty()
    }

    /// Keep track of whether the agent has anything to do.
    fn rest(&mut self) {
        let idle = self.agent.is_ready()
            && !self.occupied()
            && self.sending.is_none()
            && self.change.is_none()
            && self.settle_at.is_none();
        if idle && self.idle_since.is_none() {
            self.idle_since = Some(Instant::now());
            if let Some(oldest) = self.hub.warm(self.id) {
                if oldest == self.id {
                    self.close_agent();
                } else {
                    self.hub.nudge(oldest, Command::Cool);
                }
            }
        } else if !idle && self.idle_since.take().is_some() {
            self.hub.cold(self.id);
        }
    }

    /// Write, and go on if that fails. What is in memory stays right for as
    /// long as the engine runs, and after that the older row says less, never
    /// something false.
    async fn write<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Transaction<'_>) -> Outcome<T> + Send + 'static,
    ) -> Option<T> {
        match self.hub.store.write(work).await {
            Ok(value) => Some(value),
            Err(error) => {
                tracing::error!(session = %self.id, ?error, "could not save conversation state");
                None
            }
        }
    }

    /// Wake conversations that are owed news.
    fn tell_callers(&mut self, callers: Option<Vec<SessionId>>) {
        self.settled = true;
        self.hub.stir();
        for caller in callers.unwrap_or_default() {
            // One that is archived or closing learns nothing, which is right.
            if caller != self.id {
                let hub = self.hub.clone();
                // Not from here: two full mailboxes must not wait for each other.
                self.hub.life.spawn(async move { hub.tell(caller, Command::News).await });
            }
        }
    }
}

impl Drop for Actor {
    fn drop(&mut self) {
        if !self.agent.is_off() {
            crate::token::revoke(&self.hub, self.id);
        }
        self.hub.pulse(self.id, self.facts.task, None, false);
        self.hub.cold(self.id);
        self.hub.forget(self.id, self.publisher.sender());
        let leaving = self.leaving.take().into_iter().flat_map(|leaving| leaving.replies);
        for reply in leaving.chain(std::mem::take(&mut self.renewals)) {
            self.answer(reply, Ok(()));
        }
        self.answers.drain(..).for_each(|answer| answer());
    }
}

impl Command {
    /// Answer a command that nobody will carry out.
    fn refuse(self, error: &Error) {
        let e = || error.duplicate();
        match self {
            Self::Send { reply, .. } | Self::Edit { reply, .. } => drop(reply.send(Err(e()))),
            Self::Configure { reply, .. } | Self::Choose { reply, .. } => {
                drop(reply.send(Err(e())));
            }
            Self::Remind { reply, .. } => drop(reply.send(Err(e()))),
            Self::Discard { reply, .. }
            | Self::Retry { reply, .. }
            | Self::Promote { reply, .. }
            | Self::Reorder { reply, .. }
            | Self::Resume { reply }
            | Self::Interrupt { reply, .. }
            | Self::Decide { reply, .. }
            | Self::StopWork { reply, .. }
            | Self::Background { reply, .. }
            | Self::Hold { reply, .. }
            | Self::Renew { reply }
            | Self::Restored { reply }
            | Self::Seen { reply, .. }
            | Self::Leave { reply, .. } => drop(reply.send(Err(e()))),
            Self::Prewarm | Self::Cool | Self::Wake | Self::News | Self::Release => {}
        }
    }
}

/// How long the agent's history may take to say whether it has a message.
const RECORD: Duration = Duration::from_secs(10);

type Loaded = (Facts, Arc<dyn Harness>, Open);

async fn load(hub: &Hub, id: SessionId) -> Result<Loaded> {
    let images = hub.images.clone();
    let read =
        move |db: &store::Connection| Ok((Facts::load(db, id)?, prompt::load(db, &images, id)?));
    let (facts, mut open) = hub.store.read(read).await?;
    let harness = hub.harness(&facts.harness)?.clone();
    if !open.taken.is_empty() {
        look_for(hub, &facts, &harness, &mut open).await?;
    }
    Ok((facts, harness, open))
}

/// The agent was cut off in a turn. Show what it was asked if its own history does not.
async fn look_for(
    hub: &Hub,
    facts: &Facts,
    harness: &Arc<dyn Harness>,
    open: &mut Open,
) -> Result<()> {
    let history = match facts.saved() {
        None => Ok(vec![]),
        Some(saved) => {
            let read = guarded(async { harness.history(saved, None).await });
            within(RECORD, read).await.map(|timeline| timeline.items.clone())
        }
    };
    let history = match history {
        Ok(items) => items,
        Err(error) if error.kind() == base::Kind::NotFound => vec![],
        Err(error) => {
            // Nobody can tell now. It is looked at again when this is opened the next time.
            tracing::info!(?error, "cannot tell whether an agent saved its last message");
            return Ok(());
        }
    };
    let (mut lost, mut saved) = prompt::lost(std::mem::take(&mut open.taken), &history);
    // What the engine wrote is nothing for a person to look after.
    lost.retain(|lost| {
        let theirs = lost.prompt.origin != Origin::Engine;
        if !theirs {
            saved.push(lost.prompt.clone());
        }
        theirs
    });
    let ids = |some: Vec<&Arc<Queued>>| some.iter().map(|p| p.id.clone()).collect::<Vec<_>>();
    let gone = ids(lost.iter().map(|lost| &lost.prompt).collect());
    let over = ids(saved.iter().collect());
    hub.store
        .write(move |db| {
            gone.iter().try_for_each(|id| prompt::doubt(db, id))?;
            over.iter().try_for_each(|id| prompt::forget(db, id))
        })
        .await?;
    saved.iter().for_each(|prompt| Images::discard(&prompt.images));
    open.undelivered.extend(lost);
    Ok(())
}

async fn until(at: Option<Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

/// A call into an adapter, observer or other implementation that is not ours.
/// If it panics, only that call fails.
async fn guarded<T>(work: impl Future<Output = T>) -> Result<T> {
    AssertUnwindSafe(work).catch_unwind().await.map_err(|_| {
        Error::internal("The connection to the agent failed unexpectedly.").code("adapter-panic")
    })
}

/// The same with a limit. What it was about is then unknown.
async fn within<T>(limit: Duration, call: impl Future<Output = Result<Result<T>>>) -> Result<T> {
    let late = || Error::timeout("The agent did not answer in time.").code("agent-timeout");
    tokio::time::timeout(limit, call).await.map_err(|_| late())?.flatten()
}

type Called = Pin<Box<dyn Future<Output = Result<()>> + Send>>;

/// The moment after `last` that is distinct from it: two turns within one
/// millisecond are still two completions.
fn completed(last: Option<Completion>) -> Millis {
    let now = Millis::now();
    last.map_or(now, |last| Millis(now.0.max(last.at.0 + 1)))
}

pub(crate) use agent::saved;
