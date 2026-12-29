//! The parts of the app-server protocol we use.
//!
//! Written against the schema `codex app-server generate-ts` prints for
//! 0.171.0. Unknown fields and variants are ignored, because the user updates
//! the CLI on their own schedule.

use serde::{Deserialize, de::DeserializeOwned};
use serde_json::value::RawValue;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ItemKind {
    UserMessage,
    HookPrompt,
    AgentMessage,
    Plan,
    Reasoning,
    CommandExecution,
    FileChange,
    McpToolCall,
    DynamicToolCall,
    CollabAgentToolCall,
    SubAgentActivity,
    WebSearch,
    ImageView,
    ImageGeneration,
    Sleep,
    EnteredReviewMode,
    ExitedReviewMode,
    ContextCompaction,
    #[serde(other)]
    Unknown,
}

/// One entry of a turn. The fields of every kind side by side: the tag decides
/// which are set, and one flat struct parses without buffering.
///
/// Live notifications and saved history carry exactly this same object.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadItem {
    #[serde(rename = "type")]
    pub kind: ItemKind,
    pub id: String,
    pub started_at_ms: Option<i64>,
    pub completed_at_ms: Option<i64>,
    pub text: Option<String>,
    pub phase: Option<String>,
    pub delivery: Option<String>,
    pub questions: Option<Vec<AsyncQuestion>>,
    pub client_id: Option<String>,
    /// Message parts for a user, plain strings for reasoning.
    pub content: Option<Box<RawValue>>,
    pub summary: Option<Vec<String>>,
    pub fragments: Option<Vec<Fragment>>,
    pub command: Option<String>,
    pub cwd: Option<String>,
    pub process_id: Option<String>,
    pub command_actions: Option<Box<RawValue>>,
    pub aggregated_output: Option<String>,
    pub exit_code: Option<i64>,
    pub status: Option<String>,
    pub changes: Option<Vec<Change>>,
    pub server: Option<String>,
    pub tool: Option<String>,
    pub arguments: Option<Box<RawValue>>,
    pub result: Option<Box<RawValue>>,
    pub error: Option<Message>,
    pub content_items: Option<Box<RawValue>>,
    pub success: Option<bool>,
    pub receiver_thread_ids: Option<Vec<String>>,
    pub agents_states: Option<Box<RawValue>>,
    pub prompt: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    #[serde(rename = "kind")]
    pub activity: Option<String>,
    pub agent_thread_id: Option<String>,
    pub agent_path: Option<String>,
    pub query: Option<String>,
    pub action: Option<Box<RawValue>>,
    pub results: Option<Box<RawValue>>,
    pub path: Option<String>,
    pub saved_path: Option<String>,
    pub revised_prompt: Option<String>,
    pub failure: Option<Box<RawValue>>,
    pub duration_ms: Option<i64>,
    pub review: Option<String>,
}

impl ThreadItem {
    pub fn is(&self, status: &str) -> bool {
        self.status.as_deref() == Some(status)
    }
}

#[derive(Debug, Deserialize)]
pub struct Fragment {
    pub text: Option<String>,
}
#[derive(Debug, Deserialize)]
pub struct Message {
    pub message: String,
}
#[derive(Clone, Debug, Deserialize)]
pub struct AsyncQuestion {
    pub title: String,
    pub options: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
pub struct Change {
    pub path: String,
    pub kind: ChangeKind,
    #[serde(default)]
    pub diff: String,
}
#[derive(Debug, Deserialize)]
pub struct ChangeKind {
    /// `add`, `delete` or `update`.
    #[serde(rename = "type")]
    pub name: String,
    pub move_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub id: String,
    /// Kept as text so that one entry we cannot read does not lose the turn.
    #[serde(default)]
    pub items: Vec<Box<RawValue>>,
    pub status: String,
    pub error: Option<TurnError>,
    /// Seconds.
    pub started_at: Option<i64>,
    pub completed_at: Option<i64>,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnError {
    pub message: String,
    pub additional_details: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Page<T> {
    pub data: Vec<T>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub turn_id: String,
    pub item: Box<RawValue>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Thread {
    pub id: String,
    pub environments: Option<serde_json::Value>,
    pub forked_from_id: Option<String>,
    pub parent_thread_id: Option<String>,
    #[serde(default)]
    pub preview: String,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub status: ThreadStatus,
    pub path: Option<String>,
    /// Seconds.
    pub created_at: Option<i64>,
    pub agent_nickname: Option<String>,
    pub agent_role: Option<String>,
    pub source: Option<Box<RawValue>>,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadStatus {
    #[serde(rename = "type")]
    pub name: String,
    #[serde(default)]
    pub active_flags: Vec<String>,
}
#[derive(Debug, Deserialize)]
pub struct ThreadReply {
    pub thread: Thread,
}

/// The reply to `thread/start` and `thread/resume`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub thread: Thread,
    pub model: String,
    pub reasoning_effort: Option<String>,
    // Missing fields are compatible with ordinary sessions. Managed work
    // requires an affirmative acknowledgement of the requested constraints.
    pub cwd: Option<std::path::PathBuf>,
    pub sandbox: Option<serde_json::Value>,
    pub approval_policy: Option<serde_json::Value>,
    pub approvals_reviewer: Option<String>,
    pub runtime_workspace_roots: Option<Vec<std::path::PathBuf>>,
    pub instruction_sources: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
pub struct TurnReply {
    pub turn: TurnId,
}
#[derive(Debug, Deserialize)]
pub struct TurnId {
    pub id: String,
}

/// `turn/settings/update` in Codex 0.177. A completed turn is a successful
/// no-op. Its successor already has the new thread settings.
#[derive(Debug, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum TurnSettingsUpdate {
    Applied,
    TargetUnavailable,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Terminal {
    pub item_id: String,
    pub process_id: String,
    pub command: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub total: TokenCount,
    pub last: TokenCount,
    pub model_context_window: Option<u64>,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenCount {
    pub total_tokens: u64,
}

/// Every notification parameter we read, side by side like [`ThreadItem`].
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    #[serde(default)]
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub item_id: Option<String>,
    pub delta: Option<String>,
    pub summary_index: Option<u32>,
    pub item: Option<Box<RawValue>>,
    pub turn: Option<Turn>,
    pub status: Option<ThreadStatus>,
    pub token_usage: Option<TokenUsage>,
    pub error: Option<TurnError>,
    #[serde(default)]
    pub will_retry: bool,
    pub plan: Option<Vec<PlanStep>>,
    pub request_id: Option<Box<RawValue>>,
    pub to_model: Option<String>,
    pub from_model: Option<String>,
    pub thread_settings: Option<ThreadSettings>,
}
#[derive(Clone, Debug, PartialEq, Deserialize, serde::Serialize)]
pub struct PlanStep {
    pub step: String,
    pub status: String,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSettings {
    pub model: String,
    pub effort: Option<String>,
    pub service_tier: Option<String>,
    pub collaboration_mode: Option<CollaborationMode>,
}
#[derive(Debug, Deserialize)]
pub struct CollaborationMode {
    pub mode: String,
}

/// Parse something Codex sent, or log and drop it. For parts whose loss is
/// better than losing what surrounds them.
pub fn lenient<T: DeserializeOwned>(raw: &RawValue) -> Option<T> {
    serde_json::from_str(raw.get())
        .inspect_err(|error| tracing::warn!(%error, "skipped an unreadable Codex record"))
        .ok()
}
