//! A conversation message, as Claude Code streams it and as it saves it.
//!
//! Both forms carry the same ids and differ in a few spellings, so one
//! translation serves both.

use base::Millis;
use serde::Deserialize;
use serde_json::value::RawValue;
use std::borrow::Cow;

#[derive(Deserialize)]
pub struct Record<'a> {
    #[serde(rename = "type")]
    pub kind: &'a str,
    pub subtype: Option<&'a str>,
    pub uuid: Option<&'a str>,
    #[serde(rename = "parentUuid")]
    pub parent: Option<&'a str>,
    pub timestamp: Option<&'a str>,
    #[serde(borrow)]
    pub message: Option<Message<'a>>,
    #[serde(borrow)]
    pub origin: Option<Origin<'a>>,
    /// The program that recorded it, such as `cli` or `sdk-cli`.
    pub entrypoint: Option<&'a str>,
    /// Which block of the API message this is. Saved only; while streaming,
    /// the surrounding events say so.
    #[serde(rename = "apiBlockIndex")]
    pub block: Option<usize>,
    #[serde(borrow)]
    pub attachment: Option<&'a RawValue>,
    #[serde(borrow)]
    pub content: Option<&'a RawValue>,

    #[serde(rename = "isSidechain")]
    sidechain: Option<bool>,
    #[serde(rename = "agentId", alias = "agent_id")]
    pub agent: Option<&'a str>,
    #[serde(rename = "isCompactSummary")]
    summary: Option<bool>,
    #[serde(rename = "isMeta")]
    meta: Option<bool>,
    #[serde(rename = "isSynthetic")]
    synthetic: Option<bool>,
    #[serde(rename = "isApiErrorMessage", alias = "is_api_error_message")]
    api_error: Option<bool>,
    #[serde(borrow, rename = "toolUseResult", alias = "tool_use_result")]
    pub outcome: Option<&'a RawValue>,
    #[serde(borrow, rename = "commandRun", alias = "local_command_run")]
    pub command: Option<CommandRun<'a>>,
    aborted: Option<bool>,
    #[serde(rename = "local_command_source")]
    command_output: Option<serde::de::IgnoredAny>,

    // A mark that the conversation was taken back to before `cut`.
    rewound: Option<bool>,
    #[serde(rename = "cutUuid")]
    cut: Option<&'a str>,
}

impl<'a> Record<'a> {
    pub fn read(line: &'a [u8]) -> Option<Self> {
        serde_json::from_slice(line).ok()
    }
    pub fn at(&self) -> Millis {
        self.timestamp.and_then(Millis::parse).unwrap_or_else(Millis::now)
    }
    /// Part of a subagent's own conversation.
    pub fn is_sidechain(&self) -> bool {
        self.sidechain == Some(true)
    }
    /// Written by Claude Code for the model, not by a person.
    pub fn is_meta(&self) -> bool {
        self.meta == Some(true) || self.synthetic == Some(true)
    }
    pub fn is_summary(&self) -> bool {
        self.summary == Some(true)
    }
    pub fn is_api_error(&self) -> bool {
        self.api_error == Some(true)
    }
    /// The turn was stopped while this was being written. Live only.
    pub fn is_aborted(&self) -> bool {
        self.aborted == Some(true)
    }
    /// The answer to a slash command, which no model wrote.
    pub fn is_command_output(&self) -> bool {
        self.command_output.is_some()
    }
    /// Claude Code began a turn by itself, to deal with this news.
    pub fn starts_turn(&self) -> bool {
        self.kind == "user"
            && self.origin.as_ref().is_some_and(|origin| {
                matches!(
                    origin.kind,
                    Some("task-notification" | "peer" | "channel" | "coordinator")
                )
            })
    }
    /// The first message that a rewind took out of the conversation.
    pub fn rewound_to(&self) -> Option<&'a str> {
        self.cut.filter(|_| self.rewound == Some(true))
    }
}

#[derive(Deserialize)]
pub struct Message<'a> {
    pub id: Option<&'a str>,
    pub model: Option<&'a str>,
    #[serde(borrow)]
    pub content: Option<&'a RawValue>,
    pub stop_reason: Option<&'a str>,
}

