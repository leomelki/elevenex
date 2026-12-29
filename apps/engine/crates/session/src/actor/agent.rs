//! The agent's process: started when a prompt needs it, closed when idle.

use super::{Actor, Called, Done, Reply, guarded, turn::Stage, within};
use crate::{Place, Settings, token};
use base::{Error, Result, SessionId, Topic};
use harness::{
    Conversation, Event, Events, Harness, Json, Launch, ManagedAccess, Mcp, Outcome, Saved,
};
use std::{path::PathBuf, sync::Arc, time::Duration};
use store::params;
use tokio::{
    sync::mpsc,
    time::{Instant, timeout, timeout_at},
};

/// How long a killed process may take to disappear.
const DEATH: Duration = Duration::from_secs(2);
/// Reading all of a long conversation takes a second or two.
const HISTORY: Duration = Duration::from_secs(60);
/// How long calls may take to fail once their process is gone.
const ECHO: Duration = Duration::from_millis(500);

pub(super) enum Agent {
    Off,
    Starting {
        /// `None` while the checkout is looked up.
        events: Option<mpsc::Receiver<Event>>,
        cwd: PathBuf,
        /// What it is started with. Later changes are applied once it runs.
        with: Settings,
    },
    Ready {
        talk: Arc<dyn Conversation>,
        events: mpsc::Receiver<Event>,
        cwd: PathBuf,
    },
    /// Told to exit, or killed when `talk` is gone. Over once `events` ends.
    Closing {
        talk: Option<Arc<dyn Conversation>>,
        events: mpsc::Receiver<Event>,
        until: Instant,
    },
}

impl Agent {
    pub fn is_off(&self) -> bool {
        matches!(self, Self::Off)
    }
    pub fn is_ready(&self) -> bool {
        matches!(self, Self::Ready { .. })
    }
    pub fn is_starting(&self) -> bool {
        matches!(self, Self::Starting { .. })
    }
    pub fn is_killed(&self) -> bool {
        matches!(self, Self::Closing { talk: None, .. })
    }
    /// Its start failed. The call itself will say why.
    pub fn hush(&mut self) {
        if let Self::Starting { events, .. } = self {
            *events = None;
        }
    }
    pub fn talk(&self) -> Option<&Arc<dyn Conversation>> {
        match self {
            Self::Ready { talk, .. } => Some(talk),
            _ => None,
        }
    }
    pub fn cwd(&self) -> Option<&PathBuf> {
        match self {
            Self::Starting { cwd, .. } | Self::Ready { cwd, .. } => Some(cwd),
            Self::Off | Self::Closing { .. } => None,
        }
    }
    pub fn until(&self) -> Option<Instant> {
        match self {
            Self::Closing { until, .. } => Some(*until),
            _ => None,
        }
    }

    pub fn speaks(&self) -> bool {
        !matches!(self, Self::Off | Self::Starting { events: None, .. })
    }
    /// The next event, or `None` when there will be no more.
    pub async fn event(&mut self) -> Option<Event> {
        match self {
            Self::Starting { events: Some(events), .. }
            | Self::Ready { events, .. }
            | Self::Closing { events, .. } => events.recv().await,
            Self::Off | Self::Starting { events: None, .. } => std::future::pending().await,
        }
    }
}

impl Actor {
    pub(super) fn start_agent(&mut self) {
        let settings = self.facts.settings.clone();
        self.agent = Agent::Starting { events: None, cwd: PathBuf::new(), with: settings };
        let (hub, task, id) = (self.hub.clone(), self.facts.task, self.id);
        let access = self.facts.managed;
        let prompt = self.sending.as_ref().map(|sending| sending.prompt.id.clone());
        self.calls.spawn(async move {
            let place = guarded(async {
                hub.store
                    .read(move |db| crate::managed::guard(db, id, task, access, prompt.as_deref()))
                    .await?;
                if access == Some(ManagedAccess::Synthesis) {
                    hub.check_task(task)?;
                    tokio::fs::create_dir_all(&hub.synthesis_dir).await?;
                    return Ok(Place {
                        cwd: hub.synthesis_dir.clone(),
                        instructions: None,
                        extra_dirs: vec![],
                    });
                }
                hub.place(task).await
            });
            Done::Placed(within(hub.limits.start, place).await)
        });
        self.publish();
    }

