//! Telling readers. Streaming is announced at most every 30 ms, the first
//! change at once; anything a person did or waits for is announced directly.

use super::{Actor, Stage, agent::Agent};
use crate::{
    Activity, AgentState, Phase, Snapshot, Turn,
    row::{Pulse, Status},
    view::Published,
};
use base::Topic;
use harness::{Body, Item, ItemId, ToolKind, WorkKind};
use std::{sync::Arc, time::Duration};
use tokio::{sync::watch, time::Instant};

/// Shown of what an agent is doing or saying.
const DETAIL: usize = 300;

pub(super) struct Publisher {
    state: watch::Sender<Published>,
    every: Duration,
    last: Option<Instant>,
    due: Option<Instant>,
    /// A list would show the stored row differently.
    listed: bool,
    activity: Arc<Activity>,
    /// The text `activity` quotes, while it is being written.
    saying: Option<ItemId>,
}

impl Publisher {
    pub fn new(state: watch::Sender<Published>, every: Duration) -> Self {
        let activity = Arc::default();
        Self { state, every, last: None, due: None, listed: false, activity, saying: None }
    }
    pub fn sender(&self) -> &watch::Sender<Published> {
        &self.state
    }
    pub fn due(&self) -> Option<Instant> {
        self.due
    }
    pub fn is_current(&self) -> bool {
        self.due.is_none()
    }
    pub async fn unwatched(&self) {
        self.state.closed().await;
    }
    pub fn listed(&mut self) {
        self.listed = true;
    }

    pub fn new_turn(&mut self) {
        self.activity = Arc::default();
        self.saying = None;
    }
    pub fn did(&mut self, item: &Item, new: bool) {
        let (detail, tool) = match &item.body {
            Body::Call(call) => {
                let path = |doing: &str| {
                    let input = call.input.value();
                    let path = input["file_path"].as_str().unwrap_or_default();
                    match path.rsplit(['/', '\\']).next().filter(|name| !name.is_empty()) {
                        Some(name) => format!("{doing} {name}"),
                        None => format!("{doing} files"),
                    }
                };
                let detail = match call.kind {
                    ToolKind::Read | ToolKind::ViewImage => path("Reading"),
                    ToolKind::Write | ToolKind::Edit | ToolKind::EditNotebook => path("Editing"),
                    ToolKind::Grep | ToolKind::Glob => "Searching the workspace".into(),
                    ToolKind::Shell => "Running a command".into(),
                    _ => format!("Using {}", call.title),
                };
                (detail, true)
            }
            Body::Assistant { text, .. } => (line(text), false),
            _ => return,
        };
        self.saying = (!tool).then(|| item.id.clone());
        let activity = Arc::make_mut(&mut self.activity);
        activity.tools += u32::from(tool && new);
        if !detail.is_empty() {
            activity.detail = detail;
        }
    }
    pub fn said(&mut self, id: &ItemId, text: &str) {
        if self.saying.as_ref() == Some(id) && self.activity.detail.len() < DETAIL {
            let detail = &mut Arc::make_mut(&mut self.activity).detail;
            *detail = line(&format!("{detail}{text}"));
        }
    }
}

fn line(text: &str) -> String {
    let start = base::clip(text, DETAIL * 2).text;
    let mut line = String::with_capacity(DETAIL);
    for c in start.chars() {
        match c {
            c if !c.is_whitespace() => line.push(c),
            _ if line.is_empty() || line.ends_with(' ') => {}
            _ => line.push(' '),
        }
    }
    base::clip(&line, DETAIL).text.to_owned()
}

impl Actor {
    /// Something streamed in. Announce it now or together with what follows.
    pub(super) fn touch(&mut self) {
        let next = self.publisher.last.map(|last| last + self.publisher.every);
        match next.filter(|next| *next > Instant::now()) {
            Some(next) => self.publisher.due = Some(next),
            None => self.publish(),
        }
    }

