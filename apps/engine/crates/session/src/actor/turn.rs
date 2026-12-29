//! Turns: from handing over a prompt to settling what came of it.

use super::{
    Actor, Done, Reply, StopTarget, Then, completed, guarded,
    queue::{self, Waiting},
    within,
};
use crate::{
    By, Completion, CompletionKind, Origin, PromptState, Queued, Settings, TurnEnd, TurnRef,
    Undelivered, choice::UsedSettings, envelope::Outcome as Told, images::Images, ledger, prefs,
    prompt, title, view::blocks,
};
use base::{Error, Millis, Result, SessionId};
use harness::{
    Ask, AskKind, Conversation, Decision, Event, ItemId, Outcome, Prompt, SendError, UNRESTRICTED,
};
use std::{sync::Arc, time::Duration};
use store::{Transaction, params};
use tokio::time::{Instant, timeout};

/// How far the prompt that starts a turn has come.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd)]
pub(super) enum Stage {
    /// Waiting for the agent to run. Still ours.
    Agent,
    /// The observer looks at the checkout. Still ours.
    Observing,
    /// Recorded as pending and given to the agent.
    Handing,
    /// Accepted; its turn is about to begin.
    Taken,
}

pub(super) struct Sending {
    pub prompt: Arc<Queued>,
    pub stage: Stage,
    pub since: Millis,
    /// Processes started for it.
    pub starts: u8,
    /// Turns before it was handed over.
    turns: u64,
    item: Option<ItemId>,
}

impl Sending {
    pub fn new(prompt: Arc<Queued>) -> Self {
        let since = Millis::now();
        Self { prompt, stage: Stage::Agent, since, starts: 0, turns: 0, item: None }
    }
    /// Wait for the next process, which has seen nothing of it.
    pub fn again(self) -> Self {
        Self { stage: Stage::Agent, turns: 0, item: None, ..self }
    }
}

pub(super) struct Running {
    pub prompt: Option<Arc<str>>,
    pub item: Option<ItemId>,
    pub since: Millis,
    /// When the person's limit for one turn is reached.
    pub until: Option<Instant>,
    /// How observers know it. `None` if it began without a checkout.
    known: Option<TurnRef>,
}

/// A stop that was asked for and is not confirmed.
pub(super) struct Stop {
    by: By,
    pub until: Instant,
    pub waiting: Vec<Reply<()>>,
    /// Why, if it was not a person's or agent's choice.
    why: Option<String>,
}

impl Actor {
    pub(super) async fn event(&mut self, event: Option<Event>) {
        match event {
            // What a killed agent still had to say no longer counts.
            Some(event) if self.agent.is_killed() && !matches!(event, Event::Closed(_)) => {}
            Some(Event::Bound { native_id, state }) => self.bound(native_id, state).await,
            Some(Event::TurnStarted { prompt }) => self.turn_started(prompt).await,
            Some(Event::PromptSeen { prompt, item }) => self.prompt_seen(&prompt, item).await,
            Some(Event::Item(item)) => {
                let new = self.tail.item(item.clone());
                self.publisher.did(&item, new);
                return self.touch();
            }
            Some(Event::Append { id, text }) => {
                if !self.tail.append(&id, &text) {
                    tracing::warn!(session = %self.id, "text for an unknown item was dropped");
                }
                self.publisher.said(&id, &text);
                return self.touch();
            }
            Some(Event::Remove { id }) => {
                self.tail.remove(&id);
                return self.touch();
            }
            Some(Event::TurnEnded { outcome }) => self.turn_ended(outcome).await,
            Some(Event::Asked(ask)) => {
                match self.asks.iter_mut().find(|known| known.id == ask.id) {
                    Some(known) => *known = ask,
                    None => {
                        if self.full_auto() && matches!(ask.kind, AskKind::Permission { .. }) {
                            self.approve_once(ask.id.clone());
                        }
                        self.asks.push(ask);
                    }
                }
                self.note_blocked().await;
            }
            Some(Event::Withdrawn { id }) => {
                self.asks.retain(|ask| ask.id != id);
                self.note_blocked().await;
            }
            Some(Event::Work(work)) => {
                let finished = !self.work.is_empty() && work.is_empty() && self.turn.is_none();
                // The agent usually wakes up to report on it.
                self.settle_at = (finished && self.facts.delegated)
                    .then(|| Instant::now() + self.hub.limits.linger);
                self.work = work;
                return self.touch();
            }
            Some(Event::Context(usage)) => {
                self.hub.set_context(self.id, Some(usage));
                return self.touch();
            }
            Some(Event::Plan(usage)) => {
                self.hub.set_plan_usage(self.harness.info().id, Arc::new(usage));
                return self.touch();
            }
            Some(Event::ModelQuota(quota)) => {
                self.quota = Some(Arc::new(quota));
                return self.touch();
            }
            Some(Event::Settings(settings)) => self.agent_uses(settings).await,
            Some(Event::Catalog(catalog)) => self.catalog = Some(catalog),
            // A start that fails ends its events first and then says why.
            Some(Event::Closed(_)) | None if self.agent.is_starting() => self.agent.hush(),
            Some(Event::Closed(result)) => self.gone(result).await,
            None => {
                let error = Error::internal("The connection to the agent was lost.");
                self.gone(Err(error)).await;
            }
        }
        self.publish();
    }