    pub(super) async fn placed(&mut self, place: Result<Place>) {
        let Agent::Starting { events, cwd, with } = &mut self.agent else { return };
        let place = match place {
            Ok(place) => place,
            Err(error) => return self.start_failed(error).await,
        };
        let (sender, receiver) = Events::channel();
        *events = Some(receiver);
        *cwd = place.cwd.clone();
        *with = self.facts.settings.clone();
        let settings = with.clone();
        let access = self.facts.managed;
        let synthesis = access == Some(ManagedAccess::Synthesis);
        let launch = Launch {
            session: self.id,
            cwd: place.cwd,
            // Agents cannot resume a conversation in which nothing was said.
            saved: self.facts.saved().filter(|_| self.facts.started && !synthesis),
            selection: settings.selection,
            permission_mode: settings.permission_mode,
            plan: settings.plan,
            mcp: self
                .hub
                .mcp_url
                .as_ref()
                .filter(|_| !synthesis)
                .map(|url| Mcp { url: url.clone(), token: token::mint(&self.hub, self.id) }),
            instructions: place.instructions,
            extra_dirs: if access.is_some() { vec![] } else { place.extra_dirs },
        };
        let (hub, harness) = (self.hub.clone(), self.harness.clone());
        self.calls.spawn(async move {
            Done::Started(start(&hub, harness, launch, sender, access).await)
        });
    }

    pub(super) async fn started(&mut self, talk: Result<Arc<dyn Conversation>>) {
        let talk = match talk {
            Ok(talk) => talk,
            Err(error) => return self.start_failed(error).await,
        };
        match std::mem::replace(&mut self.agent, Agent::Off) {
            Agent::Starting { events: Some(events), cwd, with } => {
                self.agent = Agent::Ready { talk, events, cwd };
                if !with.same(&self.facts.settings) {
                    self.apply(with, None);
                }
                self.approve_permissions().await;
            }
            Agent::Starting { events: None, .. } => {
                drop(talk);
                let error = Error::unavailable("The agent exited while it was starting.");
                self.start_failed(error).await;
            }
            other => self.agent = other,
        }
    }

    /// Nothing was sent, so the prompt that needed the agent definitely failed.
    async fn start_failed(&mut self, error: Error) {
        tracing::warn!(session = %self.id, ?error, "the agent did not start");
        self.agent = Agent::Off;
        token::revoke(&self.hub, self.id);
        if let Some(sending) = self.sending.take() {
            self.failed(sending.prompt, error).await;
        }
        self.stopped();
    }

    /// Start ahead of the prompt when that saves the person a wait they are
    /// likely to have: in a new conversation, or one just used. Reading an old
    /// one costs nothing, and no other agent is pushed out for this.
    pub(super) fn prewarm(&mut self) {
        let recent = self.facts.completion.is_some_and(|completion| {
            let age = base::Millis::now().0.saturating_sub(completion.at.0);
            u128::try_from(age).is_ok_and(|age| age < self.hub.limits.recent.as_millis())
        });
        let worth_it = (!self.facts.started || recent) && self.hub.warm_room();
        if worth_it && self.agent.is_off() && !self.held && !self.facts.archived {
            self.start_agent();
        }
    }

    /// Ask the agent to save and exit. Does nothing if it is not running.
    pub(super) fn close_agent(&mut self) {
        if self.facts.managed.is_some() {
            token::revoke(&self.hub, self.id);
        }
        self.agent = match std::mem::replace(&mut self.agent, Agent::Off) {
            // Dropping the call to start it ends whatever was started.
            Agent::Starting { .. } => {
                self.calls.abort_all();
                token::revoke(&self.hub, self.id);
                Agent::Off
            }
            Agent::Ready { talk, events, .. } => {
                let call = talk.clone();
                self.calls.spawn(async move {
                    drop(guarded(async { call.close().await }).await);
                    Done::Nothing
                });
                let until = Instant::now() + self.hub.limits.close;
                Agent::Closing { talk: Some(talk), events, until }
            }
            other => other,
        };
        // A managed turn's receipt is settled by the enclosing actor step.
        // Publishing Idle sooner could make an immediate correction race it.
        if self.facts.managed.is_none() {
            self.publish();
        }
    }

