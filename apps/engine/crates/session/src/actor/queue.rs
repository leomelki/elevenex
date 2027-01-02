//! Prompts that wait: accepting, ordering and choosing the next one.

use super::{
    Actor, Done,
    turn::{Sending, hand_over, outgoing},
};
use crate::{
    By, Mode, Origin, PromptState, Queued, Receipt, Rest,
    envelope::Outcome as Told,
    hub::closing,
    images::Images,
    ledger,
    prompt::{self, NewPrompt},
    reminder,
    view::blocks,
};
use base::{Error, Result, SessionId, TaskId, Topic};
use harness::SendError;
use std::sync::Arc;
use store::{OptionalExtension, Outcome, Transaction, params};
use tokio::time::Instant;

pub(super) struct Waiting {
    pub prompt: Arc<Queued>,
    /// It may join a running turn.
    pub joins: bool,
    /// A person wants it now, even though the queue is paused.
    pub now: bool,
    /// The turn with this number did not take it.
    pub alone: Option<u64>,
}

impl Waiting {
    pub fn new(prompt: Arc<Queued>) -> Self {
        Self { joins: prompt.mode != Mode::Queue, now: false, alone: None, prompt }
    }
}

impl Actor {
    /// Record a prompt. What happens to it next is decided by `advance`.
    pub(super) async fn accept_new(&mut self, new: NewPrompt) -> Result<Receipt> {
        let refusal = self.refusal(&new.queued).err();
        let prompt = Arc::new(new.queued.clone());
        let person = prompt.origin == Origin::Person;
        // With nothing else waiting, sending is resuming.
        let resumes = person && self.queue.is_empty() && self.facts.paused;
        let session = self.id;
        let earlier = self.hub.store.write(move |db| {
            if let Some(receipt) = new.earlier(db)? {
                return Ok((Some(receipt), None));
            }
            if let Some(refusal) = refusal {
                return Err(refusal.into());
            }
            new.insert(db, session)?;
            if resumes {
                save_pause(db, session, false)?;
            }
            let lead = if new.direction { supersede_plan(db, session, &new.queued)? } else { None };
            Ok((None, lead))
        });
        match earlier.await {
            Ok((None, lead)) => {
                if let Some(task) = lead {
                    self.hub.bus.publish(Topic::Lead(task));
                }
            }
            Ok((Some(receipt), _)) => {
                if matches!(receipt.state, PromptState::Accepted | PromptState::Cancelled) {
                    Images::discard(&prompt.images);
                }
                return Ok(receipt);
            }
            Err(error) => {
                Images::discard(&prompt.images);
                return Err(error);
            }
        }
        self.unsay().await;
        self.facts.paused &= !resumes;
        self.news |= resumes && self.facts.delegates;
        let now = person && prompt.mode != Mode::Queue && self.facts.paused;
        let id = prompt.id.clone();
        self.queue.push_back(Waiting { now, ..Waiting::new(prompt) });
        self.publisher.listed();
        Ok(Receipt { id, session, state: PromptState::Queued, item: None, error: None })
    }

    fn refusal(&self, prompt: &Queued) -> Result<()> {
        self.writable()?;
        let can = self.harness.info().can;
        if self.queue.len() >= self.hub.limits.queue {
            return Err(Error::conflict("Too many messages are waiting.").code("queue-full"));
        }
        if !prompt.images.is_empty() && !can.images {
            return Err(Error::invalid("This agent cannot look at images.").code("no-images"));
        }
        if prompt.mode == Mode::Steer {
            if !can.steer {
                return Err(Error::conflict("This agent cannot take messages while it works.")
                    .code("cannot-steer"));
            }
            if (self.turn.is_none() && self.sending.is_none()) || self.stop.is_some() {
                return Err(
                    Error::conflict("The agent is not working on anything.").code("no-turn")
                );
            }
        }
        Ok(())
    }

    /// Whether the conversation can take changes at all.
    pub(super) fn writable(&self) -> Result<()> {
        if self.facts.archived {
            return Err(Error::conflict("This conversation is archived.").code("archived"));
        }
        if self.held {
            return Err(closing());
        }
        if !self.hub.allows(self.facts.task, self.id) {
            return Err(Error::conflict(
                "This checkout is reserved. Hand it back or open its assigned conversation.",
            )
            .code("checkout-reserved"));
        }
        self.hub.check_task(self.facts.task)
    }

