//! What is true about a live conversation, and what follows from each fact.
//!
//! Nothing here waits or talks to anyone: facts go in, events come out. The
//! server's own copy of the messages is the authority. Facts only make the
//! turn visible while it happens; before a turn ends, and whenever facts may
//! have been missed, [`Turn::absorb`] replaces what we pieced together.

use crate::{
    items::{self, View},
    model::*,
};
use base::{Error, Millis};
use harness::{
    Body, ContextUsage, Event, Item, ItemId, Outcome, SendError, Settings, Work, WorkKind,
    WorkStatus,
};
use rustc_hash::{FxHashMap, FxHashSet};
use std::sync::Arc;
use tokio::sync::oneshot;

/// What the state cannot settle by itself.
#[derive(Debug, PartialEq)]
pub enum Next {
    Nothing,
    /// Read the session and pass it to [`Turn::absorb`].
    Look,
    /// The run is over. Read the session, then [`Turn::conclude`].
    Settle(Option<Outcome>),
}

#[derive(Debug)]
pub enum Conclusion {
    Ended,
    /// The last reply is not complete yet, although the run is over.
    Wait,
    /// The server has this prompt but ran nothing for it. Send it again; the
    /// same ids make that safe.
    Again(Arc<Dispatch>),
}

pub type Accepted = oneshot::Receiver<Result<(), SendError>>;

pub struct Turn {
    root: Id,
    pub servers: Vec<String>,
    limits: FxHashMap<String, u64>,
    can_background: bool,

    pub running: bool,
    /// The server is executing. Lags behind `running` at both ends.
    pub busy: bool,
    pub stopping: bool,
    failure: Option<String>,
    retry: Option<ItemId>,
    /// The newest message that is not part of this turn.
    edge: Option<(Id, Millis)>,
    messages: Vec<Live>,
    prompts: Vec<Ours>,
    asks: FxHashMap<Id, (Id, Request)>,
    /// Questions whose run ended before they were answered.
    orphans: Vec<(Id, Request)>,
    agents: FxHashMap<Id, Agent>,

    work: Vec<Work>,
    context: Option<ContextUsage>,
    using: Using,
    out: Vec<Event>,
}

/// A message of this turn and what was reported of it.
struct Live {
    message: Message,
    steered: bool,
    /// It joined a reply being written and the model has not read it yet.
    hidden: bool,
    shown: Vec<Item>,
    /// Texts that may miss a piece. They wait for their complete version.
    frozen: Vec<Id>,
}

struct Ours {
    prompt: Arc<str>,
    dispatch: Arc<Dispatch>,
    steered: bool,
    stage: Stage,
    sent_again: bool,
    accepted: Option<oneshot::Sender<Result<(), SendError>>>,
}
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Stage {
    Sent,
    Accepted,
    Shown,
}
impl Ours {
    /// Whether its message has the id we chose. Compaction, and V2's
    /// commands, make up their own.
    fn is_named(&self) -> bool {
        matches!(self.dispatch.action, Action::Prompt | Action::Skill(_))
    }
}

struct Agent {
    title: String,
    role: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    call: Option<Id>,
    /// The turn does not wait for it.
    background: bool,
    running: bool,
    started: Option<Millis>,
    detail: String,
    context: Option<ContextUsage>,
    tokens: Option<u64>,
    tools: u32,
}

/// The settings last reported or asked for.
#[derive(Clone, Default, PartialEq)]
pub struct Using {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub plan: bool,
}

pub struct Setup {
    pub root: Id,
    pub servers: Vec<String>,
    pub limits: FxHashMap<String, u64>,
    pub can_background: bool,
    pub edge: Option<(Id, Millis)>,
    pub using: Using,
}

impl Turn {
    pub fn new(setup: Setup) -> Self {
        Self {
            root: setup.root,
            servers: setup.servers,
            limits: setup.limits,
            can_background: setup.can_background,
            edge: setup.edge,
            using: setup.using,
            running: false,
            busy: false,
            stopping: false,
            failure: None,
            retry: None,
            messages: vec![],
            prompts: vec![],
            asks: FxHashMap::default(),
            orphans: vec![],
            agents: FxHashMap::default(),
            work: vec![],
            context: None,
            out: vec![],
        }
    }