    /// End the process without asking. The turn is over once it is gone.
    pub(super) async fn kill(&mut self, why: &'static str) {
        tracing::warn!(session = %self.id, why, "ending the agent's process");
        match std::mem::replace(&mut self.agent, Agent::Off) {
            Agent::Ready { talk, events, .. } | Agent::Closing { talk: Some(talk), events, .. } => {
                // The last references go with these.
                drop(talk);
                self.calls.abort_all();
                self.agent = Agent::Closing { talk: None, events, until: Instant::now() + DEATH };
            }
            Agent::Starting { .. } => {
                // Discard any result already queued before switching harnesses.
                self.calls.shutdown().await;
                token::revoke(&self.hub, self.id);
            }
            Agent::Closing { talk: None, .. } | Agent::Off => {
                self.gone(Err(Error::internal(why))).await;
            }
        }
    }

    /// The process has ended. Settle everything that depended on it.
    pub(super) async fn gone(&mut self, result: Result<()>) {
        let asked = matches!(self.agent, Agent::Closing { .. }) || self.leaving.is_some();
        self.agent = Agent::Off;
        token::revoke(&self.hub, self.id);
        // Calls that were under way know best how they ended. Give them a moment.
        let patience = Instant::now() + ECHO;
        while let Ok(Some(done)) = timeout_at(patience, self.calls.join_next()).await {
            match done.unwrap_or(Done::Nothing) {
                Done::Sent(id, result) => self.sent(&id, result).await,
                Done::Steered(id, result) => self.steered(&id, result).await,
                Done::Decided(id, result) => self.decided(&id, result).await,
                _ => {}
            }
        }
        self.calls.abort_all();
        let lost = "The agent ended before it confirmed this message.";
        let mut taken = None;
        if let Some(sending) = self.sending.take() {
            match sending.stage {
                Stage::Handing => self.unconfirmed(sending.prompt, lost).await,
                Stage::Taken => taken = Some(sending.prompt.id.clone()),
                // It was not given to this process, so the next one gets it.
                // But not one after another.
                Stage::Agent | Stage::Observing if sending.starts > 1 => {
                    let error = result.as_ref().err().map(Error::duplicate).unwrap_or_else(|| {
                        Error::unavailable("The agent exited before it could take this message.")
                    });
                    self.failed(sending.prompt, error).await;
                }
                Stage::Agent | Stage::Observing => self.sending = Some(sending.again()),
            }
        }
        if let Some(prompt) = self.steering.take() {
            self.unconfirmed(prompt, lost).await;
        }
        self.give_up_on_given(lost).await;
        self.asks.clear();
        self.answering.clear();
        self.note_blocked().await;
        let failure = match &result {
            Err(error) => error.message().to_owned(),
            Ok(()) => "The agent exited before it was finished.".to_owned(),
        };
        let outcome = if asked || self.stop.is_some() {
            Outcome::Interrupted
        } else {
            Outcome::Failed { message: failure }
        };
        let had_work = !std::mem::take(&mut self.work).is_empty();
        if taken.is_some() && self.turn.is_none() {
            self.turn_started(taken).await;
        }
        if self.turn.is_some() {
            self.turn_ended(outcome).await;
        } else if had_work || self.settle_at.is_some() {
            self.settle_lost(&outcome).await;
        }
        self.stopped();
        if let Some(applying) = self.change.take() {
            // The next start uses them.
            self.settled(applying);
        }
        self.reported = harness::Settings::default();
        self.catalog = None;
        self.reconciled = false;
    }