    // Handing over.

    /// Move the prompt that is to start a turn along.
    pub(super) async fn step_sending(&mut self) -> bool {
        let Some(sending) = &mut self.sending else { return false };
        if sending.stage != Stage::Agent || self.change.is_some() {
            return false;
        }
        if self.agent.is_off() {
            sending.starts += 1;
            self.start_agent();
            return false;
        }
        let Some(cwd) = self.agent.cwd().filter(|_| self.agent.is_ready()).cloned() else {
            return false;
        };
        sending.stage = Stage::Observing;
        let (id, start) = (sending.prompt.id.clone(), sending.starts);
        // The ordinary review observer can invoke the repository's own Git
        // filters. Inbox captures candidates through its confined Git path.
        let Some(observer) = self.hub.observer.clone().filter(|_| self.facts.managed.is_none())
        else {
            self.observed(&id, start).await;
            return true;
        };
        let turn = TurnRef { session: self.id, task: self.facts.task, cwd, id: id.clone() };
        let limit = self.hub.limits.observe;
        self.chores.spawn(async move {
            let told = timeout(limit, guarded(async { observer.before(turn).await })).await;
            if !matches!(told, Ok(Ok(()))) {
                tracing::warn!("the checkout was not captured before a turn");
            }
            Done::Observed(id, start)
        });
        false
    }

    /// Record that the agent may have the prompt from now on, then give it.
    pub(super) async fn observed(&mut self, id: &str, start: u8) {
        let waiting =
            |s: &Sending| s.stage == Stage::Observing && *s.prompt.id == *id && s.starts == start;
        let Some(sending) = self.sending.as_mut().filter(|sending| waiting(sending)) else {
            return;
        };
        let Some(talk) = self.agent.talk().cloned() else {
            // It exited meanwhile. Start it again.
            sending.stage = Stage::Agent;
            return;
        };
        let prompt = sending.prompt.clone();
        let (session, key, now) = (self.id, prompt.id.clone(), sending.since.0);
        let (task, access) = (self.facts.task, self.facts.managed);
        let claimed = self.hub.store.write(move |db| {
            crate::managed::guard(db, session, task, access, Some(&key))?;
            if !prompt::claim(db, &key)? {
                return Ok(false);
            }
            db.prepare_cached("UPDATE session SET running_since = ?2 WHERE id = ?1")?
                .execute([session.get(), now])?;
            Ok(true)
        });
        match claimed.await {
            Ok(true) => {}
            Ok(false) => {
                self.sending = None;
                return tracing::error!(session = %self.id, "a queued prompt was settled elsewhere");
            }
            Err(error) => {
                self.sending = None;
                return self.failed(prompt, error).await;
            }
        }
        if let Some(sending) = &mut self.sending {
            sending.stage = Stage::Handing;
            sending.turns = self.turns;
        }
        let limit = self.hub.limits.send;
        self.calls.spawn(async move {
            let id = prompt.id.clone();
            let send = async {
                let prompt = outgoing(&prompt).await.map_err(SendError::Refused)?;
                talk.send(prompt).await
            };
            Done::Sent(id, hand_over(limit, send).await)
        });
    }

    pub(super) async fn sent(&mut self, id: &str, result: Result<(), SendError>) {
        // Events may have proven it already.
        let asked = |s: &mut Sending| s.stage == Stage::Handing && *s.prompt.id == *id;
        let Some(mut sending) = self.sending.take_if(asked) else { return };
        match result {
            Ok(()) => {
                self.accepted(&sending.prompt, None).await;
                if self.turns > sending.turns {
                    // Its turn began, or was even over, before this answer.
                    self.given.push((sending.prompt, true));
                    return;
                }
                sending.stage = Stage::Taken;
                self.sending = Some(sending);
            }
            // The agent began a turn by itself in the meantime.
            Err(SendError::Refused(_)) if self.turn.is_some() => {
                self.take_back(sending.prompt).await
            }
            Err(SendError::Refused(error)) => {
                self.failed(sending.prompt, error).await;
                self.stopped();
            }
            Err(SendError::Unknown(error)) => {
                self.unconfirmed(sending.prompt, error.message()).await;
                self.stopped();
            }
        }
    }