    pub fn take_events(&mut self) -> Vec<Event> {
        std::mem::take(&mut self.out)
    }
    pub fn edge(&self) -> Option<&(Id, Millis)> {
        self.edge.as_ref()
    }
    pub fn choose(&mut self, using: Using) {
        self.using = using;
    }
    /// The model last used, if any was.
    pub fn model(&self) -> Option<String> {
        self.using.model.clone()
    }
    /// V1 keeps questions of a stopped run forever unless they are dismissed.
    pub fn take_orphans(&mut self) -> Vec<(Id, Request)> {
        std::mem::take(&mut self.orphans)
    }

    // Prompts ---------------------------------------------------------------

    pub fn register(
        &mut self,
        prompt: Arc<str>,
        dispatch: Arc<Dispatch>,
        steered: bool,
    ) -> Accepted {
        let (sender, receiver) = oneshot::channel();
        self.prompts.push(Ours {
            prompt,
            dispatch,
            steered,
            stage: Stage::Sent,
            sent_again: false,
            accepted: Some(sender),
        });
        receiver
    }
    /// Whether a prompt is on its way and nobody knows yet if it arrived.
    pub fn is_sending(&self) -> bool {
        self.prompts.iter().any(|ours| ours.stage == Stage::Sent)
    }
    fn ours(&self, message: &str) -> Option<usize> {
        self.prompts.iter().position(|ours| *ours.dispatch.message == *message)
    }
    pub fn accept(&mut self, message: &str) {
        if let Some(index) = self.ours(message) {
            let ours = &mut self.prompts[index];
            ours.stage = ours.stage.max(Stage::Accepted);
            if let Some(accepted) = ours.accepted.take() {
                let _ = accepted.send(Ok(()));
            }
        }
    }
    /// It was not taken, or nobody can tell. Once accepted, an error is about
    /// the turn and arrives as a fact of its own.
    pub fn reject(&mut self, message: &str, error: SendError) {
        if let Some(index) = self.ours(message)
            && self.prompts[index].stage == Stage::Sent
        {
            let ours = self.prompts.remove(index);
            if let Some(accepted) = ours.accepted {
                let _ = accepted.send(Err(error));
            }
        }
    }
    fn accept_unnamed(&mut self) {
        let waiting = self.prompts.iter().find(|o| !o.is_named() && o.stage == Stage::Sent);
        if let Some(id) = waiting.map(|ours| ours.dispatch.message.clone()) {
            self.accept(&id);
        }
    }

    // Facts -----------------------------------------------------------------

    pub fn apply(&mut self, session: &Id, fact: Fact) -> Next {
        let next = if *session == self.root {
            self.apply_own(fact)
        } else {
            self.apply_agent(session, fact);
            Next::Nothing
        };
        self.report_work();
        next
    }

