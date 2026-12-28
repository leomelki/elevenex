//! What a task is: its row, how it is shown and what a person can edit.

mod edit;
mod issue;
mod list;
mod row;
mod view;

pub(crate) use edit::{draft, name, top};
pub(crate) use issue::{Issue, SavedBase};
pub use issue::{IssueCode, SetupIssue, WorkspaceRecovery};
pub use list::{TaskMatch, TaskQuery};
pub(crate) use row::{FinishRequest, Row, path_text};
pub use view::{Task, TaskFacts};

use serde::{Deserialize, Serialize};

/// Where a person says the work is. The engine never changes it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    Planned,
    #[default]
    Active,
    Waiting,
}

/// Where the engine is with a task.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Preparing,
    Ready,
    Failed,
    Finishing,
    Finished,
}

/// Where preparing is, or stopped.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Step {
    /// Accepted, not begun.
    Queued,
    /// Bringing the base up to date.
    Fetching,
    /// Something else is changing the repository.
    Waiting,
    Checkout,
    Sessions,
    /// Of finishing: the outcome is recorded, the checkout is being released.
    Releasing,
}

/// The enums above are stored under the names clients see.
macro_rules! stored {
    ($name:ident { $($variant:ident = $text:literal),+ $(,)? }) => {
        impl $name {
            pub(crate) fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $text),+ }
            }
            pub(crate) fn parse(text: &str) -> Option<Self> {
                match text { $($text => Some(Self::$variant),)+ _ => None }
            }
        }
    };
}
stored!(Stage { Planned = "planned", Active = "active", Waiting = "waiting" });
stored!(State {
    Preparing = "preparing",
    Ready = "ready",
    Failed = "failed",
    Finishing = "finishing",
    Finished = "finished",
});
stored!(Step {
    Queued = "queued",
    Fetching = "fetching",
    Waiting = "waiting",
    Checkout = "checkout",
    Sessions = "sessions",
    Releasing = "releasing",
});
