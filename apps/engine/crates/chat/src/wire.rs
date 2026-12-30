//! What the desktop receives for one row of a conversation.
//!
//! The contract is `packages/shared/src/session-chat.ts`. Fields are declared
//! in alphabetical order of their JSON names, so that the text we send is the
//! canonical text over which a cached opening is compared (see `reuse`). A test
//! holds every struct here to that.

use base::{Millis, SessionId, TaskId};
use serde::{Serialize, Serializer};
use std::{borrow::Cow, collections::BTreeMap, sync::Arc};

/// Longest text the contract lets a row carry, in UTF-16 units.
pub const ROW_TEXT: usize = 64_000;
/// The same for tool input and output, and for each reply in a folded turn.
pub const PART_TEXT: usize = 16_000;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    #[default]
    User,
    Assistant,
    Thinking,
    ToolUse,
    ToolResult,
    System,
    Error,
}

/// `SessionChatItem`.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Record<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<AgentEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assistant_phase: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changes: Option<ChangeSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_turn: Option<CompletedTurn<'a>>,
    #[serde(skip_serializing_if = "is_false")]
    pub editable: bool,
    pub error: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution: Option<Execution>,
    pub id: Arc<str>,
    pub input: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invocation: Option<Invocation>,
    pub kind: Kind,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub media: Vec<MediaRef>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<MentionRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<Notice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt: Option<Receipt>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender: Option<Sender>,
    pub text: Cow<'a, str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_source: Option<TextSource>,
    pub timestamp: Millis,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_details: Option<Heading>,
    pub tool_id: Option<Arc<str>>,
    pub tool_kind: Option<&'static str>,
    pub tool_name: Option<String>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_changes: Option<ChangeSummary>,
}

/// The whole text of a message whose row holds only the beginning.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TextSource {
    /// SHA-256 of the text in UTF-16LE. The desktop checks it too.
    pub revision: String,
    pub total: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Execution {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
    #[serde(skip_serializing_if = "is_false")]
    pub expected_exit: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interrupted: Option<bool>,
    #[serde(skip_serializing_if = "is_false")]
    pub output_is_text: bool,
}

/// How a tool row reads while its evidence stays here.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Heading {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta: Option<String>,
    pub revision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

/// The result that belongs to a call.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub error: bool,
    pub id: Arc<str>,
    pub tool_details: Heading,
}

/// The call that belongs to a result.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invocation {
    pub id: Arc<str>,
    pub tool_details: Heading,
    pub tool_kind: Option<&'static str>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct MediaRef {
    pub caption: String,
    pub id: String,
    /// The conversation shows it where it appears, not as an attachment.
    pub inline: bool,
    pub kind: MediaKind,
    pub path: String,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Image,
    Video,
    File,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MentionRef {
    pub session_id: SessionId,
    pub title: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct Notice {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inbound: Option<Inbound>,
    pub kind: &'static str,
    pub title: String,
    pub tone: &'static str,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inbound {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<Arc<str>>,
    pub delivery: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "is_false")]
    pub withheld: bool,
}

// Other conversations.

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Selection {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub provider: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRef {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection: Option<Selection>,
    pub session_id: SessionId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<TaskId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sender {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    pub purpose: &'static str,
    pub session: SessionRef,
    /// A message that began a turn of its own.
    #[serde(skip_serializing_if = "is_false")]
    pub starts_turn: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub updates: Vec<Update>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignment_id: Option<i64>,
    pub outcome: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply: Option<String>,
    pub session: SessionRef,
    #[serde(skip_serializing_if = "is_false")]
    pub truncated: bool,
}

/// One use of another agent: launched, messaged, waited for or stopped.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEntry {
    pub at: Millis,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<Millis>,
    #[serde(skip_serializing_if = "is_false")]
    pub failed: bool,
    pub id: Arc<str>,
    pub operation: Operation,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<OperationResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_id: Option<Arc<str>>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum OperationKind {
    #[default]
    Launch,
    Message,
    Wait,
    Stop,
    Read,
    Search,
    Catalog,
    Native,
    NativeWait,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Operation {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub agents: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity: Option<Selection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sessions: Vec<SessionId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(rename = "type")]
    pub kind: OperationKind,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentStatus {
    Pending,
    Running,
    Waiting,
    Paused,
    Completed,
    Stopped,
    Error,
    Unavailable,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub agents: Vec<AgentOutcome>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignment_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply: Option<Reply>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<SessionRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<AgentStatus>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentOutcome {
    pub agent_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub status: AgentStatus,
}
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Reply {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changes: Option<ChangeSummary>,
    pub id: String,
    pub text: String,
    pub truncated: bool,
}

// Changed files.

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum FileStatus {
    #[serde(rename = "A")]
    Added,
    #[serde(rename = "M")]
    Modified,
    #[serde(rename = "D")]
    Deleted,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ChangedFile {
    #[serde(rename = "add")]
    pub added: u64,
    #[serde(rename = "del")]
    pub deleted: u64,
    pub path: String,
    pub status: FileStatus,
}

/// What a turn or a tool call did to files.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeSummary {
    /// Each path once. At most 200; `total` counts them all.
    pub files: Vec<ChangedFile>,
    /// Over all files. Needed when `files` is only a part.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_totals: Option<LineTotals>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
    /// Others worked in the same checkout meanwhile.
    #[serde(skip_serializing_if = "is_false")]
    pub shared: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<ChangeSource>,
    pub total: usize,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct LineTotals {
    #[serde(rename = "add")]
    pub added: u64,
    #[serde(rename = "del")]
    pub deleted: u64,
}
/// Evidence for changes besides comparing the checkout.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ChangeSource {
    /// The agent's own record of its edits.
    Provider,
}

// A finished turn folded into its prompt.

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletedTurn<'a> {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub agents: Vec<AgentEntry>,
    pub before_reply: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changes: Option<ChangeSummary>,
    pub counts: BTreeMap<&'static str, usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<Seconds>,
    pub end_id: Arc<str>,
    #[serde(skip_serializing_if = "is_zero")]
    pub events: usize,
    pub failures: usize,
    #[serde(skip_serializing_if = "is_false")]
    pub interrupted: bool,
    pub reply: Vec<Record<'a>>,
    pub revision: String,
    pub total: usize,
}

/// Milliseconds, sent in seconds and spelled as JavaScript spells them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Seconds(pub i64);
impl Serialize for Seconds {
    fn serialize<S: Serializer>(&self, ser: S) -> Result<S::Ok, S::Error> {
        if self.0 % 1000 == 0 {
            ser.serialize_i64(self.0 / 1000)
        } else {
            ser.serialize_f64(self.0 as f64 / 1000.0)
        }
    }
}

/// One line of a folded turn's activity.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolLine {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<AgentEntry>,
    #[serde(skip_serializing_if = "is_false")]
    pub error: bool,
    pub id: Arc<str>,
    pub kind: &'static str,
    pub label: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub media: Vec<MediaRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_id: Option<Arc<str>>,
    pub tool_kind: Option<&'static str>,
    pub tool_name: Option<String>,
}
/// Pictures a call returned, at the place where the result arrived.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaLine {
    pub call_id: Arc<str>,
    pub id: Arc<str>,
    pub kind: &'static str,
    pub media: Vec<MediaRef>,
}

#[expect(clippy::trivially_copy_pass_by_ref, reason = "serde passes a reference")]
pub fn is_false(value: &bool) -> bool {
    !value
}
#[expect(clippy::trivially_copy_pass_by_ref, reason = "serde passes a reference")]
fn is_zero(value: &usize) -> bool {
    *value == 0
}
