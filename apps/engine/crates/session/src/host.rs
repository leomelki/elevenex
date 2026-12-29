//! What this crate needs from the ones around it.

use crate::Guidance;
use base::{Bus, Error, Life, Millis, ProjectId, RepoId, Result, SessionId, TaskId};
use harness::{Harness, ItemId, Later, Outcome};
use std::{path::PathBuf, sync::Arc, time::Duration};
use store::Store;

/// Where a task's conversations run. Implemented over `work`.
pub trait Workplace: Send + Sync + 'static {
    /// The checkout as it is now. An error means no agent can work there, for
    /// example because the task is still being prepared or is finished; its
    /// message is shown to the person. Asked before every start of an agent.
    fn place(&self, task: TaskId) -> Later<'_, Result<Place>>;

    /// Only providers that can provision an isolated, local-only checkout opt in.
    fn managed_task(
        &self,
        _project: ProjectId,
        _repo: Option<RepoId>,
        _parent: Option<TaskId>,
        _name: String,
        _operation: String,
    ) -> Later<'_, Result<TaskId>> {
        Box::pin(async { Err(Error::unavailable("Managed checkouts are unavailable.")) })
    }

    /// Immutable base and tree, captured by the host rather than asserted by the agent.
    fn candidate(&self, _task: TaskId) -> Later<'_, Result<crate::inbox::Candidate>> {
        Box::pin(async { Err(Error::unavailable("Candidate snapshots are unavailable.")) })
    }

    /// Validate feedback without replacing any of the user's saved versions.
    fn current_tree(&self, task: TaskId) -> Later<'_, Result<String>> {
        Box::pin(async move { Ok(self.candidate(task).await?.tree) })
    }

    fn release_managed_task(&self, _task: TaskId) -> Later<'_, Result<()>> {
        Box::pin(async { Ok(()) })
    }
}

#[derive(Clone, Debug)]
pub struct Place {
    pub cwd: PathBuf,
    /// Added to the agent's system instructions: the project's own, and how to
    /// use the engine's tools.
    pub instructions: Option<String>,
    /// Directories outside `cwd` the agent may use.
    pub extra_dirs: Vec<PathBuf>,
}

/// Told about turns, so that `review` can compare the checkout before and
/// after one. Prompts never wait long for it: see [`Limits::observe`].
pub trait TurnObserver: Send + Sync + 'static {
    /// The agent is about to receive the prompt. If the limit passes first the
    /// future is dropped, which means that anything it captured is not from
    /// before the turn. For a turn the agent began by itself, the agent is
    /// already working and nothing waits.
    fn before(&self, turn: TurnRef) -> Later<'_, ()>;

    /// The turn is over. The next prompt waits for this up to the limit; the
    /// future itself may take [`Limits::observe_after`].
    fn after(&self, turn: TurnRef, end: TurnEnd) -> Later<'_, ()>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TurnRef {
    pub session: SessionId,
    pub task: TaskId,
    pub cwd: PathBuf,
    /// The prompt's id, or a new one for a turn the agent began by itself. The
    /// same before and after.
    pub id: Arc<str>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TurnEnd {
    pub outcome: Outcome,
    /// The transcript item the turn began with. This is how saved history can
    /// be matched with the turn.
    pub item: Option<ItemId>,
    pub at: Millis,
}

pub struct Options {
    pub store: Store,
    pub bus: Bus,
    pub life: Life,
    /// In menu order. The first is used when nobody chose a default.
    pub harnesses: Vec<Arc<dyn Harness>>,
    pub workplace: Arc<dyn Workplace>,
    pub observer: Option<Arc<dyn TurnObserver>>,
    /// Private application data, for images of prompts that still wait.
    pub data: PathBuf,
    /// Where agents reach the engine's tools. `None` starts them without.
    pub mcp_url: Option<String>,
    pub guidance: Guidance,
    pub limits: Limits,
}

/// Times and counts, in one place so that tests and the server can choose.
#[derive(Clone, Debug)]
pub struct Limits {
    /// Streaming updates are published at most this often.
    pub publish: Duration,
    /// An agent with nothing to do is closed after this long.
    pub idle: Duration,
    /// Agents with nothing to do that may stay at once, about 200 MB each.
    pub warm: usize,
    /// Agents starting at the same time.
    pub starting: usize,
    /// A conversation used this recently is worth starting before the prompt.
    pub recent: Duration,
    pub start: Duration,
    /// Without an answer to a handover by then, delivery is unconfirmed.
    pub send: Duration,
    /// How long a stop is waited for. Asking again after this ends the agent.
    pub interrupt: Duration,
    /// How long an agent may take to save and exit.
    pub close: Duration,
    /// How long the next prompt waits for a [`TurnObserver`].
    pub observe: Duration,
    pub observe_after: Duration,
    /// After a turn, how long a prompt that joined it may take to show up. Also
    /// how long finished background work may take to wake the agent.
    pub linger: Duration,
    pub title: Duration,
    /// Prompts waiting in one conversation.
    pub queue: usize,
    /// Live items kept without asking history whether they are saved.
    pub tail: usize,
}

impl Default for Limits {
    fn default() -> Self {
        let seconds = Duration::from_secs;
        Self {
            publish: Duration::from_millis(30),
            idle: seconds(10 * 60),
            warm: 3,
            starting: 4,
            recent: seconds(30 * 60),
            start: seconds(120),
            send: seconds(60),
            interrupt: seconds(10),
            close: seconds(8),
            observe: seconds(2),
            observe_after: seconds(60),
            linger: seconds(5),
            title: seconds(30),
            queue: 64,
            tail: 8 << 20,
        }
    }
}