    fn apply_own(&mut self, fact: Fact) -> Next {
        match fact {
            Fact::Message(message) => return self.on_message(message),
            Fact::StepEnded { message, end } => {
                let Some(index) = self.find(&message) else { return self.look() };
                if let Role::Assistant(step) = &mut self.messages[index].message.role {
                    step.end = Some(end);
                }
                self.refresh(index);
                self.follow_step(index);
            }
            Fact::Part { message, part } => {
                let Some(index) = self.find(&message) else { return self.look() };
                self.calm();
                if let PartKind::Tool(tool) = &part.kind {
                    self.learn_agent(tool);
                }
                let live = &mut self.messages[index];
                live.frozen.retain(|frozen| *frozen != part.id);
                match live.message.parts.iter_mut().find(|known| known.id == part.id) {
                    Some(known) => known.update(part.kind),
                    None => live.message.parts.push(part),
                }
                self.refresh(index);
            }
            Fact::Text { message, part, added } => {
                let Some(index) = self.find(&message) else { return self.look() };
                return self.on_text(index, &part, &added);
            }
            Fact::Dropped { message, part } => {
                let Some(index) = self.find(&message) else { return Next::Nothing };
                match part {
                    Some(part) => {
                        self.messages[index].message.parts.retain(|known| known.id != part);
                        self.refresh(index);
                    }
                    None => {
                        let live = self.messages.remove(index);
                        self.withdraw_items(live.shown);
                    }
                }
            }
            Fact::Admitted(id) => {
                if self.ours(&id).is_some() {
                    self.accept(&id);
                } else {
                    self.accept_unnamed();
                }
            }
            Fact::Delivered(id, at) => {
                self.accept(&id);
                let Some(ours) = self.ours(&id) else { return self.look() };
                let parts = self.prompts[ours].dispatch.parts.clone();
                let steered = self.prompts[ours].steered;
                self.begin(None);
                self.insert(Message { id, at, role: Role::User, parts }, steered, false);
            }
            Fact::Busy => {
                self.busy = true;
                self.calm();
                if !self.running {
                    self.accept_unnamed();
                    let first = self.prompts.iter().find(|o| !o.steered && o.stage != Stage::Shown);
                    let (prompt, named) =
                        (first.map(|o| o.prompt.clone()), first.is_some_and(Ours::is_named));
                    self.begin(prompt);
                    // Whatever started it may already be a message.
                    return if named { Next::Nothing } else { Next::Look };
                }
            }
            Fact::Retry { attempt, message } => {
                if self.running {
                    let last = self.messages.last().map_or(&self.root, |live| &live.message.id);
                    let id: ItemId = format!("{last}.retry").into();
                    self.calm();
                    self.retry = Some(id.clone());
                    self.out.push(Event::Item(Arc::new(items::retry(id, attempt, &message))));
                }
            }
            Fact::Idle(outcome) => {
                self.busy = false;
                if self.running {
                    return Next::Settle(outcome);
                }
            }
            Fact::Failed(message) => {
                if self.running {
                    self.failure = Some(message);
                } else if let Some(ours) = self.prompts.iter().find(|o| o.stage == Stage::Sent) {
                    let id = ours.dispatch.message.clone();
                    self.reject(&id, SendError::Refused(Error::invalid(message)));
                }
            }
            Fact::Asked(request) => self.on_asked(None, request),
            Fact::Settled(id) => self.withdraw_ask(&id),
            Fact::Look => return self.look(),
            Fact::Created(_) => {}
        }
        Next::Nothing
    }

    /// Between turns there is nothing to look at. Late changes to messages of
    /// the last turn were already read when it ended.
    fn look(&self) -> Next {
        if self.running { Next::Look } else { Next::Nothing }
    }
    fn find(&self, message: &str) -> Option<usize> {
        // Recent messages change most.
        self.messages.iter().rposition(|live| *live.message.id == *message)
    }
    fn begin(&mut self, prompt: Option<Arc<str>>) {
        if !self.running {
            self.running = true;
            self.failure = None;
            self.out.push(Event::TurnStarted { prompt });
        }
    }
    /// Progress ends a retry.
    fn calm(&mut self) {
        if let Some(id) = self.retry.take() {
            self.out.push(Event::Remove { id });
        }
    }

    fn on_message(&mut self, message: Message) -> Next {
        if let Some(index) = self.find(&message.id) {
            let live = &mut self.messages[index];
            live.message.role = message.role;
            self.refresh(index);
            self.follow_step(index);
            return Next::Nothing;
        }
        match &message.role {
            Role::Assistant(step) => {
                if !self.running {
                    return Next::Nothing;
                }
                self.calm();
                // The prompts up to the one it answers have been read.
                let read = step.parent.as_deref().and_then(|parent| self.find(parent));
                for index in 0..read.map_or(0, |index| index + 1) {
                    if std::mem::take(&mut self.messages[index].hidden) {
                        self.refresh(index);
                    }
                }
                let index = self.insert(message, false, false);
                self.follow_step(index);
            }
            Role::User => {
                if let Some(ours) = self.ours(&message.id) {
                    self.accept(&message.id);
                    let ours = &self.prompts[ours];
                    if ours.stage == Stage::Shown {
                        return Next::Nothing;
                    }
                    // A command's text is only known to the server.
                    let parts = if ours.is_named() { ours.dispatch.parts.clone() } else { vec![] };
                    let (prompt, steered) = (ours.prompt.clone(), ours.steered && self.running);
                    self.begin(Some(prompt));
                    self.insert(Message { parts, ..message }, steered, steered);
                } else {
                    self.accept_unnamed();
                    if self.running {
                        self.insert(message, false, false);
                    }
                }
            }
            Role::Note => {}
        }
        Next::Nothing
    }

