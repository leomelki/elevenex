//! The provider-neutral conversation model.
//!
//! An adapter crate implements [`Harness`] (the installed agent) and
//! [`Conversation`] (one live conversation). It translates; it does not decide.
//! Queueing, retries, receipts and UI state live in `session`, once.
//!
//! Saved history and live events use the same [`Item`] type and the same ids.
//! That is what lets `chat` merge them without guessing.

pub mod driver;
mod event;
pub mod form;
mod item;
mod json;
pub mod jsonl;
mod run;
mod servers;
pub mod shell;
pub mod testing;
pub mod tool;

pub use event::{
    Answer, Ask, AskKind, Choice, ContextUsage, Decision, Event, Events, ModelQuota, Outcome,
    PlanUsage, Question, Quota, QuotaStatus, Settings, UsageWindow, Work, WorkKind, WorkStatus,
};
pub use item::{
    Body, Delivery, Execution, Image, Inbound, Item, ItemId, NativeAgent, Notice, NoticeKind,
    Phase, Tone, ToolCall, ToolResult, UserMessage,
};
pub use json::Json;
pub use run::{
    AgentPage, Capabilities, Catalog, Command, Conversation, Cut, Fork, Harness, Info, Launch,
    ManagedAccess, Mcp, Model, OneShot, Prompt, PromptImage, Saved, Selection, SendError, Timeline,
    UNRESTRICTED,
};
pub use servers::{ServerPool, SharedServers};
pub use tool::ToolKind;

/// A boxed future, so the traits work behind `dyn`.
pub type Later<'a, T> = std::pin::Pin<Box<dyn Future<Output = T> + Send + 'a>>;
