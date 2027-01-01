//! Projects, repositories, tasks and the checkouts tasks work in.
//!
//! A task owns a branch and a checkout. [`Work`] accepts one at once and gets
//! its checkout ready in the background; finishing stops what runs in it and
//! gives the checkout back to a pool, or keeps it if there is anything in it
//! that exists nowhere else.
//!
//! ```text
//!             ┌──────── retry ─────────┐
//!             ▼                        │
//!  create ► preparing ───────────► failed ◄─── folder gone, closing stuck
//!             │  ▲                     │
//!             ▼  └── reopen ──┐        │ finish
//!           ready ─► finishing ─► finished
//! ```
//!
//! Every arrow is one row changed in one transaction, and says what it expects
//! to find. What happens on disk happens between two of them, after the first
//! has recorded what is about to be done. That is how a crash at any point ends
//! in a state the next start can continue from.
//!
//! A task can be made for a person's first message, which it then holds until
//! its checkout can take it (`held`). [`Work::home_for`] says which repository
//! such a message is about, and [`Work::repositories`] finds those of a machine.
//!
//! What runs in a checkout belongs to crates above this one. They register a
//! [`base::TaskResource`], and [`Conversations`] for what only conversations know.

mod actions;
mod branches;
mod checkout;
mod find;
mod finish;
mod held;
mod hooks;
mod project;
mod setup;
mod summary;
mod task;
#[cfg(test)]
mod tests;
mod text;
mod work;

pub use actions::{Hold, Phase, Working};
pub use branches::{BranchChoice, BranchSearch};
pub use checkout::{Checkout, PoolEntry, PoolState, Pooled};
pub use find::{FoundRepository, History, Home, Places, Repositories, Wanted};
pub use finish::{ClosePreview, Consent, Kept};
pub use held::{HeldStart, NewStart, StartState, Started, TaskStart};
pub use hooks::{Changed, CheckoutWatcher, Conversations, Hooks, Later, Moved, Watched};
pub use project::{
    Appearance, Hue, Image, Look, NewProject, Page, Project, ProjectChange, ProjectDetail,
    Repository, Source,
};
pub use setup::{NewTask, Recovery, Retry, StartWith};
pub use summary::{Follow, GitSummary};
pub use task::{
    IssueCode, SetupIssue, Stage, State, Step, Task, TaskFacts, TaskMatch, TaskQuery,
    WorkspaceRecovery,
};
pub use work::{Limits, Options, Work};