impl<'a> Message<'a> {
    pub fn blocks(&self) -> Vec<Block<'a>> {
        self.content.map(Block::list).unwrap_or_default()
    }
}

/// Token counts of one request.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
pub struct Usage {
    pub input_tokens: Option<u64>,
    pub cache_creation_input_tokens: Option<u64>,
    pub cache_read_input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
}

#[derive(Deserialize)]
pub struct Origin<'a> {
    pub kind: Option<&'a str>,
    #[serde(borrow)]
    pub name: Option<Cow<'a, str>>,
    #[serde(borrow)]
    pub from: Option<Cow<'a, str>>,
    #[serde(borrow)]
    pub server: Option<Cow<'a, str>>,
    #[serde(borrow)]
    pub body: Option<Cow<'a, str>>,
    #[serde(rename = "senderTaskId")]
    pub sender: Option<&'a str>,
    #[serde(rename = "runId")]
    pub run: Option<&'a str>,
}

#[derive(Deserialize)]
pub struct CommandRun<'a> {
    #[serde(borrow)]
    pub command: Option<Cow<'a, str>>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Block<'a> {
    #[serde(rename = "type")]
    pub kind: &'a str,
    #[serde(borrow)]
    pub text: Option<Cow<'a, str>>,
    #[serde(borrow)]
    pub thinking: Option<Cow<'a, str>>,
    pub id: Option<&'a str>,
    #[serde(borrow)]
    pub name: Option<Cow<'a, str>>,
    #[serde(borrow)]
    pub input: Option<&'a RawValue>,
    pub tool_use_id: Option<&'a str>,
    #[serde(borrow)]
    pub content: Option<&'a RawValue>,
    pub is_error: Option<bool>,
    #[serde(borrow)]
    pub source: Option<Source<'a>>,
    #[serde(borrow)]
    pub tool_name: Option<Cow<'a, str>>,
}

impl<'a> Block<'a> {
    /// Message content is a list of blocks, or a bare string for one text.
    pub fn list(content: &'a RawValue) -> Vec<Self> {
        let raw = content.get();
        if raw.starts_with('"') {
            let text = serde_json::from_str(raw).ok().map(Cow::Owned);
            return vec![Self { kind: "text", text, ..Self::default() }];
        }
        if let Ok(blocks) = serde_json::from_str(raw) {
            return blocks;
        }
        // One block we cannot read must not hide the others.
        let parts: Vec<&RawValue> = serde_json::from_str(raw).unwrap_or_default();
        parts.into_iter().filter_map(|part| serde_json::from_str(part.get()).ok()).collect()
    }
}

/// An image. `data` stays unread unless it is needed; it can be megabytes.
#[derive(Deserialize)]
pub struct Source<'a> {
    pub media_type: Option<&'a str>,
    #[serde(borrow)]
    pub data: Option<&'a RawValue>,
}

/// What an attachment record holds, for the few kinds that are shown.
#[derive(Deserialize)]
pub struct Attachment<'a> {
    #[serde(rename = "type")]
    pub kind: &'a str,
    // A message that joined a running turn.
    #[serde(borrow)]
    pub prompt: Option<&'a RawValue>,
    pub source_uuid: Option<&'a str>,
    #[serde(borrow)]
    pub origin: Option<Origin<'a>>,
    #[serde(rename = "isMeta")]
    pub meta: Option<bool>,
    #[serde(rename = "runId")]
    pub run: Option<&'a str>,
    // A hook that went wrong.
    #[serde(borrow, rename = "hookName")]
    pub hook: Option<Cow<'a, str>>,
    #[serde(borrow)]
    pub stderr: Option<Cow<'a, str>>,
    #[serde(borrow)]
    pub message: Option<Cow<'a, str>>,
    #[serde(borrow, rename = "blockingError")]
    pub blocking: Option<BlockingError<'a>>,
}
#[derive(Deserialize)]
pub struct BlockingError<'a> {
    #[serde(borrow, rename = "blockingError")]
    pub text: Option<Cow<'a, str>>,
}