    pub(super) async fn bound(&mut self, native_id: String, state: Option<Json>) {
        let cwd = self.agent.cwd().map(|cwd| cwd.to_string_lossy().into_owned());
        let moved = self.facts.native_id.as_ref().is_some_and(|old| *old != native_id);
        self.facts.native_id = Some(native_id.clone());
        self.facts.native_state = state.clone();
        self.facts.cwd = cwd.clone().or_else(|| self.facts.cwd.take());
        let (id, cwd) = (self.id, self.facts.cwd.clone());
        self.write(move |db| {
            db.prepare_cached(
                "UPDATE session SET native_id = ?2, native_state = ?3, cwd = ?4 WHERE id = ?1",
            )?
            .execute(params![
                id.get(),
                native_id,
                state.as_ref().map(Json::as_str),
                cwd
            ])?;
            Ok(())
        })
        .await;
        if moved && self.facts.started {
            self.hub.bus.publish(Topic::History(self.id));
        }
    }

    /// Call the agent about one of its background items, and answer directly.
    pub(super) fn with_work(
        &mut self,
        id: Arc<str>,
        reply: Reply<()>,
        call: fn(Arc<dyn Conversation>, Arc<str>) -> Called,
    ) {
        let running = self.work.iter().any(|work| work.id == id);
        let Some(talk) = self.agent.talk().filter(|_| running).cloned() else {
            let error = Error::conflict("This background work already finished.").code("work-over");
            return self.answer(reply, Err(error));
        };
        let limit = self.hub.limits.send;
        self.calls.spawn(async move {
            drop(reply.send(within(limit, guarded(call(talk, id))).await));
            Done::Nothing
        });
    }

    /// Compare what is unsaved with history: once after the agent ended, when
    /// everything it will ever save is there, and while it runs if a great deal
    /// piled up with nobody reading.
    pub(super) fn reconcile(&mut self) {
        let over = self.agent.is_off() && !std::mem::replace(&mut self.reconciled, true);
        let weight = self.tail.weight();
        let heavy = weight > self.relief;
        if heavy {
            // Not again until it doubled: some items are never saved.
            self.relief = weight * 2;
        } else if weight < self.hub.limits.tail {
            self.relief = self.hub.limits.tail;
        }
        let Some(saved) = self.facts.saved().filter(|_| (over || heavy) && !self.tail.is_empty())
        else {
            return;
        };
        let (tail, harness) = (self.tail.clone(), self.harness.clone());
        self.chores.spawn(async move {
            let from = tail.flush();
            let read = guarded(async { harness.history(saved, None).await });
            match within(HISTORY, read).await {
                Ok(history) => tail.release(&history, from, over),
                Err(error) => tracing::warn!(?error, "could not compare unsaved items"),
            }
            Done::Nothing
        });
    }
}

async fn start(
    hub: &crate::hub::Hub,
    harness: Arc<dyn Harness>,
    mut launch: Launch,
    events: Events,
    managed: Option<ManagedAccess>,
) -> Result<Arc<dyn Conversation>> {
    let _permit = hub.starting.acquire().await;
    let start = async |launch: Launch| {
        let started = guarded(async {
            match managed {
                Some(access) => harness.start_managed(launch, events.clone(), access).await,
                None => harness.start(launch, events.clone()).await,
            }
        });
        let late = || Error::timeout("The agent took too long to start.").code("start-timeout");
        timeout(hub.limits.start, started).await.map_err(|_| late())?.flatten()
    };
    match (start(launch.clone()).await, launch.saved.take()) {
        // It was named but never saved anything, so nothing is lost by
        // beginning anew. Otherwise the conversation could never be used again.
        (Err(error), Some(saved))
            if managed.is_none() && is_blank(harness.as_ref(), &saved).await =>
        {
            tracing::info!(session = %launch.session, ?error, "starting over: nothing was saved");
            start(launch).await
        }
        (started, _) => started,
    }
}

async fn is_blank(harness: &dyn Harness, saved: &Saved) -> bool {
    let read = guarded(async { harness.history(saved.clone(), None).await }).await.flatten();
    read.is_ok_and(|history| history.items.is_empty())
}

/// A conversation as the agent's own files know it, for readers of history.
pub(crate) async fn saved(hub: &crate::hub::Hub, id: SessionId) -> Result<(String, Option<Saved>)> {
    let facts = hub.store.read(move |db| crate::row::Facts::load(db, id)).await?;
    let saved = facts.saved().filter(|_| facts.started);
    Ok((facts.harness, saved))
}