    // Choosing the next one.

    pub(super) async fn step_start(&mut self) -> bool {
        if self.steering.is_some() || self.given_until.is_some() || self.comparing.is_some() {
            return false;
        }
        let reminds = self.queue.iter().any(|waiting| reminder::is(&waiting.prompt));
        if reminds && self.news && self.collect_news().await {
            self.unsay().await;
        }
        let next = self.queue.iter().position(|waiting| waiting.now || !self.facts.paused);
        if let Some(waiting) = next.and_then(|at| self.queue.remove(at)) {
            self.error = None;
            self.reminded = reminder::is(&waiting.prompt).then(|| waiting.prompt.id.clone());
            self.sending = Some(Sending::new(waiting.prompt));
            self.publish();
            return true;
        }
        if self.news && !self.facts.paused && self.collect_news().await {
            return true;
        }
        if let Some(reminded) = self.rested.filter(|_| self.is_at_rest()) {
            self.rested = None;
            self.hub.rested(Rest { session: self.id, reminded });
        }
        false
    }

    pub(super) async fn step_steer(&mut self) -> bool {
        let able = self.harness.info().can.steer
            && self.agent.is_ready()
            && self.steering.is_none()
            && self.stop.is_none();
        if !able {
            return false;
        }
        // Agents wait their turn while a person has something to decide.
        let blocked = self.asks.iter().any(blocks);
        let next = self.queue.iter().position(|waiting| {
            waiting.joins
                && waiting.alone != Some(self.turns)
                && (waiting.now || !self.facts.paused)
                && (!blocked || waiting.prompt.origin == Origin::Person)
        });
        if let Some(waiting) = next.and_then(|at| self.queue.remove(at)) {
            self.steer(waiting.prompt).await;
            return true;
        }
        self.news && !self.facts.paused && !blocked && self.collect_news().await
    }

    async fn steer(&mut self, prompt: Arc<Queued>) {
        let Some(talk) = self.agent.talk().cloned() else { return };
        let id = prompt.id.clone();
        match self.hub.store.write(move |db| prompt::claim(db, &id)).await {
            Ok(true) => {}
            Ok(false) => return,
            Err(error) => return self.failed(prompt, error).await,
        }
        self.steering = Some(prompt.clone());
        let limit = self.hub.limits.send;
        self.calls.spawn(async move {
            let id = prompt.id.clone();
            let steer = async {
                let prompt = outgoing(&prompt).await.map_err(SendError::Refused)?;
                talk.steer(prompt).await
            };
            Done::Steered(id, hand_over(limit, steer).await)
        });
    }

    pub(super) async fn steered(&mut self, id: &str, result: Result<(), SendError>) {
        // Events may have proven it already.
        let Some(prompt) = self.steering.take_if(|prompt| *prompt.id == *id) else { return };
        match result {
            // Taken, and read once it shows up in the transcript.
            Ok(()) => {
                // The turn is about more than the reminder it began with.
                self.reminded = None;
                self.given.push((prompt, false));
                if self.turn.is_none() {
                    self.given_until = Some(Instant::now() + self.hub.limits.linger);
                }
            }
            Err(SendError::Refused(error)) => {
                // The turn may just have ended. Then it starts one.
                if error.has_code("no-turn") || prompt.mode != Mode::Steer {
                    self.take_back(prompt).await;
                } else {
                    self.failed(prompt, error).await;
                }
            }
            Err(SendError::Unknown(error)) => self.unconfirmed(prompt, error.message()).await,
        }
    }

    /// Turn what is known about delegated work into one message.
    async fn collect_news(&mut self) -> bool {
        self.news = false;
        let (session, id): (_, Arc<str>) = (self.id, base::uuid().into());
        let (except, guidance) = (self.hub.waited_for(session), self.hub.guidance.clone());
        let found = self.write(move |db| {
            let Some(news) = ledger::news(db, session, &except, &id)? else { return Ok(None) };
            let text = if news.note.is_some() {
                news.encode(&crate::Guidance::default())
            } else {
                news.encode(&guidance)
            };
            let new = NewPrompt::news(session, id, text)?;
            new.insert(db, session)?;
            Ok(Some(new.queued))
        });
        let Some(prompt) = found.await.flatten() else { return false };
        self.queue.push_front(Waiting::new(Arc::new(prompt)));
        // There may be more than fits one message.
        self.news = true;
        true
    }