    fn insert(&mut self, message: Message, steered: bool, hidden: bool) -> usize {
        self.messages.push(Live { message, steered, hidden, shown: vec![], frozen: vec![] });
        let index = self.messages.len() - 1;
        self.refresh(index);
        index
    }

    fn on_text(&mut self, index: usize, part: &Id, added: &str) -> Next {
        self.calm();
        let live = &mut self.messages[index];
        if live.frozen.contains(part) {
            return Next::Nothing;
        }
        let known = live.message.parts.iter_mut().find(|known| known.id == *part);
        let Some(PartKind::Text(text) | PartKind::Reasoning(text)) = known.map(|p| &mut p.kind)
        else {
            return self.look();
        };
        text.push_str(added);
        let id = format!("{}.{part}", live.message.id);
        let shown = live.shown.iter_mut().find(|item| *item.id == *id);
        match shown.map(|item| (item.id.clone(), &mut item.body)) {
            Some((id, Body::Assistant { text, .. } | Body::Thinking { text })) => {
                text.push_str(added);
                self.out.push(Event::Append { id, text: added.to_owned() });
            }
            _ => self.refresh(index),
        }
        Next::Nothing
    }

    /// Report how this message differs from what was last reported of it.
    fn refresh(&mut self, index: usize) {
        let live = &mut self.messages[index];
        if live.hidden {
            return;
        }
        let view = View { servers: &self.servers, live: true, steered: live.steered };
        let fresh = items::items(&live.message, view);
        let mut before = std::mem::take(&mut live.shown);
        let mut first_new = None;
        for item in &fresh {
            let known = before.iter().position(|old| old.id == item.id);
            if known.map(|known| before.swap_remove(known)).as_ref() == Some(item) {
                continue;
            }
            if known.is_none() {
                first_new.get_or_insert_with(|| item.id.clone());
            }
            self.out.push(Event::Item(Arc::new(item.clone())));
        }
        live.shown = fresh;
        let message = live.message.id.clone();
        self.withdraw_items(before);
        if let Some(item) = first_new {
            self.see_prompt(&message, item);
        }
    }

    /// The first item of a message may be the first sign of one of our prompts.
    fn see_prompt(&mut self, message: &Id, item: ItemId) {
        let seen = self.prompts.iter_mut().find(|ours| {
            let matches = *ours.dispatch.message == **message;
            matches || (!ours.is_named() && ours.stage == Stage::Accepted)
        });
        if let Some(ours) = seen
            && ours.stage != Stage::Shown
        {
            ours.stage = Stage::Shown;
            self.out.push(Event::PromptSeen { prompt: ours.prompt.clone(), item });
        }
    }

    fn withdraw_items(&mut self, items: Vec<Item>) {
        self.out.extend(items.into_iter().map(|item| Event::Remove { id: item.id }));
    }

