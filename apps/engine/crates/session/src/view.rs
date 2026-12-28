//! What a reader sees of one conversation.

use crate::{Cursor, Queued, Read, Undelivered, tail::Tail};
use base::{Error, Millis, Result, SessionId, TaskId};
use harness::{
    Ask, AskKind, Catalog, ContextUsage, ItemId, ModelQuota, PlanUsage, Selection, Timeline, Work,
    WorkKind,
};
use std::sync::Arc;
use tokio::sync::watch;

/// The state of a conversation at one moment. Cheap to clone.
///
/// Items are not in it: [`Live::read`] returns them, and `tail` says how far
/// they had come.
#[derive(Clone, Debug, PartialEq)]
pub struct Snapshot {
    pub session: SessionId,
    pub task: TaskId,
    pub harness: Arc<str>,
    /// An agent has taken a prompt, so the harness can no longer be changed.
    pub started: bool,
    /// Read only.
    pub archived: bool,
    pub agent: AgentState,
    pub turn: Turn,
    /// The provider locked in full access at the start of this turn.
    pub turn_keeps_full_access: bool,
    /// Decisions the agent waits for, oldest first.
    pub asks: Arc<[Ask]>,
    pub queue: Arc<[Arc<Queued>]>,
    /// Nothing queued starts until a person resumes.
    pub paused: bool,
    /// Handed to the agent and not yet in the transcript.
    pub sent: Arc<[Arc<Queued>]>,
    pub undelivered: Arc<[Undelivered]>,
    /// Commands and subagents running beside the turn.
    pub work: Arc<[Work]>,
    pub settings: Arc<Settings>,
    /// What the running agent says it uses. Fields it did not mention are
    /// `None`; `settings` is what was asked of it.
    pub reported: Arc<harness::Settings>,
    pub context: Option<ContextUsage>,
    pub plan_usage: Option<Arc<PlanUsage>>,
    pub model_quota: Option<Arc<ModelQuota>>,
    /// The models of this conversation, when they differ from the harness's.
    pub catalog: Option<Arc<Catalog>>,
    /// Why the last turn or start failed. Cleared when the next one begins.
    pub error: Option<Arc<str>>,
    pub completion: Option<Completion>,
    pub activity: Arc<Activity>,
    pub tail: Cursor,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentState {
    /// Not running. It starts with the next prompt.
    Off,
    Starting,
    Ready,
    Closing,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Turn {
    pub phase: Phase,
    /// The prompt it works on. `None` when the agent began by itself.
    pub prompt: Option<Arc<str>>,
    /// That prompt's transcript item, once known.
    pub item: Option<ItemId>,
    pub since: Option<Millis>,
    /// A stop was requested and is not confirmed yet.
    pub stopping: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Phase {
    #[default]
    Idle,
    /// A prompt is on its way to the agent.
    Starting,
    Running,
}

/// What the person or agent chose for this conversation. `None` leaves the
/// choice to the agent.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Settings {
    /// Present it to change them, so that nobody overwrites an unseen edit.
    pub revision: i64,
    pub selection: Selection,
    pub permission_mode: Option<String>,
    pub plan: bool,
}

/// Fields that are `None` stay as they are.
pub type SettingsChange = harness::Settings;

impl Settings {
    /// Everything `change` mentions, at the next revision.
    pub(crate) fn with(&self, change: &SettingsChange) -> Self {
        let change = change.clone();
        Self {
            revision: self.revision + 1,
            selection: Selection {
                model: change.model.unwrap_or_else(|| self.selection.model.clone()),
                effort: change.effort.unwrap_or_else(|| self.selection.effort.clone()),
                fast: change.fast.unwrap_or(self.selection.fast),
            },
            permission_mode: change.permission_mode.or_else(|| self.permission_mode.clone()),
            plan: change.plan.unwrap_or(self.plan),
        }
    }
    pub(crate) fn same(&self, other: &Self) -> bool {
        Self { revision: other.revision, ..self.clone() } == *other
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Completion {
    pub at: Millis,
    pub kind: CompletionKind,
    pub seen: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CompletionKind {
    Done,
    Failed,
    Interrupted,
}

impl CompletionKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Interrupted => "interrupted",
        }
    }
    pub(crate) fn read(text: &str) -> Self {
        match text {
            "done" => Self::Done,
            "failed" => Self::Failed,
            _ => Self::Interrupted,
        }
    }
}

/// One line about what the agent is doing, for lists and for its delegator.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Activity {
    pub detail: String,
    /// Tools used in this turn.
    pub tools: u32,
}

impl Snapshot {
    /// The first question the agent cannot continue without.
    pub fn blocked_on(&self) -> Option<&Ask> {
        self.asks.iter().find(|ask| blocks(ask))
    }
    /// Whether closing the agent now would lose something.
    pub fn busy(&self) -> bool {
        self.turn.phase != Phase::Idle || !self.asks.is_empty() || !self.work.is_empty()
    }
    /// Detached commands, as opposed to subagents.
    pub fn commands(&self) -> usize {
        self.work.iter().filter(|work| work.kind == WorkKind::Task).count()
    }
}

pub(crate) fn blocks(ask: &Ask) -> bool {
    !matches!(ask.kind, AskKind::Questions { blocking: false, .. })
}

/// What the actor publishes: nothing yet, its state, or why there is none.
pub(crate) type Published = Option<Result<Arc<Snapshot>, Arc<Error>>>;

/// A reader of one conversation. While one exists the conversation stays
/// loaded, which is cheap; it does not keep an agent running.
#[derive(Clone)]
pub struct Live {
    pub(crate) state: watch::Receiver<Published>,
    pub(crate) tail: Arc<Tail>,
}

impl Live {
    /// The current state, once loaded.
    pub(crate) async fn ready(&mut self) -> Result<Arc<Snapshot>> {
        let state = self.state.wait_for(Option::is_some).await.map_err(|_| gone())?;
        match state.as_ref() {
            Some(Ok(snapshot)) => Ok(snapshot.clone()),
            Some(Err(error)) => Err(error.duplicate()),
            None => Err(gone()),
        }
    }

    /// The latest state. Marks it as seen for [`Live::changed`].
    pub fn snapshot(&mut self) -> Result<Arc<Snapshot>> {
        match self.state.borrow_and_update().as_ref() {
            Some(Ok(snapshot)) => Ok(snapshot.clone()),
            Some(Err(error)) => Err(error.duplicate()),
            None => Err(gone()),
        }
    }

    /// Wait for a newer state. An error means that the conversation is over:
    /// deleted, or the engine is shutting down.
    pub async fn changed(&mut self) -> Result<()> {
        self.state.changed().await.map_err(|_| gone())
    }

    /// Items since `after`, or the whole tail. Includes what is not announced
    /// yet, so a reader is never behind for having waited.
    ///
    /// Whenever this returns a whole tail, read history *after* it and merge
    /// the two with [`crate::overlay`].
    pub fn read(&self, after: Option<Cursor>) -> (Read, Cursor) {
        self.tail.read(after)
    }

    /// Say what history contains, so that the tail can let go of it. `from` is
    /// the cursor returned by the [`Live::read`] that preceded reading it.
    /// Changes nothing for readers that hold a tail already.
    pub fn saved(&self, history: &Timeline, from: Cursor) {
        self.tail.release(history, from, false);
    }
}

fn gone() -> Error {
    Error::not_found("This conversation is no longer open.").code("session-gone")
}