    /// The agent refused it for now. It waits again, ahead of the others.
    pub(super) async fn take_back(&mut self, prompt: Arc<Queued>) {
        let id = prompt.id.clone();
        self.write(move |db| prompt::unclaim(db, &id)).await;
        self.queue.push_front(Waiting { alone: Some(self.turns), ..Waiting::new(prompt) });
    }

    // Evidence.

    /// The agent has the prompt.
    pub(super) async fn accepted(&mut self, prompt: &Arc<Queued>, item: Option<&ItemId>) {
        let (id, session) = (prompt.id.clone(), self.id);
        let item = item.map(|item| item.to_string());
        self.write(move |db| {
            prompt::accept(db, &id, item.as_deref())?;
            ledger::begin(db, session, &id)?;
            started(db, session)
        })
        .await;
        self.undelivered.retain(|undelivered| undelivered.prompt.id != prompt.id);
        Images::discard(&prompt.images);
        if !std::mem::replace(&mut self.facts.started, true) {
            self.publisher.listed();
        }
        if self.facts.managed.is_some() {
            // Inbox supplies the actual title and an explicit model. Neither
            // should change the user's next ordinary session.
            return;
        }
        if prompt.origin == Origin::Person {
            let Settings { selection, permission_mode, .. } = self.facts.settings.clone();
            self.hub.remember(self.harness.info().id, UsedSettings { selection, permission_mode });
        }
        if !std::mem::replace(&mut self.facts.named, true) {
            title::begin(&self.hub, self.id, self.harness.clone(), &prompt.text, self.agent.cwd());
        }
    }

    /// The agent definitely does not have it.
    pub(super) async fn failed(&mut self, prompt: Arc<Queued>, error: Error) {
        tracing::warn!(session = %self.id, ?error, "a prompt was not sent");
        let reason: Arc<str> = error.message().into();
        self.error = Some(reason.clone());
        self.facts.paused |= !self.queue.is_empty();
        let (session, paused, idle) = (self.id, self.facts.paused, self.turn.is_none());
        let (id, why, news) = (prompt.id.clone(), reason.clone(), prompt.origin == Origin::Engine);
        let managed = self.facts.managed.is_some();
        let callers = self
            .write(move |db| {
                prompt::fail(db, &id, PromptState::Failed, &why)?;
                rest(db, session, paused, idle)?;
                if managed {
                    prompt::discard(db, &id)?;
                    return Ok(vec![]);
                }
                if news {
                    ledger::give_back(db, session, &id)?;
                }
                ledger::refuse(db, session, &id, Told::Failed, &why, None)
            })
            .await;
        if self.facts.managed.is_some() {
            self.close_agent();
            crate::inbox::ended(&self.hub, session, &prompt.id, None, Some(&reason)).await;
        } else if news {
            // Owed again, and offered at the end of the next turn. Trying now
            // would fail the same way.
            self.news = false;
        } else {
            self.undelivered.push(Undelivered { prompt, state: PromptState::Failed, reason });
        }
        self.tell_callers(callers);
    }

    /// Nobody can tell whether the agent has it, so it is never sent again.
    pub(super) async fn unconfirmed(&mut self, prompt: Arc<Queued>, reason: &str) {
        let reason: Arc<str> = reason.into();
        self.error = Some(reason.clone());
        self.facts.started = true;
        self.facts.paused |= !self.queue.is_empty();
        let (session, paused, idle) = (self.id, self.facts.paused, self.turn.is_none());
        let (id, why) = (prompt.id.clone(), reason.clone());
        let managed = self.facts.managed.is_some();
        let callers = self
            .write(move |db| {
                prompt::fail(db, &id, PromptState::Unconfirmed, &why)?;
                rest(db, session, paused, idle)?;
                started(db, session)?;
                if managed {
                    prompt::discard(db, &id)?;
                    return Ok(vec![]);
                }
                ledger::refuse(db, session, &id, Told::Failed, &why, None)
            })
            .await;
        if self.facts.managed.is_some() {
            self.close_agent();
            crate::inbox::uncertain(&self.hub, session, &prompt.id, &reason).await;
        } else {
            self.undelivered.push(Undelivered { prompt, state: PromptState::Unconfirmed, reason });
        }
        self.publisher.listed();
        self.tell_callers(callers);
    }

