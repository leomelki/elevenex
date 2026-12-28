use crate::{Catalog, Item, ItemId, Json};
use base::{Error, Millis};
use std::sync::Arc;
use tokio::sync::mpsc;

/// What a live conversation reports, in the order it happened.
#[derive(Debug)]
pub enum Event {
    /// The agent named the conversation, or moved it to a new native id.
    /// Reported before any item, and stored before anything else is done.
    Bound {
        native_id: String,
        state: Option<Json>,
    },

    /// A turn is running. Agents also start turns by themselves, for example
    /// when background work reports back; `prompt` is `None` then.
    TurnStarted {
        prompt: Option<Arc<str>>,
    },
    /// Our prompt appears in the conversation as this item. For a steered
    /// prompt this is the proof that the agent read it.
    PromptSeen {
        prompt: Arc<str>,
        item: ItemId,
    },
    /// Add this item at the end, or replace the one with the same id in place.
    Item(Arc<Item>),
    /// Append to the text of an assistant or thinking item already reported.
    Append {
        id: ItemId,
        text: String,
    },
    /// Withdraw an item, such as a partial reply the agent is retrying.
    Remove {
        id: ItemId,
    },
    /// The turn is over and nothing more will arrive for it. Every item in it
    /// has been reported in its final form.
    TurnEnded {
        outcome: Outcome,
    },

    /// The agent is blocked until this is answered.
    Asked(Ask),
    /// The question no longer applies. Answering it now would be an error.
    Withdrawn {
        id: Arc<str>,
    },

    /// All background work, replacing the previous list. Empty when none runs.
    /// Report it from the agent's own registry, not by counting starts and stops.
    Work(Vec<Work>),
    Context(ContextUsage),
    Plan(PlanUsage),
    ModelQuota(ModelQuota),
    /// The settings the agent is really using, when they differ from what was
    /// asked or changed by themselves. `None` fields are unchanged.
    Settings(Settings),
    /// The models this conversation can use changed.
    Catalog(Arc<Catalog>),

    /// The process ended. Always the last event. `Ok` if we closed it or it was
    /// idle and left; `Err` if a turn or background work was lost.
    Closed(Result<(), Error>),
}

/// The adapter's end of the event stream. Sending waits when the session is
/// behind, which in turn slows reading from the agent: memory stays bounded.
#[derive(Clone)]
pub struct Events(mpsc::Sender<Event>, Option<Arc<crate::servers::Lease>>);

impl std::fmt::Debug for Events {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("Events").field(&self.0).finish()
    }
}

impl Events {
    pub fn channel() -> (Self, mpsc::Receiver<Event>) {
        let (sender, receiver) = mpsc::channel(256);
        (Self(sender, None), receiver)
    }
    /// Keep a shared server in use until the driver stops producing events.
    pub(crate) fn holding(mut self, lease: Arc<crate::servers::Lease>) -> Self {
        self.1 = Some(lease);
        self
    }
    /// False when nobody is listening any more; the adapter should shut down.
    pub async fn send(&self, event: Event) -> bool {
        if let (Some(lease), Event::Bound { native_id, .. }) = (&self.1, &event) {
            lease.bound(native_id);
        }
        self.0.send(event).await.is_ok()
    }
    pub async fn item(&self, item: Item) -> bool {
        self.send(Event::Item(Arc::new(item))).await
    }
    pub async fn closed(&self) {
        self.0.closed().await;
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    Done,
    /// Stopped on request.
    Interrupted,
    /// `message` is shown to the person.
    Failed {
        message: String,
    },
}

/// A decision only a person, or a supervising agent, can make.
#[derive(Clone, Debug, PartialEq)]
pub struct Ask {
    pub id: Arc<str>,
    pub at: Millis,
    pub kind: AskKind,
    /// The tool call waiting on it, when there is one.
    pub call_id: Option<Arc<str>>,
    /// The subagent asking, when it is not the main conversation.
    pub agent_id: Option<Arc<str>>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum AskKind {
    Permission {
        title: String,
        description: String,
        input: Json,
        /// The agent can remember the approval for later calls.
        can_always: bool,
    },
    /// The agent presents a plan. Approving leaves plan mode.
    Plan {
        text: String,
    },
    Questions {
        message: String,
        questions: Vec<Question>,
        blocking: bool,
    },
    /// A tool server asks for a yes or no, with nothing to fill in.
    Confirm {
        title: String,
        source: String,
        description: String,
    },
    /// A tool server asks to open a page.
    Link {
        message: String,
        url: String,
    },
    /// A form we cannot present. It can only be declined.
    Unsupported {
        message: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Question {
    pub id: String,
    pub text: String,
    pub multiple: bool,
    pub choices: Vec<Choice>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Choice {
    pub label: String,
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Decision {
    Approve {
        always: bool,
    },
    /// `reason` is passed to the agent.
    Deny {
        reason: Option<String>,
    },
    Answers(Vec<Answer>),
    /// Dismiss a question or form without an answer.
    Decline,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Answer {
    pub question: String,
    pub values: Vec<String>,
}

/// Something running that the turn does not wait for.
#[derive(Clone, Debug, PartialEq)]
pub struct Work {
    /// Stable while it runs, and what `stop_work` takes.
    pub id: Arc<str>,
    pub kind: WorkKind,
    pub title: String,
    /// The latest step or message. Empty when unknown.
    pub detail: String,
    pub status: WorkStatus,
    pub started_at: Option<Millis>,
    /// False while the turn is waiting for it.
    pub background: bool,
    pub can_stop: bool,
    pub can_background: bool,
    /// The tool call that launched it.
    pub call_id: Option<Arc<str>>,
    pub tokens: Option<u64>,
    pub tool_uses: Option<u32>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum WorkKind {
    /// A detached command or other task.
    Task,
    Agent {
        /// What [`crate::Harness::agent`] takes to read its transcript.
        agent_id: Arc<str>,
        name: Option<String>,
        role: Option<String>,
        model: Option<String>,
        effort: Option<String>,
        context: Option<ContextUsage>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkStatus {
    Pending,
    Running,
    Waiting,
    Paused,
    Completed,
    Interrupted,
    Stopped,
    Error,
    Closed,
    /// The harness no longer knows.
    Unavailable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ContextUsage {
    pub tokens: u64,
    pub limit: u64,
}

/// What is left of a subscription. Percentages, because agents meter effort
/// and not messages.
#[derive(Clone, Debug, PartialEq)]
pub struct PlanUsage {
    pub plan: Option<String>,
    pub status: QuotaStatus,
    pub windows: Vec<UsageWindow>,
    pub at: Millis,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QuotaStatus {
    Available,
    Warning,
    Exhausted,
}
#[derive(Clone, Debug, PartialEq)]
pub struct UsageWindow {
    pub id: String,
    pub label: String,
    /// 0 to 100.
    pub remaining: f64,
    pub resets_at: Option<Millis>,
}

/// For providers that meter each model separately.
#[derive(Clone, Debug, PartialEq)]
pub struct ModelQuota {
    pub tier: Option<String>,
    pub models: Vec<Quota>,
    pub at: Millis,
}
#[derive(Clone, Debug, PartialEq)]
pub struct Quota {
    pub model: String,
    pub label: String,
    /// `None` when only exhaustion is reported.
    pub remaining: Option<f64>,
    pub exhausted: bool,
    pub resets_at: Option<Millis>,
}

/// Reported settings. The outer `None` means "no news".
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Settings {
    pub model: Option<Option<String>>,
    pub effort: Option<Option<String>>,
    pub fast: Option<bool>,
    pub permission_mode: Option<String>,
    pub plan: Option<bool>,
}