    // What the engine says by itself.

    /// Say this if the conversation still rests and it was not said before.
    pub(super) async fn remind(&mut self, new: NewPrompt) -> Result<bool> {
        if !self.is_at_rest() {
            return Ok(false);
        }
        let (session, prompt) = (self.id, Arc::new(new.queued.clone()));
        let fresh = self.hub.store.write(move |db| {
            let fresh = !reminder::said(db, &new)?;
            if fresh {
                new.insert(db, session)?;
            }
            Ok(fresh)
        });
        if !fresh.await? {
            return Ok(false);
        }
        self.queue.push_back(Waiting::new(prompt));
        self.publisher.listed();
        Ok(true)
    }

    /// Take back a reminder that the agent does not have yet: there is something else to do
    /// now, or nothing may be done. It can still be said later. False if there was none.
    pub(super) async fn unsay(&mut self) -> bool {
        if self.sending.as_ref().is_some_and(|sending| reminder::is(&sending.prompt)) {
            self.recall().await;
        }
        let waiting = self.queue.iter().map(|waiting| &waiting.prompt);
        let ids: Vec<_> =
            waiting.filter(|prompt| reminder::is(prompt)).map(|prompt| prompt.id.clone()).collect();
        if ids.is_empty() {
            return false;
        }
        self.queue.retain(|waiting| !reminder::is(&waiting.prompt));
        self.publisher.listed();
        self.write(move |db| ids.iter().try_for_each(|id| reminder::unsay(db, id))).await;
        true
    }

    // What a person can do with the queue.

    /// Put a prompt back that has not been handed over. It goes first again.
    pub(super) async fn recall(&mut self) {
        if self.is_ours()
            && let Some(sending) = self.sending.take()
        {
            self.queue.push_front(Waiting::new(sending.prompt));
        }
    }

    pub(super) async fn discard(&mut self, id: &str) -> Result<()> {
        if self.sending.as_ref().is_some_and(|sending| *sending.prompt.id == *id) {
            self.recall().await;
        }
        let queued = self.queue.iter().map(|waiting| &waiting.prompt);
        let dead = self.undelivered.iter().map(|entry| &entry.prompt);
        let Some(prompt) = queued.chain(dead).find(|prompt| *prompt.id == *id) else {
            return Err(Error::conflict("This message was already sent.").code("already-sent"));
        };
        self.withdraw(vec![prompt.clone()], None).await?;
        self.queue.retain(|waiting| *waiting.prompt.id != *id);
        self.undelivered.retain(|entry| *entry.prompt.id != *id);
        self.settle_over().await;
        self.stopped();
        Ok(())
    }

    /// Withdraw everything that waits, on behalf of `by`.
    pub(super) async fn clear(&mut self, by: By) -> Result<()> {
        let all = self.queue.iter().map(|waiting| waiting.prompt.clone()).collect();
        let knows = match by {
            By::Person => None,
            By::Agent(session) => Some(session),
        };
        self.withdraw(all, knows).await?;
        self.queue.clear();
        Ok(())
    }

    async fn withdraw(
        &mut self,
        prompts: Vec<Arc<Queued>>,
        knows: Option<SessionId>,
    ) -> Result<()> {
        let session = self.id;
        let ids: Vec<_> = prompts.iter().map(|prompt| prompt.id.clone()).collect();
        let callers = self.hub.store.write(move |db| {
            let mut callers = Vec::new();
            for id in ids {
                prompt::discard(db, &id)?;
                let why = "The assignment was withdrawn before the agent received it.";
                callers.extend(ledger::refuse(db, session, &id, Told::Cancelled, why, knows)?);
            }
            Ok(callers)
        });
        let callers = callers.await?;
        for prompt in prompts {
            Images::discard(&prompt.images);
        }
        self.publisher.listed();
        self.tell_callers(Some(callers));
        Ok(())
    }