    /// Find a prompt the agent names, wherever it is on its way. True if it
    /// was accepted before.
    fn known(&mut self, id: &str) -> Option<(Arc<Queued>, bool)> {
        let handed = |s: &mut Sending| *s.prompt.id == *id && s.stage >= Stage::Handing;
        if let Some(sending) = self.sending.take_if(handed) {
            return Some((sending.prompt, sending.stage == Stage::Taken));
        }
        if let Some(prompt) = self.steering.take_if(|prompt| *prompt.id == *id) {
            return Some((prompt, false));
        }
        if let Some(at) = self.given.iter().position(|(prompt, _)| *prompt.id == *id) {
            return Some(self.given.remove(at));
        }
        let doubtful = self.undelivered.iter().find(|undelivered| *undelivered.prompt.id == *id)?;
        (doubtful.state == PromptState::Unconfirmed).then(|| (doubtful.prompt.clone(), false))
    }

    async fn prompt_seen(&mut self, id: &Arc<str>, item: ItemId) {
        self.tail.prompt(id, &item);
        if let Some(turn) = self.turn.as_mut().filter(|turn| turn.prompt.as_ref() == Some(id)) {
            turn.item.get_or_insert_with(|| item.clone());
        }
        if let Some(sending) = self.sending.as_mut().filter(|sending| sending.prompt.id == *id) {
            // Seen before its turn was announced.
            sending.item = Some(item.clone());
            sending.stage = Stage::Taken;
            let prompt = sending.prompt.clone();
            self.accepted(&prompt, Some(&item)).await;
        } else if let Some((prompt, _)) = self.known(id) {
            self.accepted(&prompt, Some(&item)).await;
        }
        if self.given.iter().all(|(_, accepted)| *accepted) {
            self.given_until = None;
        }
    }

    /// Prompts that joined a turn which is over, without proof that the agent
    /// read them.
    pub(super) async fn give_up_on_given(&mut self, why: &str) {
        self.given_until = None;
        for (prompt, accepted) in std::mem::take(&mut self.given) {
            if !accepted {
                self.unconfirmed(prompt, why).await;
            }
        }
    }

    // Turns.

    pub(super) async fn turn_started(&mut self, prompt: Option<Arc<str>>) {
        let item = self.sending.as_ref().and_then(|sending| sending.item.clone());
        let ours = prompt.and_then(|id| self.known(&id));
        if self.facts.managed.is_some() && ours.is_none() {
            // A provider wake-up has no dispatch id or current grant.
            self.close_agent();
            return;
        }
        if let Some((prompt, accepted)) = &ours {
            if !accepted {
                self.accepted(prompt, None).await;
            }
            if item.is_none() {
                self.given.push((prompt.clone(), true));
            }
        } else {
            // The agent was quicker with a turn of its own. Ours joins or waits.
            self.recall().await;
        }
        let prompt = ours.map(|(prompt, _)| prompt.id.clone());
        if let Some(turn) = &mut self.turn {
            // It went on with our prompt without ending the turn.
            turn.prompt = turn.prompt.take().or(prompt);
            return;
        }
        self.turns += 1;
        self.tail.begin_turn();
        self.publisher.new_turn();
        self.error = None;
        self.settle_at = None;
        let (session, now) = (self.id, Millis::now());
        let limit = self
            .write(move |db| {
                db.prepare_cached(
                    "UPDATE session SET running_since = coalesce(running_since, ?2) WHERE id = ?1",
                )?
                .execute([session.get(), now.0])?;
                prefs::turn_limit(db)
            })
            .await;
        if self.facts.managed.is_some()
            && let Some(prompt) = &prompt
        {
            crate::inbox::started(&self.hub, session, prompt).await;
        }
        let known = self.agent.cwd().filter(|_| self.facts.managed.is_none()).map(|cwd| TurnRef {
            session: self.id,
            task: self.facts.task,
            cwd: cwd.clone(),
            id: prompt.clone().unwrap_or_else(|| base::uuid().into()),
        });
        if let (None, Some(observer), Some(turn)) = (&prompt, &self.hub.observer, &known) {
            let (observer, turn, limit) = (observer.clone(), turn.clone(), self.hub.limits.observe);
            self.chores.spawn(async move {
                drop(timeout(limit, guarded(async { observer.before(turn).await })).await);
                Done::Nothing
            });
        }
        let until = limit.flatten().map(|limit| Instant::now() + limit);
        self.turn = Some(Running { prompt, item, since: now, until, known });
        if self.stop.is_some() {
            self.call_stop();
        }
    }

