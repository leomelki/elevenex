use crate::{Decision, Events, Item, ItemId, Json, Later};
use base::{Error, Result, SessionId};
use std::{any::Any, path::PathBuf, sync::Arc};

/// One kind of agent, such as Claude Code. Created once and shared.
///
/// Only [`Harness::start`] and [`Harness::start_managed`] start conversations.
/// Reading a catalog or saved history must not create one either.
pub trait Harness: Send + Sync + 'static {
    fn info(&self) -> &Info;

    /// Models and options a conversation could use. Cached by the adapter;
    /// `refresh` asks the installed agent again. An agent that is missing or
    /// signed out is a [`Catalog`] with `unavailable` set, not an error.
    fn catalog(&self, refresh: bool) -> Later<'_, Result<Arc<Catalog>>>;

    /// Slash commands and skills offered in this directory.
    fn commands(&self, cwd: PathBuf) -> Later<'_, Result<Vec<Command>>>;

    /// Start or resume a conversation. Returns once it can take a prompt, or
    /// as soon as that is known to be impossible. Dropping the future kills
    /// whatever was started.
    fn start(&self, launch: Launch, events: Events) -> Later<'_, Result<Arc<dyn Conversation>>>;

    /// Confinement is part of the launch contract. Adapters must opt in and
    /// enforce it on every turn, including resumes. Never fall back to start().
    fn start_managed(
        &self,
        _launch: Launch,
        _events: Events,
        _access: ManagedAccess,
    ) -> Later<'_, Result<Arc<dyn Conversation>>> {
        Box::pin(async {
            Err(Error::unavailable("This agent cannot enforce Inbox permissions.")
                .code("managed-unsupported"))
        })
    }

    /// Read saved history. Pass the previous result back to read only what was
    /// added since. Must be cheap when nothing changed.
    fn history(
        &self,
        saved: Saved,
        previous: Option<Arc<Timeline>>,
    ) -> Later<'_, Result<Arc<Timeline>>>;

    /// The bytes of an [`crate::Image::Saved`], decoded.
    fn image(&self, saved: Saved, item: ItemId, index: usize) -> Later<'_, Result<Vec<u8>>>;

    /// A page of a subagent's own transcript, newest first. `before` is a
    /// cursor from the previous page. Refuses agents this conversation did not
    /// start.
    fn agent(
        &self,
        saved: Saved,
        agent_id: Arc<str>,
        before: Option<String>,
    ) -> Later<'_, Result<AgentPage>>;

    /// Copy a conversation up to a point into a new one, leaving the original
    /// untouched. Editing a prompt is a fork that replaces the original's id.
    fn fork(&self, fork: Fork) -> Later<'_, Result<Saved>>;

    /// One prompt, one answer, no tools and no saved conversation. For titles
    /// and commit messages.
    fn complete(&self, request: OneShot) -> Later<'_, Result<String>>;

    /// End every process this harness shares between conversations.
    fn shutdown(&self) -> Later<'_, ()>;
}

/// One live conversation. Methods may be called at any time and concurrently;
/// what happens as a result is reported through [`Events`].
///
/// A method returns when the agent has taken the request, not when the work is
/// done. Dropping the last reference kills the process.
pub trait Conversation: Send + Sync + 'static {
    /// True while the running turn has unrestricted access that a permission
    /// change cannot revoke. This only describes the provider's own tools.
    fn turn_keeps_full_access(&self) -> bool {
        false
    }

    /// Start a turn. Only called while none is running.
    fn send(&self, prompt: Prompt) -> Later<'_, Result<(), SendError>>;

    /// Add to the running turn without interrupting it. Only called when
    /// [`Capabilities::steer`] is set. If the turn ended in the meantime,
    /// return `Refused` with the code `no-turn` so the prompt can be sent as a
    /// new turn.
    fn steer(&self, prompt: Prompt) -> Later<'_, Result<(), SendError>>;

    /// Stop the running turn. `TurnEnded` follows. Background work continues.
    fn interrupt(&self) -> Later<'_, Result<()>>;

    /// Use other settings from the next turn on, or sooner if the agent can.
    fn select(&self, selection: Selection) -> Later<'_, Result<()>>;
    fn set_permission_mode(&self, mode: String) -> Later<'_, Result<()>>;
    fn set_plan(&self, enabled: bool) -> Later<'_, Result<()>>;

    /// Answer an [`crate::Ask`]. An id that was withdrawn or already answered
    /// is a `Conflict`.
    fn decide(&self, id: Arc<str>, decision: Decision) -> Later<'_, Result<()>>;

    /// Stop one background item and confirm that it stopped.
    fn stop_work(&self, id: Arc<str>) -> Later<'_, Result<()>>;
    /// Let the turn continue without waiting for this item.
    fn background(&self, id: Arc<str>) -> Later<'_, Result<()>>;

    /// End gracefully: let the agent save its history, then exit. `Closed`
    /// follows.
    fn close(&self) -> Later<'_, ()>;
}