    /// Settings and context size, which only replies tell.
    fn follow_step(&mut self, index: usize) {
        let Role::Assistant(step) = &self.messages[index].message.role else { return };
        if step.summary {
            return;
        }
        let actual = Using {
            model: Some(step.model.clone()),
            effort: step.effort.clone(),
            plan: step.agent == "plan",
        };
        let usage = step.end.as_ref().and_then(|end| self.usage(&step.model, end.tokens));
        if actual != self.using {
            let old = std::mem::replace(&mut self.using, actual.clone());
            self.out.push(Event::Settings(Settings {
                model: (old.model != actual.model).then_some(actual.model),
                effort: (old.effort != actual.effort).then_some(actual.effort),
                plan: (old.plan != actual.plan).then_some(actual.plan),
                ..Settings::default()
            }));
        }
        if let Some(usage) = usage
            && self.context != Some(usage)
        {
            self.context = Some(usage);
            self.out.push(Event::Context(usage));
        }
    }
    fn usage(&self, model: &str, tokens: u64) -> Option<ContextUsage> {
        let limit = self.limits.get(model).copied().filter(|limit| *limit > 0)?;
        (tokens > 0).then_some(ContextUsage { tokens, limit })
    }

    // Reading the session ---------------------------------------------------

    /// Take over the server's copy of every message since [`Turn::edge`].
    ///
    /// `gap` means facts may have been lost. Without one, text that is behind
    /// the server's copy will catch up by itself. `last` means the run is over,
    /// so nothing is left to be read.
    pub fn absorb(&mut self, messages: Vec<Message>, gap: bool, last: bool) {
        if !self.running {
            return;
        }
        let flags = items::steered(messages.iter());
        let read: Vec<bool> = (0..messages.len())
            .map(|index| {
                let answers = |later: &Message| match &later.role {
                    // V2 lists a prompt only once it was read.
                    Role::Assistant(Step { parent: None, .. }) => true,
                    Role::Assistant(Step { parent: Some(parent), .. }) => {
                        messages[index..].iter().any(|message| message.id == *parent)
                    }
                    _ => false,
                };
                last || messages[index + 1..].iter().any(answers)
            })
            .collect();
        let mut old = std::mem::take(&mut self.messages);
        for ((mut message, steered), read) in messages.into_iter().zip(flags).zip(read) {
            let ours = self.ours(&message.id);
            self.accept(&message.id);
            let known = old.iter().position(|live| live.message.id == message.id);
            let live = match known.map(|known| old.remove(known)) {
                Some(mut live) => {
                    let behind = keep_newer_text(&live.message, &mut message, gap);
                    live.frozen.extend(behind);
                    live.message = message;
                    live.hidden &= !read;
                    live
                }
                None => {
                    let waiting = ours.is_some_and(|ours| self.prompts[ours].steered);
                    let hidden = waiting && !read;
                    let steered = steered || waiting;
                    Live { message, steered, hidden, shown: vec![], frozen: vec![] }
                }
            };
            for part in &live.message.parts {
                if let PartKind::Tool(tool) = &part.kind {
                    self.learn_agent(tool);
                }
            }
            self.messages.push(live);
            let index = self.messages.len() - 1;
            self.refresh(index);
            self.follow_step(index);
        }
        for gone in old {
            self.withdraw_items(gone.shown);
        }
        self.report_work();
    }

    /// Decide how the turn ended, or what is missing before it can.
    pub fn conclude(&mut self, outcome: Option<Outcome>, patience_over: bool) -> Conclusion {
        let step = self.messages.iter().rev().find_map(|live| match &live.message.role {
            Role::Assistant(step) => Some(step),
            _ => None,
        });
        if outcome.is_none() && !patience_over && step.is_some_and(|step| step.end.is_none()) {
            return Conclusion::Wait;
        }
        let unanswered = outcome.is_none().then(|| self.unanswered()).flatten();
        if let Some(index) = unanswered
            && !self.stopping
            && self.failure.is_none()
        {
            let ours = &mut self.prompts[index];
            if !std::mem::replace(&mut ours.sent_again, true) {
                return Conclusion::Again(ours.dispatch.clone());
            }
            self.failure = Some("OpenCode stopped without answering.".into());
        }
        let recorded = self.messages.iter().rev().find_map(|live| {
            live.message.parts.iter().find_map(|part| match &part.kind {
                PartKind::Ended(broke) => broke.as_ref(),
                _ => None,
            })
        });
        let end = step.and_then(|step| step.end.as_ref());
        let clean = end.is_some_and(|end| {
            end.broke.is_none() && end.finish.as_deref().is_some_and(|f| f != "tool-calls")
        });
        let failed = |message: &str| {
            let message = if message.is_empty() { "OpenCode could not finish." } else { message };
            Outcome::Failed { message: message.to_owned() }
        };
        let from = |broke: &Broke| match broke {
            Broke::Stopped => Outcome::Interrupted,
            Broke::Failed(message) => failed(message),
        };
        let outcome = outcome.unwrap_or_else(|| match (recorded, &self.failure, end) {
            (Some(broke), ..) => from(broke),
            _ if clean && unanswered.is_none() => Outcome::Done,
            _ if self.stopping => Outcome::Interrupted,
            (_, Some(failure), _) => failed(failure),
            (.., Some(End { broke: Some(broke), .. })) => from(broke),
            _ if step.is_some() && end.is_none() => {
                failed("OpenCode stopped before finishing its reply.")
            }
            _ => Outcome::Done,
        });
        self.end(outcome);
        Conclusion::Ended
    }