    pub(super) async fn turn_ended(&mut self, outcome: Outcome) {
        if self.turn.is_none() {
            // Over before it was announced. Without a prompt there was no turn.
            let taken = self.sending.as_ref().filter(|sending| sending.stage == Stage::Taken);
            let Some(prompt) = taken.map(|sending| sending.prompt.id.clone()) else { return };
            Box::pin(self.turn_started(Some(prompt))).await;
        }
        let Some(turn) = self.turn.take() else { return };
        self.tail.end_turn();
        let stop = self.stop.take();
        let outcome = match stop.as_ref().and_then(|stop| stop.why.clone()) {
            Some(message) if outcome == Outcome::Interrupted => Outcome::Failed { message },
            _ => outcome,
        };
        let by = stop.as_ref().map(|stop| stop.by);
        let kind = match &outcome {
            Outcome::Done => CompletionKind::Done,
            Outcome::Interrupted => CompletionKind::Interrupted,
            Outcome::Failed { message } => {
                self.error = Some(message.as_str().into());
                self.facts.paused |= !self.queue.is_empty();
                CompletionKind::Failed
            }
        };
        let completion = Completion {
            at: completed(self.facts.completion),
            kind,
            // Whoever stopped it knows. A shutdown is news to everyone.
            seen: kind == CompletionKind::Interrupted
                && (by.is_some()
                    || self.leaving.as_ref().is_some_and(|leaving| leaving.then != Then::Gone)),
        };
        self.facts.completion = Some(completion);
        self.publisher.listed();
        let managed = self.facts.managed.is_some();
        let reply = (!managed)
            .then(|| self.tail.reply())
            .flatten()
            .map(|(item, text)| (item.to_string(), text));
        let answer =
            (managed && outcome == Outcome::Done).then(|| self.tail.final_answer()).flatten();
        let (session, paused, busy) = (self.id, self.facts.paused, !self.work.is_empty());
        let ended = outcome.clone();
        let delivery = turn.prompt.clone();
        let saved = self
            .write(move |db| {
                rest(db, session, paused, true)?;
                let mut completion = completion;
                if managed && !crate::inbox::personal_turn(db, session, delivery.as_deref())? {
                    completion.seen = true;
                }
                complete(db, session, completion, &ended)?;
                if managed {
                    // This turn serves exactly one delivery, never the set
                    // of outstanding legacy delegations for the session.
                    return Ok((vec![], completion));
                }
                let callers = match ended {
                    // Background work will wake the agent; that is not the end.
                    Outcome::Done if busy => {
                        reply.iter().try_for_each(|reply| ledger::note(db, session, reply))?;
                        Ok(vec![])
                    }
                    Outcome::Done => ledger::settle(db, session, Told::Done, reply.as_ref(), None),
                    outcome => settle_unfinished(db, session, &outcome, by),
                }?;
                Ok((callers, completion))
            })
            .await;
        let callers = saved.map(|(callers, completion)| {
            self.facts.completion = Some(completion);
            callers
        });
        if managed {
            self.close_agent();
            if let Some(prompt) = &turn.prompt {
                let error = match &outcome {
                    Outcome::Done => None,
                    Outcome::Interrupted => Some("The Inbox turn was interrupted."),
                    Outcome::Failed { message } => Some(message.as_str()),
                };
                crate::inbox::ended(&self.hub, session, prompt, answer.as_deref(), error).await;
            }
        }
        // What was accepted needs no more proof. What joined it might still be
        // read, for example as the start of another turn.
        self.given.retain(|(_, accepted)| !accepted);
        self.given_until =
            (!self.given.is_empty()).then(|| Instant::now() + self.hub.limits.linger);
        self.compare(turn, outcome, completion.at);
        self.news |= self.facts.delegates;
        self.tell_callers(callers);
        for reply in stop.into_iter().flat_map(|stop| stop.waiting) {
            self.answer(reply, Ok(()));
        }
    }

    /// Let the observer look at what the turn did.
    fn compare(&mut self, turn: Running, outcome: Outcome, at: Millis) {
        let (Some(observer), Some(known)) = (self.hub.observer.clone(), turn.known) else { return };
        let (number, limits) = (self.turns, &self.hub.limits);
        let limit = limits.observe_after;
        self.comparing = Some((number, Instant::now() + limits.observe));
        let end = TurnEnd { outcome, item: turn.item.or_else(|| self.tail.first()), at };
        self.chores.spawn(async move {
            let told = timeout(limit, guarded(async { observer.after(known, end).await })).await;
            if !matches!(told, Ok(Ok(()))) {
                tracing::warn!("the changes of a turn were not captured");
            }
            Done::Compared(number)
        });
    }

    /// Background work ended and the agent did not wake up for it.
    pub(super) async fn settle_delegated(&mut self) {
        self.settle_at = None;
        let session = self.id;
        let callers =
            self.write(move |db| ledger::settle(db, session, Told::Done, None, None)).await;
        self.tell_callers(callers);
    }