/// Whether the prompt may have run decides whether it is safe to send again.
#[derive(Debug)]
pub enum SendError {
    /// The agent never took it.
    Refused(Error),
    /// It may have. Never retried automatically.
    Unknown(Error),
}
impl SendError {
    pub fn error(&self) -> &Error {
        match self {
            Self::Refused(error) | Self::Unknown(error) => error,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Info {
    /// Stored with sessions and sent to clients. Never changes.
    pub id: &'static str,
    pub label: &'static str,
    pub can: Capabilities,
    /// In menu order. Plan mode is separate and never listed here.
    pub permission_modes: Vec<&'static str>,
}

/// The permission mode without limits. Every harness that has modes calls it this.
pub const UNRESTRICTED: &str = "bypassPermissions";

impl Info {
    /// Whether a conversation in this mode does whatever it is told without a
    /// word from the person. An agent without modes, such as Pi, always does.
    pub fn never_asks(&self, mode: Option<&str>) -> bool {
        self.permission_modes.is_empty() || mode == Some(UNRESTRICTED)
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Capabilities {
    /// A prompt can join the running turn.
    pub steer: bool,
    pub plan: bool,
    pub effort: bool,
    pub fast: bool,
    pub images: bool,
    /// An earlier prompt can be edited, and the conversation forked.
    pub fork: bool,
    /// Subagent transcripts can be read.
    pub agents: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Catalog {
    pub models: Vec<Model>,
    /// What the agent uses when nothing is chosen.
    pub default_model: Option<String>,
    pub default_effort: Option<String>,
    /// Why no models are listed, in words for the person.
    pub unavailable: Option<String>,
}
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Model {
    pub id: String,
    pub label: String,
    /// Lowest first. Empty when effort cannot be chosen, `None` when unknown.
    pub efforts: Option<Vec<String>>,
    pub fast: Option<bool>,
    /// Another name the agent reports for the same model.
    pub resolved: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Command {
    /// Without the slash.
    pub name: String,
    pub description: String,
    pub argument_hint: Option<String>,
    /// `skill`, `command` or `builtin`.
    pub kind: &'static str,
}

/// What the person chose. `None` leaves the choice to the agent.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct Selection {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub fast: bool,
}

/// Where a conversation's history is. Everything needed to find it again.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Saved {
    pub native_id: String,
    pub state: Option<Json>,
    /// The directory it was started in, which some agents file history under.
    pub cwd: PathBuf,
}

/// A grant supplied by the host, independent of user-selectable agent modes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ManagedAccess {
    /// One checkout, no external effects, only the host's scoped tools.
    Workspace,
    /// Only the summaries supplied by the host. No environment or tools.
    Synthesis,
}

#[derive(Clone, Debug)]
pub struct Launch {
    pub session: SessionId,
    pub cwd: PathBuf,
    /// Resume this conversation instead of starting one.
    pub saved: Option<Saved>,
    pub selection: Selection,
    pub permission_mode: Option<String>,
    pub plan: bool,
    /// The engine's own tools.
    pub mcp: Option<Mcp>,
    /// Added to the agent's system instructions.
    pub instructions: Option<String>,
    /// Directories outside `cwd` it may use.
    pub extra_dirs: Vec<PathBuf>,
}

#[derive(Clone)]
pub struct Mcp {
    pub url: String,
    pub token: String,
}
impl std::fmt::Debug for Mcp {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Mcp({}, token hidden)", self.url)
    }
}

#[derive(Clone, Debug)]
pub struct Prompt {
    /// Ours. Comes back in `TurnStarted` and `PromptSeen`. A UUID, so agents
    /// that accept a client id can use it to detect duplicates.
    pub id: Arc<str>,
    pub text: String,
    pub images: Vec<PromptImage>,
}
#[derive(Clone, Debug)]
pub struct PromptImage {
    pub mime: Arc<str>,
    /// Base64.
    pub data: Arc<str>,
}

#[derive(Clone, Debug)]
pub struct Fork {
    pub from: Saved,
    pub cut: Cut,
    /// Where the copy will run.
    pub cwd: PathBuf,
}
#[derive(Clone, Debug)]
pub enum Cut {
    /// Keep everything.
    End,
    /// Drop this user message and everything after it.
    Before(ItemId),
    /// Keep this item's turn and drop what follows.
    After(ItemId),
}

#[derive(Clone, Debug)]
pub struct OneShot {
    pub prompt: String,
    pub cwd: PathBuf,
    /// `None` picks the adapter's small, fast model.
    pub model: Option<String>,
    pub limit: std::time::Duration,
}

/// Saved history at one moment.
pub struct Timeline {
    /// Oldest first. Within one `epoch` items are only added at the end or
    /// replaced in place; existing positions never move.
    pub items: Vec<Arc<Item>>,
    /// Changes when earlier history was rewritten.
    pub epoch: u64,
    /// Changes whenever `items` does.
    pub revision: u64,
    /// The adapter's bookmark for the next incremental read.
    pub bookmark: Box<dyn Any + Send + Sync>,
}

impl std::fmt::Debug for Timeline {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Timeline({} items, {}.{})", self.items.len(), self.epoch, self.revision)
    }
}
impl Timeline {
    pub fn empty() -> Arc<Self> {
        Arc::new(Self { items: vec![], epoch: 0, revision: 0, bookmark: Box::new(()) })
    }
    /// Approximate memory held, for cache limits.
    pub fn weight(&self) -> usize {
        self.items.iter().map(|item| item.weight()).sum()
    }
}

#[derive(Clone, Debug)]
pub struct AgentPage {
    pub agent_id: Arc<str>,
    pub title: String,
    pub name: Option<String>,
    pub role: Option<String>,
    pub status: crate::WorkStatus,
    /// Its assignment. Empty when the harness keeps it private.
    pub prompt: String,
    pub model: Option<String>,
    pub context: Option<crate::ContextUsage>,
    /// Oldest first.
    pub items: Vec<Arc<Item>>,
    /// Cursor for the page before this one.
    pub before: Option<String>,
    /// The agent exists but has written nothing yet.
    pub starting: bool,
    /// Some of its history is known to be missing.
    pub partial: bool,
    /// Its final report, when the transcript lacks it.
    pub reported: Option<String>,
}