    pub(super) fn publish(&mut self) {
        self.publisher.due = None;
        self.reconcile();
        let snapshot = self.snapshot();
        let pulse = self.pulse(&snapshot);
        let listed = std::mem::take(&mut self.publisher.listed);
        let same = match self.publisher.state.borrow().as_ref() {
            Some(Ok(before)) => **before == snapshot,
            _ => false,
        };
        if !same {
            self.publisher.last = Some(Instant::now());
            self.publisher.state.send_replace(Some(Ok(Arc::new(snapshot))));
            self.hub.bus.publish(Topic::Chat(self.id));
        }
        self.hub.pulse(self.id, self.facts.task, pulse, listed);
        if std::mem::take(&mut self.settled) {
            self.hub.settled(self.id);
        }
        self.answers.drain(..).for_each(|answer| answer());
    }

    fn snapshot(&self) -> Snapshot {
        let harness = self.harness.info().id;
        let sending = self.sending.as_ref();
        let turn = match (&self.turn, sending) {
            (Some(turn), _) => Turn {
                phase: Phase::Running,
                prompt: turn.prompt.clone(),
                item: turn.item.clone(),
                since: Some(turn.since),
                stopping: self.stop.is_some(),
            },
            (None, Some(sending)) => Turn {
                phase: Phase::Starting,
                prompt: Some(sending.prompt.id.clone()),
                item: None,
                since: Some(sending.since),
                stopping: self.stop.is_some(),
            },
            (None, None) => Turn::default(),
        };
        let on_the_way = sending.map(|sending| &sending.prompt).into_iter().chain(&self.steering);
        Snapshot {
            session: self.id,
            task: self.facts.task,
            harness: harness.into(),
            started: self.facts.started,
            archived: self.facts.archived,
            agent: match &self.agent {
                Agent::Off => AgentState::Off,
                Agent::Starting { .. } => AgentState::Starting,
                Agent::Ready { .. } => AgentState::Ready,
                Agent::Closing { .. } => AgentState::Closing,
            },
            turn,
            turn_keeps_full_access: self.turn.is_some()
                && self.agent.talk().is_some_and(|talk| talk.turn_keeps_full_access()),
            asks: self.visible_asks().cloned().collect(),
            queue: self.queue.iter().map(|waiting| waiting.prompt.clone()).collect(),
            paused: self.facts.paused,
            sent: self.given.iter().map(|(prompt, _)| prompt).chain(on_the_way).cloned().collect(),
            undelivered: self.undelivered.as_slice().into(),
            work: self.work.as_slice().into(),
            settings: Arc::new(self.facts.settings.clone()),
            reported: Arc::new(self.reported.clone()),
            context: self.hub.context(self.id),
            plan_usage: self.hub.plan_usage(harness),
            model_quota: self.quota.clone(),
            catalog: self.catalog.clone(),
            error: self.error.clone(),
            completion: self.facts.completion,
            activity: self.publisher.activity.clone(),
            tail: self.tail.flush(),
        }
    }

    fn pulse(&self, snapshot: &Snapshot) -> Option<Pulse> {
        let subagents = snapshot.work.iter().any(|work| work.kind != WorkKind::Task);
        let status = if !snapshot.asks.is_empty() {
            Some(Status::Waiting)
        } else if snapshot.turn.phase != Phase::Idle || subagents {
            Some(Status::Running)
        } else {
            None
        };
        let commands = snapshot.commands();
        (status.is_some() || commands > 0).then(|| Pulse {
            task: snapshot.task,
            status,
            commands,
            activity: snapshot.activity.clone(),
        })
    }

    /// Whether the prompt is only held here and can still be taken back.
    pub(super) fn is_ours(&self) -> bool {
        let stage = self.sending.as_ref().map(|sending| sending.stage);
        matches!(stage, Some(Stage::Agent | Stage::Observing))
    }
}
