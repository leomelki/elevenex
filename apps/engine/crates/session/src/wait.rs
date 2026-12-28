//! Waiting for other conversations.
//!
//! A wait compares states, it does not listen for signals: each conversation
//! has a mark for the last thing worth reporting, and a wait returns the ones
//! whose mark differs from what the caller has seen. So whatever happens
//! between two calls is found by the second.

use crate::{CompletionKind, Live, Outcome, Sessions, actor::Command, hub::Hub, ledger};
use base::{Error, Result, SessionId, TaskId, clip};
use harness::Ask;
use std::{collections::BTreeMap, sync::Arc, time::Duration};

/// Of a final reply. Read the conversation for more.
const REPLY_BYTES: usize = 8_000;
const TARGETS: usize = 16;
/// An agent that asks again this soon has not stopped waiting for anybody who
/// watches the other conversation.
const ASKS_AGAIN: Duration = Duration::from_secs(3);

#[derive(Clone, Debug)]
pub struct Wait {
    /// At most 16.
    pub sessions: Vec<SessionId>,
    /// `cursor` of the previous wait for any of them. Without one, something
    /// that is already over counts as news.
    pub after: Option<String>,
    pub limit: Duration,
}

/// What a wait found. Dropping the future that produces it cancels the wait;
/// nothing is counted as told then.
#[derive(Clone, Debug)]
pub struct Waited {
    /// Empty if nothing happened in time.
    pub happened: Vec<Happened>,
    pub cursor: String,
}

#[derive(Clone, Debug)]
pub struct Happened {
    pub session: SessionId,
    pub what: Happening,
}

#[derive(Clone, Debug)]
pub enum Happening {
    /// It is finished: no turn, queue or background work is left.
    Settled {
        /// `Done`, `Failed` or `Cancelled`.
        outcome: Outcome,
        /// Set when this was work the caller had assigned.
        assignment: Option<i64>,
        /// The final reply or why it failed, for assignments.
        reply: Option<String>,
        /// The transcript item of the reply.
        item: Option<String>,
        /// `reply` is only the beginning.
        cut: bool,
    },
    /// It cannot continue without an answer.
    Decision(Ask),
    /// Prompts are waiting for someone to resume its queue.
    Paused,
    /// It was archived or deleted.
    Gone,
}

type Marks = BTreeMap<i64, String>;

/// Holds back messages about these children: this call will tell of them.
struct Waiting<'a> {
    hub: &'a Arc<Hub>,
    caller: SessionId,
    children: &'a [SessionId],
    /// Those that were told that somebody waits.
    aware: Vec<(TaskId, SessionId)>,
}

impl<'a> Waiting<'a> {
    fn new(hub: &'a Arc<Hub>, caller: SessionId, children: &'a [SessionId]) -> Self {
        let mut waits = hub.waits.lock();
        for child in children {
            *waits.entry((caller, *child)).or_default() += 1;
        }
        Self { hub, caller, children, aware: Vec::new() }
    }

    /// Whoever watches these sees that somebody waits.
    fn tell(&mut self, aware: Vec<(TaskId, SessionId)>) {
        aware.iter().for_each(|(task, child)| self.hub.listed(*task, [*child]));
        self.aware = aware;
    }
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        {
            let mut waits = self.hub.waits.lock();
            for child in self.children {
                let key = (self.caller, *child);
                if let Some(count) = waits.get_mut(&key) {
                    *count -= 1;
                    if *count == 0 {
                        waits.remove(&key);
                    }
                }
            }
        }
        // What happened and was not returned is told by message after all.
        let (hub, caller) = (self.hub.clone(), self.caller);
        self.hub.life.spawn(async move { hub.tell(caller, Command::News).await });
        let (hub, aware) = (self.hub.clone(), std::mem::take(&mut self.aware));
        self.hub.life.spawn(async move {
            tokio::time::sleep(ASKS_AGAIN).await;
            aware.iter().for_each(|(task, child)| hub.listed(*task, [*child]));
        });
    }
}

impl Sessions {
    /// Wait until something happens in one of these conversations. `caller` is
    /// the conversation that asks, if one does: outcomes of its own
    /// assignments returned here are not sent to it again.
    pub async fn wait(&self, caller: Option<SessionId>, wait: Wait) -> Result<Waited> {
        let mut sessions = wait.sessions;
        sessions.sort_unstable();
        sessions.dedup();
        if sessions.is_empty() || sessions.len() > TARGETS {
            return Err(Error::invalid("Wait for 1 to 16 conversations."));
        }
        if caller.is_some_and(|caller| sessions.contains(&caller)) {
            return Err(
                Error::invalid("A conversation cannot wait for itself.").code("self-target")
            );
        }
        let mut marks: Marks = match &wait.after {
            Some(cursor) => {
                serde_json::from_str(cursor).map_err(|_| Error::invalid("Invalid wait cursor."))?
            }
            None => Marks::new(),
        };
        marks.retain(|id, _| sessions.iter().any(|session| session.get() == *id));
        let mut waiting = caller.map(|caller| Waiting::new(&self.0, caller, &sessions));
        // Kept for the whole wait, so that looking again costs little.
        let mut lives = Vec::new();
        for session in &sessions {
            lives.push(match self.watch(*session).await {
                Ok(live) => Some(live),
                Err(error) if error.kind() == base::Kind::NotFound => None,
                Err(error) => return Err(error),
            });
        }
        if let Some(waiting) = &mut waiting {
            let task = |live: &mut Option<Live>| Some(live.as_mut()?.snapshot().ok()?.task);
            let known = sessions.iter().zip(&mut lives);
            waiting.tell(known.filter_map(|(id, live)| Some((task(live)?, *id))).collect());
        }
        let deadline = tokio::time::Instant::now() + wait.limit;
        // Subscribed before looking, so nothing falls in between.
        let mut stirring = self.0.stirring();
        loop {
            stirring.borrow_and_update();
            let mut happened = Vec::new();
            for (session, live) in sessions.iter().zip(&mut lives) {
                self.look(caller, *session, live, &mut marks, &mut happened).await?;
            }
            let stirred = tokio::time::timeout_at(deadline, stirring.changed());
            if !happened.is_empty() || !matches!(stirred.await, Ok(Ok(()))) {
                let cursor = serde_json::to_string(&marks)?;
                return Ok(Waited { happened, cursor });
            }
        }
    }