    /// Our newest prompt, if the server has it but no reply belongs to it. V1
    /// loses a prompt this way when it joins in the instant a run ends.
    fn unanswered(&self) -> Option<usize> {
        let newest = self.messages.iter().rposition(|live| live.message.role == Role::User)?;
        let id = &self.messages[newest].message.id;
        let answered = self.messages[newest + 1..].iter().any(|live| match &live.message.role {
            Role::Assistant(step) => step.parent.as_ref().is_none_or(|parent| parent == id),
            Role::Note => true,
            Role::User => false,
        });
        if answered { None } else { self.ours(id) }
    }

    fn end(&mut self, outcome: Outcome) {
        self.calm();
        for index in 0..self.messages.len() {
            if std::mem::take(&mut self.messages[index].hidden) {
                self.refresh(index);
            }
        }
        self.withdraw_asks_of(&self.root.clone());
        self.report_work();
        self.out.push(Event::TurnEnded { outcome });
        if let Some(live) = self.messages.last() {
            self.edge = Some((live.message.id.clone(), live.message.at));
        }
        self.messages.clear();
        self.prompts.retain(|ours| ours.stage != Stage::Shown);
        self.failure = None;
        self.running = false;
        self.stopping = false;
    }

    /// The server is gone. True if something was lost with it.
    pub fn abandon(&mut self) -> bool {
        self.calm();
        for id in self.asks.keys().cloned().collect::<Vec<_>>() {
            self.withdraw_ask(&id);
        }
        let mut lost = self.running || self.agents.values().any(|agent| agent.running);
        for ours in std::mem::take(&mut self.prompts) {
            lost = true;
            if let Some(accepted) = ours.accepted {
                let error = Error::unavailable("OpenCode stopped before it confirmed the prompt.");
                let _ = accepted.send(Err(SendError::Unknown(error)));
            }
        }
        for agent in self.agents.values_mut() {
            agent.running = false;
        }
        self.report_work();
        lost
    }

    // Questions -------------------------------------------------------------