    pub(super) async fn retry(&mut self, id: &str, anyway: bool) -> Result<()> {
        self.writable()?;
        let Some(at) = self.undelivered.iter().position(|entry| *entry.prompt.id == *id) else {
            return Err(Error::not_found("This message is no longer here."));
        };
        if self.undelivered[at].state == PromptState::Unconfirmed && !anyway {
            return Err(Error::conflict(
                "The agent may have received this message. Check the conversation, then send it as a new one.",
            )
            .code("unconfirmed"));
        }
        let (session, key) = (self.id, self.undelivered[at].prompt.id.clone());
        self.hub
            .store
            .write(move |db| {
                prompt::requeue(db, &key)?;
                ledger::retry(db, session, &key)
            })
            .await?;
        let prompt = self.undelivered.remove(at).prompt;
        self.queue.push_front(Waiting { now: true, ..Waiting::new(prompt) });
        self.publisher.listed();
        Ok(())
    }

    /// Send this one next: into the running turn if the agent can take it, and
    /// otherwise as soon as that is over. Nothing is interrupted.
    pub(super) async fn promote(&mut self, id: &str) -> Result<()> {
        self.writable()?;
        let at = self.position(id)?;
        let mut ids: Vec<_> = self.queue.iter().map(|waiting| waiting.prompt.id.clone()).collect();
        ids[..=at].rotate_right(1);
        self.hub.store.write(move |db| prompt::order(db, &ids)).await?;
        if let Some(waiting) = self.queue.remove(at) {
            self.queue.push_front(Waiting { now: true, joins: true, alone: None, ..waiting });
        }
        Ok(())
    }

    /// `ids` has to name exactly what waits, so that nothing is lost when the
    /// queue moved on since the caller looked.
    pub(super) async fn reorder(&mut self, ids: &[Arc<str>]) -> Result<()> {
        let rank = |waiting: &Waiting| ids.iter().position(|id| *id == waiting.prompt.id);
        let mut seen: Vec<_> = self.queue.iter().filter_map(rank).collect();
        seen.sort_unstable();
        seen.dedup();
        if seen.len() != self.queue.len() || ids.len() != self.queue.len() {
            return Err(Error::conflict("The queue changed in the meantime.").code("stale-queue"));
        }
        let order = ids.to_vec();
        self.hub.store.write(move |db| prompt::order(db, &order)).await?;
        self.queue.make_contiguous().sort_by_key(rank);
        Ok(())
    }

    pub(super) async fn resume(&mut self) -> Result<()> {
        self.writable()?;
        if self.facts.paused {
            let session = self.id;
            self.hub.store.write(move |db| save_pause(db, session, false)).await?;
            self.facts.paused = false;
            self.news = self.facts.delegates;
            self.publisher.listed();
        }
        Ok(())
    }

    fn position(&self, id: &str) -> Result<usize> {
        self.queue
            .iter()
            .position(|waiting| *waiting.prompt.id == *id)
            .ok_or_else(|| Error::conflict("This message was already sent.").code("already-sent"))
    }
}

/// Advance the plan clock in the prompt transaction, including for sends from
/// another window. Text and attachments stay in the normal delivery journal.
fn supersede_plan(
    db: &Transaction<'_>,
    session: SessionId,
    prompt: &Queued,
) -> Outcome<Option<TaskId>> {
    let owner = db
        .prepare_cached("SELECT lead_id,lead_id=task_id FROM lead_member WHERE session_id=?1")?
        .query_row([session.get()], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, bool>(1)?)))
        .optional()?;
    let Some((task, is_lead)) = owner else {
        return Ok(None);
    };
    let changed = db.execute(
        "UPDATE lead SET revision=revision+1, plan=json_set(plan,'$.revision',revision+1,
            '$.direction',revision+1,'$.basis',revision+1,'$.undo',NULL)
         WHERE task_id=?1 AND NOT EXISTS (SELECT 1 FROM lead_action WHERE task_id=?1
             AND result IS NULL AND problem IS NULL)",
        [task],
    )?;
    if changed == 0 {
        return Err(Error::conflict(
            "A plan change is being applied. Your message has not been sent.",
        )
        .code("plan-busy")
        .into());
    }
    if is_lead {
        let text = crate::Envelope::decode(&prompt.text).text;
        prompt::track_reply(db, session, prompt, &text)?;
    }
    Ok(Some(TaskId::from_row(task)))
}

pub(super) fn save_pause(db: &Transaction<'_>, session: SessionId, paused: bool) -> Outcome<()> {
    db.prepare_cached("UPDATE session SET queue_paused = ?2 WHERE id = ?1")?
        .execute(params![session.get(), paused])?;
    Ok(())
}