    /// Background work ended with the process.
    pub(super) async fn settle_lost(&mut self, outcome: &Outcome) {
        self.settle_at = None;
        let (session, outcome) = (self.id, outcome.clone());
        let callers = self.write(move |db| settle_unfinished(db, session, &outcome, None)).await;
        self.tell_callers(callers);
    }

    // Stopping.

    pub(super) async fn interrupt(&mut self, by: By, target: StopTarget, reply: Reply<()>) {
        let active = self.turn.is_some() || self.sending.is_some();
        let managed = self.facts.managed.is_some();
        if let StopTarget::Delivery(id) = &target {
            if !managed {
                return self.answer(reply, Err(crate::managed::locked()));
            }
            let running = self.turn.as_ref().and_then(|turn| turn.prompt.as_ref());
            let sending = self.sending.as_ref().map(|sending| &sending.prompt.id);
            if running != Some(id) && sending != Some(id) {
                // The old delivery may still be waiting behind another one.
                // Neither a late interrupt nor its retry may touch the new one.
                let result = if self.queue.iter().any(|waiting| waiting.prompt.id == *id) {
                    self.discard(id).await
                } else {
                    Ok(())
                };
                return self.answer(reply, result);
            }
        }
        if managed {
            crate::token::revoke(&self.hub, self.id);
        }
        self.recall().await;
        let withdrawn = match &target {
            StopTarget::Delivery(id)
                if self.queue.iter().any(|waiting| waiting.prompt.id == *id) =>
            {
                self.discard(id).await
            }
            StopTarget::Delivery(_) => Ok(()),
            StopTarget::Current if !managed => Ok(()),
            StopTarget::Current | StopTarget::All => self.clear(by).await,
        };
        if let Err(error) = withdrawn {
            self.pause(true).await;
            return self.answer(reply, Err(error));
        }
        if active && (!matches!(target, StopTarget::Delivery(_)) || self.queue.is_empty()) {
            // A person who stops wants quiet. An agent goes on to say what next.
            self.pause(by == By::Person || !self.queue.is_empty()).await;
        }
        if self.turn.is_none() && self.sending.is_none() {
            if managed {
                let starting = self.agent.is_starting();
                self.close_agent();
                if starting {
                    // A completed startup may already be queued. It must not
                    // be mistaken for the next authorized delivery's process.
                    self.calls.shutdown().await;
                }
            }
            return self.answer(reply, Ok(()));
        }
        let now = Instant::now();
        match &mut self.stop {
            Some(stop) => {
                stop.waiting.push(reply);
                if stop.until <= now {
                    stop.until = now + self.hub.limits.interrupt;
                    self.kill("The agent did not stop when asked.").await;
                }
            }
            None => self.begin_stop(by, None, vec![reply]),
        }
    }

    fn begin_stop(&mut self, by: By, why: Option<String>, waiting: Vec<Reply<()>>) {
        let until = Instant::now() + self.hub.limits.interrupt;
        self.stop = Some(Stop { by, until, waiting, why });
        // Before its turn is announced the agent has nothing to interrupt.
        if self.turn.is_some() {
            self.call_stop();
        }
    }

    fn call_stop(&mut self) {
        if let Some(talk) = self.agent.talk().cloned() {
            let (turn, limit) = (self.turns, self.hub.limits.interrupt);
            self.calls.spawn(async move {
                // TurnEnded can precede this answer. Only a timely refusal
                // for this turn matters, the actor owns the stop deadline.
                let call = guarded(async { talk.interrupt().await });
                match timeout(limit, call).await {
                    Ok(result) => Done::Stopped(turn, result.flatten()),
                    Err(_) => Done::Nothing,
                }
            });
        }
    }

    /// Only the end of the turn confirms a stop; a refusal is reported at once.
    pub(super) fn stop_answered(&mut self, result: Result<()>) {
        if result.is_err() && self.facts.managed.is_some() && self.stop.is_some() {
            // A revoked grant cannot continue on a provider refusal. Closing
            // the conversation also terminates detached work.
            self.close_agent();
            return;
        }
        if let Err(error) = result
            && self.turn.is_some()
            && let Some(stop) = self.stop.take_if(|stop| stop.why.is_none())
        {
            for reply in stop.waiting {
                self.answer(reply, Err(error.duplicate()));
            }
        }
    }

    pub(super) fn stop_deadline(&self) -> Option<Instant> {
        let stop = self.stop.as_ref()?;
        // A time limit has no caller waiting to ask a second time.
        (!stop.waiting.is_empty() || (stop.why.is_some() && self.agent.is_ready()))
            .then_some(stop.until)
    }