    fn on_asked(&mut self, agent: Option<&Id>, request: Request) {
        if self.asks.contains_key(&request.id) {
            return;
        }
        self.out.push(Event::Asked(items::ask(&request, agent, &self.servers)));
        let session = agent.unwrap_or(&self.root).clone();
        self.asks.insert(request.id.clone(), (session, request));
    }
    fn withdraw_ask(&mut self, id: &Id) {
        if self.asks.remove(id).is_some() {
            self.out.push(Event::Withdrawn { id: id.clone() });
        }
    }
    /// Nobody waits for answers to a run that is over.
    fn withdraw_asks_of(&mut self, session: &Id) {
        let own = |(_, (asker, _)): &(&Id, &(Id, Request))| asker == session;
        let ids: Vec<Id> = self.asks.iter().filter(own).map(|(id, _)| id.clone()).collect();
        for id in ids {
            self.orphans.extend(self.asks.remove(&id));
            self.out.push(Event::Withdrawn { id });
        }
    }
    /// Claim a question for an answer, so that it is answered once.
    pub fn take_ask(&mut self, id: &str) -> Option<(Id, Request)> {
        self.asks.remove(id)
    }
    /// The answer did not arrive. It can still be given.
    pub fn restore_ask(&mut self, session: Id, request: Request) {
        self.asks.insert(request.id.clone(), (session, request));
    }
    /// All pending questions, after some may have been missed. V1 forgets to
    /// remove those of stopped runs, so only sessions at work count.
    pub fn absorb_asks(&mut self, requests: Vec<(Id, Request)>, active: &FxHashSet<Id>) {
        let pending: Vec<_> = requests
            .into_iter()
            .filter(|(session, _)| active.contains(session))
            .filter(|(session, _)| *session == self.root || self.agents.contains_key(session))
            .collect();
        let gone = |id: &&Id| !pending.iter().any(|(_, request)| request.id == **id);
        for id in self.asks.keys().filter(gone).cloned().collect::<Vec<_>>() {
            self.withdraw_ask(&id);
        }
        for (session, request) in pending {
            let agent = (session != self.root).then_some(&session);
            self.on_asked(agent, request);
        }
        self.report_work();
    }

    // Agents ----------------------------------------------------------------

    fn apply_agent(&mut self, session: &Id, fact: Fact) {
        if let Fact::Created(created) = fact {
            let agent = self.agent(session);
            agent.title = created.title;
            agent.role = agent.role.take().or(created.agent);
            return;
        }
        if let Fact::Part { part: Part { kind: PartKind::Tool(tool), .. }, .. } = &fact {
            self.learn_agent(tool);
        }
        let usage = match &fact {
            Fact::Message(Message { role: Role::Assistant(step), .. }) => {
                step.end.as_ref().map(|end| (step.model.clone(), end.tokens))
            }
            Fact::StepEnded { end, .. } => {
                self.agents.get(session).and_then(|a| Some((a.model.clone()?, end.tokens)))
            }
            _ => None,
        };
        let usage = usage.map(|(model, tokens)| (tokens, self.usage(&model, tokens)));
        let label = match &fact {
            Fact::Part { part: Part { kind: PartKind::Tool(tool), .. }, .. }
                if !tool.input.is_null() && !tool.is_over() =>
            {
                Some(items::tool_label(tool, &self.servers))
            }
            _ => None,
        };
        let Some(agent) = self.agents.get_mut(session) else { return };
        if let Some((tokens, context)) = usage
            && tokens > 0
        {
            agent.tokens = Some(tokens);
            agent.context = context.or(agent.context);
        }
        match fact {
            Fact::Busy => {
                agent.running = true;
                agent.started.get_or_insert_with(Millis::now);
            }
            Fact::Idle(_) => {
                agent.running = false;
                agent.started = None;
                self.withdraw_asks_of(session);
            }
            Fact::Retry { message, .. } => agent.detail = message,
            Fact::Message(Message { role: Role::Assistant(step), .. }) => {
                agent.model = Some(step.model);
                agent.effort = step.effort;
            }
            Fact::Part { part, .. } => match part.kind {
                PartKind::Text(text) if !text.trim().is_empty() => {
                    base::clip(text.trim(), 240).text.clone_into(&mut agent.detail);
                }
                PartKind::Tool(tool) => {
                    if let Some(label) = label {
                        agent.detail = label;
                    }
                    agent.tools += u32::from(tool.is_over());
                }
                _ => {}
            },
            Fact::Asked(request) => self.on_asked(Some(session), request),
            Fact::Settled(id) => self.withdraw_ask(&id),
            _ => {}
        }
    }

    fn agent(&mut self, id: &Id) -> &mut Agent {
        self.agents.entry(id.clone()).or_insert_with(|| Agent {
            title: String::new(),
            role: None,
            model: None,
            effort: None,
            call: None,
            background: false,
            running: false,
            started: None,
            detail: String::new(),
            context: None,
            tokens: None,
            tools: 0,
        })
    }