    /// Whether `caller` does nothing but wait for this conversation just now.
    pub fn is_waiting(&self, caller: SessionId, id: SessionId) -> bool {
        self.0.waits.lock().contains_key(&(caller, id))
    }

    /// Add what is new about one conversation, and mark it as told.
    async fn look(
        &self,
        caller: Option<SessionId>,
        id: SessionId,
        live: &mut Option<Live>,
        marks: &mut Marks,
        happened: &mut Vec<Happened>,
    ) -> Result<()> {
        let mut report = |what| happened.push(Happened { session: id, what });
        let mut is_new = |mark: String| marks.insert(id.get(), mark.clone()) != Some(mark);
        let now = live.as_mut().and_then(|live| live.snapshot().ok());
        let Some(now) = now.filter(|now| !now.archived) else {
            if is_new("gone".into()) {
                report(Happening::Gone);
            }
            return Ok(());
        };
        if let Some(ask) = now.blocked_on() {
            if is_new(format!("ask {}", ask.id)) {
                if let Some(caller) = caller {
                    let ask = ask.id.clone();
                    let told = move |db: &store::Transaction<'_>| {
                        ledger::collect_ask(db, caller, id, &ask)
                    };
                    self.0.store.write(told).await?;
                }
                report(Happening::Decision(ask.clone()));
            }
            return Ok(());
        }
        let mut assignments = match caller {
            Some(caller) => self.assignments(id, Some(caller)).await?,
            None => vec![],
        };
        if let Some(caller) = caller
            && assignments.iter().any(owed)
        {
            // Read again where it is marked, so no message tells it as well.
            let told = self.0.store.write(move |db| collect(db, caller, id)).await?;
            for assignment in &told {
                is_new(format!("done {}", assignment.id));
                report(settled(assignment));
            }
            if !told.is_empty() {
                return Ok(());
            }
            assignments = self.assignments(id, Some(caller)).await?;
        }
        if now.unfinished() {
            return Ok(());
        }
        if now.paused && !now.queue.is_empty() {
            if is_new(format!("paused {}", now.queue.len())) {
                report(Happening::Paused);
            }
            return Ok(());
        }
        match (assignments.into_iter().next(), now.completion) {
            // Its background work ended a moment ago and may wake it up again.
            (Some(latest), _) if latest.outcome.is_none() => {}
            (Some(latest), _) => {
                if is_new(format!("done {}", latest.id)) {
                    report(settled(&latest));
                }
            }
            (None, Some(completion)) => {
                if is_new(format!("done at {}", completion.at.0)) {
                    let outcome = match completion.kind {
                        CompletionKind::Done => Outcome::Done,
                        CompletionKind::Failed => Outcome::Failed,
                        CompletionKind::Interrupted => Outcome::Cancelled,
                    };
                    report(Happening::Settled {
                        outcome,
                        assignment: None,
                        reply: None,
                        item: None,
                        cut: false,
                    });
                }
            }
            (None, None) => {}
        }
        Ok(())
    }
}

fn owed(assignment: &crate::Assignment) -> bool {
    assignment.outcome.is_some() && assignment.reported_at.is_none()
}

/// Outcomes the caller has not heard of, marked as heard. Oldest first.
fn collect(
    db: &store::Transaction<'_>,
    caller: SessionId,
    child: SessionId,
) -> store::Outcome<Vec<crate::Assignment>> {
    let mut told = ledger::assignments(db, child, Some(caller))?;
    told.retain(owed);
    told.reverse();
    for assignment in &told {
        ledger::collect(db, assignment.id)?;
    }
    Ok(told)
}

fn settled(assignment: &crate::Assignment) -> Happening {
    let reply = assignment.result.as_deref().map(|text| clip(text, REPLY_BYTES));
    Happening::Settled {
        outcome: assignment.outcome.unwrap_or(Outcome::Done),
        assignment: Some(assignment.id),
        reply: reply.map(|reply| reply.text.to_owned()),
        item: assignment.item.clone(),
        cut: reply.is_some_and(|reply| reply.cut),
    }
}
