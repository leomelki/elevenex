use crate::{Json, ToolKind};
use base::Millis;
use std::{path::PathBuf, sync::Arc};

/// Stable for the life of the conversation, and the same whether the item was
/// streamed live or read from disk later. Derive it from the agent's own ids.
pub type ItemId = Arc<str>;

/// One entry in a conversation, in display order.
#[derive(Clone, Debug, PartialEq)]
pub struct Item {
    pub id: ItemId,
    pub at: Millis,
    pub body: Body,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Body {
    User(UserMessage),
    Assistant {
        text: String,
        phase: Option<Phase>,
        /// The text is a plan awaiting review.
        plan: bool,
    },
    Thinking {
        text: String,
    },
    Call(ToolCall),
    Result(ToolResult),
    /// Something the agent's runtime reported that nobody said.
    Notice(Notice),
    Error {
        text: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    /// Progress spoken while still working.
    Commentary,
    /// The answer to the prompt.
    Final,
}

/// A user-role message. Its text is exactly what the agent received.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct UserMessage {
    pub text: String,
    pub images: Vec<Image>,
    /// The conversation can be cut just before this message, so it can be
    /// edited. False for messages that joined a turn already running.
    pub editable: bool,
    /// It joined the running turn instead of starting one.
    pub steered: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Image {
    /// Base64, present while the message is live.
    Inline {
        mime: Arc<str>,
        data: Arc<str>,
    },
    File {
        mime: Arc<str>,
        path: PathBuf,
    },
    /// In saved history. Read it with [`crate::Harness::image`].
    Saved {
        mime: Arc<str>,
        index: usize,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct ToolCall {
    /// Pairs the call with its result.
    pub call_id: Arc<str>,
    pub kind: ToolKind,
    /// Display name, from [`crate::tool::classify`].
    pub title: Arc<str>,
    /// The agent's own name for the tool.
    pub name: Arc<str>,
    /// Normalized by [`crate::tool::classify`], so readers know the field names.
    pub input: Json,
    /// Set when this call started or addressed one of the agent's own subagents.
    pub agent: Option<NativeAgent>,
}

/// A subagent the harness runs itself, as opposed to an Elevenex session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeAgent {
    pub id: Arc<str>,
    pub model: Option<String>,
    pub status: Option<crate::WorkStatus>,
    pub detail: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ToolResult {
    pub call_id: Arc<str>,
    /// What the agent saw.
    pub text: String,
    pub failed: bool,
    pub images: Vec<Image>,
    /// For commands. Unknown facts stay `None`.
    pub execution: Option<Execution>,
    /// Structured outcome where the agent supplies one, such as a patch.
    pub detail: Option<Json>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Execution {
    pub exit_code: Option<i64>,
    pub cwd: Option<String>,
    pub interrupted: Option<bool>,
    /// `text` is the command's own output, not a wrapper around it.
    pub output_is_text: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Notice {
    pub kind: NoticeKind,
    pub tone: Tone,
    pub title: String,
    /// Further text, without the title.
    pub detail: String,
    pub inbound: Option<Inbound>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoticeKind {
    Skill,
    Interruption,
    Background,
    Compaction,
    Permission,
    Hook,
    Retry,
    Notification,
    Model,
    Agent,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Info,
    Success,
    Warning,
    Danger,
}

/// A message one of the harness's subagents delivered to this conversation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Inbound {
    pub name: Option<String>,
    /// Only when the sender's identity is certain.
    pub agent_id: Option<Arc<str>>,
    pub delivery: Delivery,
    /// The harness kept the text private.
    pub withheld: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Delivery {
    Message,
    Assignment,
    Completed,
    Failed,
    Stopped,
    Unavailable,
}

impl Item {
    /// Rough heap size, for cache weights.
    pub fn weight(&self) -> usize {
        let body = match &self.body {
            Body::User(message) => {
                message.text.len()
                    + message
                        .images
                        .iter()
                        .map(|image| match image {
                            Image::Inline { data, .. } => data.len(),
                            Image::File { .. } | Image::Saved { .. } => 64,
                        })
                        .sum::<usize>()
            }
            Body::Assistant { text, .. } | Body::Thinking { text } | Body::Error { text } => {
                text.len()
            }
            Body::Call(call) => call.input.as_str().len() + call.name.len() + call.title.len(),
            Body::Result(result) => {
                result.text.len() + result.detail.as_ref().map_or(0, |d| d.as_str().len())
            }
            Body::Notice(notice) => notice.title.len() + notice.detail.len(),
        };
        body + self.id.len() + size_of::<Self>()
    }

    /// Whether this message asks for new work rather than joining a turn.
    pub fn starts_turn(&self) -> bool {
        matches!(&self.body, Body::User(message) if !message.steered)
    }
}