    pub(super) async fn stop_overdue(&mut self) {
        if self.stop.as_ref().is_some_and(|stop| stop.why.is_some()) && self.agent.is_ready() {
            return self.kill("The agent exceeded the turn limit and did not stop.").await;
        }
        let waiting = self.stop.as_mut().map(|stop| std::mem::take(&mut stop.waiting));
        for reply in waiting.into_iter().flatten() {
            let error = Error::timeout("The agent is still stopping. Stop again to end it.");
            self.answer(reply, Err(error.code("still-stopping")));
        }
    }

    /// Nothing runs any more, so whoever asked for a stop has it.
    pub(super) fn stopped(&mut self) {
        if self.turn.is_none() && self.sending.is_none() {
            for reply in self.stop.take().into_iter().flat_map(|stop| stop.waiting) {
                self.answer(reply, Ok(()));
            }
        }
    }

    pub(super) async fn turn_overdue(&mut self) {
        if let Some(turn) = &mut self.turn {
            turn.until = None;
            let why = "The time limit for one turn was reached. Send a message to continue.";
            self.pause(!self.queue.is_empty()).await;
            if let Some(stop) = &mut self.stop {
                stop.why = Some(why.to_owned());
            } else {
                self.begin_stop(By::Person, Some(why.to_owned()), vec![]);
            }
        }
    }

    // Decisions.

    fn full_auto(&self) -> bool {
        let settings = &self.facts.settings;
        self.facts.managed.is_none()
            && matches!(self.harness.info().id, "codex" | "claude")
            && settings.permission_mode.as_deref() == Some(UNRESTRICTED)
            && !settings.plan
            && self.agent.is_ready()
            && !self.change.as_ref().is_some_and(|change| change.changes_modes)
            && !self
                .changes
                .iter()
                .any(|(change, _, _)| change.plan.is_some() || change.permission_mode.is_some())
            && self.stop.is_none()
            && !self.held
    }

    /// A live mode change does not answer requests already on the provider's
    /// pipe. Only tool use is covered, never a plan, confirmation or question.
    pub(super) async fn approve_permissions(&mut self) {
        if self.asks.is_empty() || !self.full_auto() {
            return;
        }
        let pending: Vec<_> = self
            .asks
            .iter()
            .filter(|ask| matches!(ask.kind, AskKind::Permission { .. }))
            .map(|ask| ask.id.clone())
            .collect();
        for id in pending {
            self.approve_once(id);
        }
        self.note_blocked().await;
    }

    fn approve_once(&mut self, id: Arc<str>) {
        if !self.answering.contains_key(&id)
            && let Some(talk) = self.agent.talk().cloned()
        {
            self.send_decision(talk, id, Decision::Approve { always: false }, None);
        }
    }

    /// Keep a request until delivery succeeds. If it fails, leave it for the
    /// person without flashing an approval card on the successful path.
    pub(super) fn visible_asks(&self) -> impl Iterator<Item = &Ask> {
        self.asks.iter().filter(|ask| !matches!(self.answering.get(&ask.id), Some(None)))
    }

    pub(super) fn decide(&mut self, id: Arc<str>, decision: Decision, reply: Reply<()>) {
        let talk = match self.answerable(&id, &decision) {
            Ok(talk) => talk,
            Err(error) => return self.answer(reply, Err(error)),
        };
        self.send_decision(talk, id, decision, Some(reply));
    }

    fn send_decision(
        &mut self,
        talk: Arc<dyn Conversation>,
        id: Arc<str>,
        decision: Decision,
        reply: Option<Reply<()>>,
    ) {
        self.answering.insert(id.clone(), reply);
        let limit = self.hub.limits.send;
        self.calls.spawn(async move {
            let call = guarded(async { talk.decide(id.clone(), decision).await });
            let result = within(limit, call).await;
            Done::Decided(id, result)
        });
    }

    fn answerable(&self, id: &Arc<str>, decision: &Decision) -> Result<Arc<dyn Conversation>> {
        let ask = self.asks.iter().find(|ask| ask.id == *id).ok_or_else(decided_already)?;
        let talk = self.agent.talk().cloned().ok_or_else(decided_already)?;
        if self.answering.contains_key(id) {
            return Err(
                Error::conflict("This is being answered already.").code("already-answering")
            );
        }
        if !fits(&ask.kind, decision) {
            return Err(Error::invalid("This question cannot be answered that way."));
        }
        Ok(talk)
    }

    pub(super) async fn decided(&mut self, id: &Arc<str>, result: Result<()>) {
        let Some(reply) = self.answering.remove(id) else { return };
        let pending = self.asks.iter().any(|ask| ask.id == *id);
        let answer = match result {
            Ok(()) => {
                self.asks.retain(|ask| ask.id != *id);
                self.note_blocked().await;
                Ok(())
            }
            Err(_) if !pending => Err(decided_already()),
            Err(error) => {
                if reply.is_none() {
                    tracing::warn!(session = %self.id, ?error, "could not approve tool use");
                    self.note_blocked().await;
                }
                Err(error)
            }
        };
        if let Some(reply) = reply {
            self.answer(reply, answer);
        }
    }

