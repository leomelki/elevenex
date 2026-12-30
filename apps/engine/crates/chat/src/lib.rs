//! Conversations as the desktop shows them.
//!
//! [`Chat`] turns what an agent saved and what it reports live into rows, folds
//! finished turns, and keeps every reader up to date from a cursor. It decides
//! nothing about prompts or agents; commands end in `session`.
//!
//! ```text
//!  harness::Timeline ─┐                                     ┌─► Viewer::next   (stream)
//!                     ├─► feed::model ─► window ─► project ─┼─► Chat::open, before, after
//!  session::Live ─────┘   one order      bounds     rows    └─► activity, tool, content, …
//! ```
//!
//! The replies are the contract in `packages/shared/src/session-chat.ts` and
//! serialize to exactly that.

mod agent;
mod changes;
mod chat;
mod command;
mod context;
mod feed;
mod folded;
mod lists;
mod ports;
mod project;
mod read;
mod reuse;
mod row;
mod state;
#[cfg(test)]
mod testing;
mod text;
mod transcript;
mod window;
mod wire;

pub use agent::AgentReply;
pub use chat::{Chat, Options};
pub use command::{Action, Command, Delivery, PromptEdit, Reply, Theme, Verdict, is_delivery_id};
pub use context::Limits;
pub use feed::{Event, Page, Update, Viewer};
pub use lists::Commands;
pub use ports::{
    Changes, ChangesPage, ChangesRead, Edit, Exchange, FileLines, Line, LineKind, MediaFile,
    MediaFiles, TurnChange,
};
pub use read::{
    Content, ContentRead, Media, Part, ToolDetails, ToolRead, ToolRef, TurnActivity,
    TurnChangesPage,
};
pub use state::CatalogReply;
pub use transcript::Transcript;
pub use wire::{ChangeSource, ChangeSummary, ChangedFile, FileStatus, LineTotals, TextSource};
