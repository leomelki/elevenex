//! Conversations with agents: everything that is the same for all of them.
//!
//! [`Sessions`] is the service. Behind it each conversation that is in use has
//! one actor, which owns its agent, turn, queue, decisions and settings.
//! Adapters translate a protocol, `chat` displays, `server` and `mcp` expose;
//! none of them decides when a prompt is sent or whether it was.

mod actor;
mod archive;
mod choice;
mod delegate;
mod envelope;
mod host;
mod hub;
mod images;
mod ledger;
mod prefs;
mod prompt;
mod recover;
mod row;
mod sessions;
mod tail;
mod title;
mod token;
mod view;
mod wait;

pub use archive::{ArchivedBy, Consent};
pub use choice::{Preset, Presets};
pub use delegate::{Address, GoalRole, Handoff, Message, NewChild};
pub use envelope::{
    Attachment, Envelope, Guidance, Mention, Outcome, Purpose, Sender, UPDATES, Update,
};
pub use host::{Limits, Options, Place, TurnEnd, TurnObserver, TurnRef, Workplace};
pub use ledger::Assignment;
pub use prefs::Preferences;
pub use prompt::{
    Draft, Mode, Origin, PROMPT_BYTES, PromptState, Queued, QueuedImage, Receipt, Undelivered,
};
pub use row::threads::{Thread, ThreadPage, ThreadQuery, ThreadTask, ThreadView};
pub use row::{Brief, Children, ListQuery, NamedBy, Outline, Page, Row, Status, View};
pub use sessions::{By, New, Sessions};
pub use tail::{Anchor, Change, Cursor, Entry, Read, Spot, overlay};
pub use view::{
    Activity, AgentState, Completion, CompletionKind, Live, Phase, Settings, SettingsChange,
    Snapshot, Turn,
};
pub use wait::{Happened, Happening, Wait, Waited};