    /// Tell delegators that this conversation waits for a decision, once each.
    pub(super) async fn note_blocked(&mut self) {
        let ask = self.visible_asks().find(|ask| blocks(ask)).map(|ask| ask.id.clone());
        if ask == self.blocked_on {
            return;
        }
        self.blocked_on.clone_from(&ask);
        self.hub.stir();
        if !self.facts.delegated {
            return;
        }
        let session = self.id;
        let callers = self.write(move |db| ledger::block(db, session, ask.as_deref())).await;
        self.tell_callers(callers);
    }

    pub(super) async fn pause(&mut self, paused: bool) {
        if paused && !self.facts.paused {
            self.facts.paused = true;
            let session = self.id;
            self.write(move |db| queue::save_pause(db, session, true)).await;
        }
    }
}

fn decided_already() -> Error {
    Error::conflict("This question is no longer waiting for an answer.").code("decision-gone")
}

fn fits(kind: &AskKind, decision: &Decision) -> bool {
    match (kind, decision) {
        (_, Decision::Decline | Decision::Deny { .. }) => true,
        (AskKind::Permission { can_always, .. }, Decision::Approve { always }) => {
            *can_always || !always
        }
        (AskKind::Plan { .. } | AskKind::Confirm { .. } | AskKind::Link { .. }, decision) => {
            *decision == Decision::Approve { always: false }
        }
        (AskKind::Questions { questions, .. }, Decision::Answers(answers)) => {
            answers.iter().all(|answer| questions.iter().any(|q| q.id == answer.question))
        }
        _ => false,
    }
}

/// Time out the call itself. A later explicit retry reuses this prompt id and
/// must never receive the first attempt's answer.
pub(super) async fn hand_over(
    limit: Duration,
    call: impl Future<Output = Result<(), SendError>>,
) -> Result<(), SendError> {
    match timeout(limit, guarded(call)).await {
        Ok(Ok(result)) => result,
        Ok(Err(panic)) => Err(SendError::Unknown(panic)),
        Err(_) => {
            Err(SendError::Unknown(Error::timeout("The agent did not confirm this message.")))
        }
    }
}

pub(super) async fn outgoing(prompt: &Queued) -> Result<Prompt> {
    Ok(Prompt {
        id: prompt.id.clone(),
        text: prompt.text.to_string(),
        images: Images::load(prompt.images.clone()).await?,
    })
}

fn started(db: &Transaction<'_>, session: SessionId) -> store::Outcome<()> {
    db.prepare_cached("UPDATE session SET started_at = ?2 WHERE id = ?1 AND started_at IS NULL")?
        .execute([session.get(), Millis::now().0])?;
    Ok(())
}

/// No turn runs, unless `idle` is false because another one does.
fn rest(db: &Transaction<'_>, session: SessionId, paused: bool, idle: bool) -> store::Outcome<()> {
    db.prepare_cached(
        "UPDATE session SET queue_paused = ?2,
                running_since = CASE WHEN ?3 THEN NULL ELSE running_since END WHERE id = ?1",
    )?
    .execute(params![session.get(), paused, idle])?;
    Ok(())
}

fn complete(
    db: &Transaction<'_>,
    session: SessionId,
    completion: Completion,
    outcome: &Outcome,
) -> store::Outcome<()> {
    let error = match outcome {
        Outcome::Failed { message } => Some(message.as_str()),
        _ => None,
    };
    db.prepare_cached(
        "UPDATE session SET completed_at = ?2, completed_kind = ?3, completed_error = ?5, updated_at = ?2,
                seen_at = CASE WHEN ?4 THEN ?2 ELSE seen_at END WHERE id = ?1",
    )?
    .execute(params![
        session.get(),
        completion.at.0,
        completion.kind.as_str(),
        completion.seen,
        error
    ])?;
    Ok(())
}

fn settle_unfinished(
    db: &Transaction<'_>,
    session: SessionId,
    outcome: &Outcome,
    by: Option<By>,
) -> store::Outcome<Vec<SessionId>> {
    let knows = match by {
        Some(By::Agent(caller)) => Some(caller),
        _ => None,
    };
    match outcome {
        Outcome::Failed { message } => {
            let why = (String::new(), message.clone());
            ledger::settle(db, session, Told::Failed, Some(&why), knows)
        }
        _ => ledger::settle(db, session, Told::Cancelled, None, knows),
    }
}