    /// A tool call tells which agent it started, and whether it still waits.
    fn learn_agent(&mut self, tool: &Tool) {
        let Some(child) = tool.child().map(Id::from) else { return };
        let said = |keys: &[&str]| {
            keys.iter().find_map(|key| tool.input[*key].as_str().map(str::to_owned))
        };
        let (role, title) = (said(&["subagent_type", "agent"]), said(&["description"]));
        let agent = self.agent(&child);
        agent.call = Some(tool.call.clone());
        agent.background = tool.is_over() || items::in_background(tool);
        agent.role = role.or(agent.role.take());
        if let Some(title) = title {
            agent.title = title;
        }
    }

    pub fn is_agent_running(&self, id: &str) -> bool {
        self.agents.get(id).is_some_and(|agent| agent.running)
    }
    pub fn running_agents(&self) -> Vec<Id> {
        self.agents.iter().filter(|(_, agent)| agent.running).map(|(id, _)| id.clone()).collect()
    }
    /// Who is at work, after some changes may have been missed.
    pub fn absorb_active(&mut self, children: Vec<Session>, active: &FxHashSet<Id>) -> Next {
        for child in children.into_iter().filter(|child| active.contains(&child.id)) {
            let id = child.id.clone();
            self.apply_agent(&id, Fact::Created(child));
        }
        for id in self.agents.keys().cloned().collect::<Vec<_>>() {
            let fact = if active.contains(&id) { Fact::Busy } else { Fact::Idle(None) };
            self.apply_agent(&id, fact);
        }
        let root = self.root.clone();
        match (self.running, active.contains(&root)) {
            (_, true) => self.apply(&root, Fact::Busy),
            // A prompt that was only just accepted has not started a run yet.
            // `conclude` finds that out by reading the messages.
            (true, false) => self.apply(&root, Fact::Idle(None)),
            (false, false) => Next::Nothing,
        }
    }

    fn report_work(&mut self) {
        let mut work: Vec<Work> = self
            .agents
            .iter()
            .filter(|(_, agent)| agent.running)
            .map(|(id, agent)| {
                let waiting = self.asks.values().any(|(session, _)| session == id);
                Work {
                    id: id.clone(),
                    kind: WorkKind::Agent {
                        agent_id: id.clone(),
                        name: None,
                        role: agent.role.clone(),
                        model: agent.model.clone(),
                        effort: agent.effort.clone(),
                        context: agent.context,
                    },
                    title: agent.title.clone(),
                    detail: agent.detail.clone(),
                    status: if waiting { WorkStatus::Waiting } else { WorkStatus::Running },
                    started_at: agent.started,
                    background: agent.background,
                    can_stop: true,
                    can_background: self.can_background && !agent.background,
                    call_id: agent.call.clone(),
                    tokens: agent.tokens,
                    tool_uses: Some(agent.tools),
                }
            })
            .collect();
        work.sort_by(|a, b| (a.started_at, &a.id).cmp(&(b.started_at, &b.id)));
        if work != self.work {
            self.work.clone_from(&work);
            self.out.push(Event::Work(work));
        }
    }
}

/// The server saves text when it is complete, or a little behind. Keep ours
/// where it says more. Returns the texts that may have lost a piece.
fn keep_newer_text(ours: &Message, theirs: &mut Message, gap: bool) -> Vec<Id> {
    let Role::Assistant(Step { end: None, .. }) = &theirs.role else { return vec![] };
    let mut frozen = vec![];
    for part in &ours.parts {
        let (PartKind::Text(text) | PartKind::Reasoning(text)) = &part.kind else { continue };
        match theirs.parts.iter_mut().find(|known| known.id == part.id) {
            Some(Part { kind: PartKind::Text(saved) | PartKind::Reasoning(saved), .. }) => {
                if text.starts_with(saved.as_str()) || (!gap && saved.starts_with(text.as_str())) {
                    saved.clone_from(text);
                }
            }
            Some(_) => continue,
            None => theirs.parts.push(part.clone()),
        }
        if gap {
            frozen.push(part.id.clone());
        }
    }
    frozen
}
