//! Conversations this one started or was started by.

use crate::{
    project::reference,
    text::line,
    wire::{AgentStatus, SessionRef},
};
use base::{Millis, Result, SessionId};
use rustc_hash::FxHashMap;
use serde::Serialize;
use session::{Brief, CompletionKind, Phase, Row, Sessions, Snapshot, Status};

const LIVE: usize = 16;
const SETTLED: usize = 12;
const DETAIL: usize = 300;

/// A conversation's place among the others, read together.
#[derive(Clone, Debug, Default)]
pub struct Family {
    parent: Option<Brief>,
    /// The parent has nothing else to do until this conversation replies.
    awaited: bool,
    /// This conversation as others would refer to it.
    own: Option<SessionRef>,
    delegates: Vec<Row>,
    returns: Vec<Return>,
    pub progress: FxHashMap<SessionId, Progress>,
}

/// What a running delegate is doing right now. It is read from memory, unlike
/// the rest.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Progress {
    detail: String,
    since: Option<Millis>,
    tools: u32,
    tokens: Option<u64>,
}

/// `SessionAgentContext`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delegation {
    #[serde(skip_serializing_if = "Option::is_none")]
    parent: Option<SessionRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    selection: Option<crate::wire::Selection>,
    #[serde(skip_serializing_if = "crate::wire::is_false")]
    parent_waiting: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    returns: Vec<Return>,
}
/// A reply of this conversation that went back to the one that asked.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Return {
    item_id: String,
    recipient: SessionRef,
    at: Millis,
}

/// `DelegatedSessionWork`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delegate {
    session: SessionRef,
    status: AgentStatus,
    detail: String,
    started_at: Option<Millis>,
    ended_at: Option<Millis>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_uses: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tokens: Option<u64>,
}

impl Family {
    pub async fn read(sessions: &Sessions, id: SessionId) -> Result<Self> {
        let row = sessions.row(id).await?;
        let delegates = sessions.delegates(id).await?;
        let parent = row.delegated_by;
        let mut returns = Vec::new();
        if let Some(parent) = &parent {
            for assignment in sessions.assignments(id, Some(parent.id)).await? {
                if let (Some(item), Some(at)) = (assignment.item, assignment.reported_at)
                    && !item.is_empty()
                    && returns.len() < SETTLED
                {
                    returns.push(Return { item_id: item, recipient: reference(parent), at });
                }
            }
        }
        let awaited = parent.as_ref().is_some_and(|parent| sessions.is_waiting(parent.id, id));
        let own = Brief {
            id,
            task: row.task,
            name: row.name,
            harness: row.harness,
            selection: row.selection,
        };
        let own = Some(reference(&own));
        let progress = FxHashMap::default();
        let mut family = Self { parent, awaited, own, delegates, returns, progress };
        family.progress = Self::look(sessions, family.running()).await;
        Ok(family)
    }

    /// Keep what those that are finished now were seen doing last.
    pub fn after(mut self, before: &Self) -> Self {
        for (id, progress) in &before.progress {
            if self.delegates.iter().any(|child| child.id == *id) {
                self.progress.entry(*id).or_insert_with(|| progress.clone());
            }
        }
        self
    }

    pub fn running(&self) -> Vec<SessionId> {
        let live = |child: &&Row| matches!(child.status, Status::Running | Status::Waiting);
        self.delegates.iter().filter(live).map(|child| child.id).take(LIVE).collect()
    }

    /// What the running ones are doing. They are loaded already.
    pub async fn look(
        sessions: &Sessions,
        running: Vec<SessionId>,
    ) -> FxHashMap<SessionId, Progress> {
        let mut progress = FxHashMap::default();
        for id in running {
            // It may have been deleted a moment ago.
            if let Ok(now) = sessions.snapshot(id).await {
                progress.insert(id, Progress::of(&now));
            }
        }
        progress
    }

    pub fn delegation(&self, now: &Snapshot) -> Option<Delegation> {
        let own = self.own.as_ref().filter(|own| own.session_id == now.session)?;
        self.parent.as_ref().map(|parent| Delegation {
            parent: Some(reference(parent)),
            selection: own.selection.clone(),
            parent_waiting: self.awaited && now.turn.phase != Phase::Idle,
            returns: self.returns.clone(),
        })
    }

    /// The delegates to show, and how many are not finished.
    pub fn sessions(&self) -> (Vec<Delegate>, usize) {
        let (mut live, mut settled) = (Vec::new(), Vec::new());
        for child in &self.delegates {
            let shown = delegate(child, self.progress.get(&child.id));
            match shown.status {
                AgentStatus::Pending
                | AgentStatus::Running
                | AgentStatus::Waiting
                | AgentStatus::Paused => live.push(shown),
                _ => settled.push(shown),
            }
        }
        let total = live.len();
        live.sort_by_key(|child| (child.status != AgentStatus::Waiting, child.session.session_id));
        live.truncate(LIVE);
        settled.sort_by_key(|child| std::cmp::Reverse((child.ended_at, child.session.session_id)));
        settled.truncate(SETTLED);
        live.append(&mut settled);
        (live, total)
    }
}

impl Progress {
    fn of(now: &Snapshot) -> Self {
        let running = now.turn.phase != Phase::Idle;
        Self {
            detail: line(&now.activity.detail, DETAIL).unwrap_or_default(),
            since: now.turn.since.filter(|_| running),
            tools: now.activity.tools,
            tokens: now.context.map(|context| context.tokens),
        }
    }
}

fn delegate(child: &Row, progress: Option<&Progress>) -> Delegate {
    let status = match child.status {
        Status::New => AgentStatus::Pending,
        Status::Queued => AgentStatus::Paused,
        Status::Running => AgentStatus::Running,
        Status::Waiting => AgentStatus::Waiting,
        Status::Failed => AgentStatus::Error,
        Status::Unseen | Status::Done => match child.completion.map(|over| over.kind) {
            Some(CompletionKind::Interrupted) => AgentStatus::Stopped,
            Some(CompletionKind::Failed) => AgentStatus::Error,
            _ => AgentStatus::Completed,
        },
        Status::Archived => AgentStatus::Unavailable,
    };
    let over = matches!(status, AgentStatus::Completed | AgentStatus::Stopped | AgentStatus::Error);
    let brief = Brief {
        id: child.id,
        task: child.task,
        name: child.name.clone(),
        harness: child.harness.clone(),
        selection: child.selection.clone(),
    };
    Delegate {
        session: reference(&brief),
        status,
        detail: progress.map(|progress| progress.detail.clone()).unwrap_or_default(),
        started_at: Some(progress.and_then(|now| now.since).unwrap_or(child.created_at)),
        ended_at: child.completion.map(|over| over.at).filter(|_| over),
        tool_uses: progress.map(|progress| progress.tools),
        tokens: progress.and_then(|progress| progress.tokens),
    }
}
