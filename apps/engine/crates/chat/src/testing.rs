//! Short ways to write conversations in tests.

use crate::{
    changes::TurnChanges,
    ports::{Changes, ChangesPage, ChangesRead, Exchange, TurnChange},
    project::Projector,
    transcript::Transcript,
    wire::{ChangeSummary, ChangedFile, FileStatus},
};
use base::{Error, Millis, Result, SessionId};
use harness::{
    Body, Execution, Item, ItemId, Json, Later, NativeAgent, Notice, NoticeKind, Phase, Timeline,
    Tone, ToolCall, ToolKind, ToolResult, UserMessage, WorkStatus,
};
use serde_json::{Value, json};
use std::{path::Path, sync::Arc};

/// An item said in this minute.
pub fn item(id: &str, minute: i64, body: Body) -> Arc<Item> {
    Arc::new(Item { id: id.into(), at: Millis(1_800_000_000_000 + minute * 60_000), body })
}
pub fn user(text: &str) -> Body {
    Body::User(UserMessage { text: text.into(), editable: true, ..UserMessage::default() })
}
pub fn answer(text: &str) -> Body {
    Body::Assistant { text: text.into(), phase: Some(Phase::Final), plan: false }
}
pub fn aside(text: &str) -> Body {
    Body::Assistant { text: text.into(), phase: Some(Phase::Commentary), plan: false }
}
pub fn call(id: &str, kind: ToolKind, input: &Value) -> Body {
    Body::Call(ToolCall {
        call_id: id.into(),
        kind,
        title: "Tool".into(),
        name: kind.as_str().into(),
        input: Json::from_value(input),
        agent: None,
    })
}
pub fn native(id: &str, verb: &str, agent: &str, status: Option<WorkStatus>) -> Body {
    let kind = if verb == "task" { ToolKind::Agent } else { ToolKind::AgentMessage };
    let Body::Call(call) = call(id, kind, &json!({ "description": agent, "message": "More" }))
    else {
        unreachable!()
    };
    let agent = NativeAgent { id: agent.into(), model: None, status, detail: None };
    Body::Call(ToolCall { name: verb.into(), agent: Some(agent), ..call })
}
pub fn result(id: &str, text: &str, exit: Option<i64>) -> Body {
    Body::Result(ToolResult {
        call_id: id.into(),
        text: text.into(),
        failed: exit.is_some_and(|code| code != 0),
        images: vec![],
        execution: exit.map(|code| Execution { exit_code: Some(code), ..Execution::default() }),
        detail: None,
    })
}
pub fn notice(kind: NoticeKind, tone: Tone, title: &str) -> Body {
    Body::Notice(Notice { kind, tone, title: title.into(), detail: String::new(), inbound: None })
}

pub fn timeline(items: Vec<Arc<Item>>) -> Arc<Timeline> {
    Arc::new(Timeline { items, epoch: 1, revision: 1, bookmark: Box::new(()) })
}
pub fn view(items: Vec<Arc<Item>>) -> Transcript {
    Transcript::new(timeline(items))
}

/// Edits say what they did; nothing else is on record.
pub struct Edits;
impl Changes for Edits {
    fn turns(&self, _: SessionId) -> Later<'_, Result<Vec<(ItemId, TurnChange)>>> {
        Box::pin(async { Ok(vec![]) })
    }
    fn page(&self, _: SessionId, _: Exchange, _: ChangesRead) -> Later<'_, Result<ChangesPage>> {
        Box::pin(async { Err(Error::not_found("Nothing is on record.")) })
    }
    fn reported(&self, calls: &[(&ToolCall, &ToolResult)], _: &Path) -> Option<ChangeSummary> {
        let input = calls.iter().map(|(call, _)| call.input.value());
        let paths = input.filter_map(|input| Some(input["file_path"].as_str()?.to_owned()));
        let files: Vec<_> = paths.flat_map(|path| changed(&path).files).collect();
        let total = files.len();
        (total > 0).then(|| ChangeSummary { files, total, ..ChangeSummary::default() })
    }
}
pub fn changed(path: &str) -> ChangeSummary {
    let file =
        ChangedFile { added: 1, deleted: 0, path: path.into(), status: FileStatus::Modified };
    ChangeSummary { files: vec![file], total: 1, ..ChangeSummary::default() }
}
pub fn on_record(id: &str, path: &str) -> TurnChanges {
    let change = TurnChange { unknown: false, summary: changed(path) };
    TurnChanges::from_iter([(id.into(), change)])
}

pub fn projector() -> Projector<'static> {
    let (uploads, root) = (Path::new("/uploads"), Path::new("/checkout"));
    Projector { harness: "fake", can_edit: true, uploads, changes: &Edits, root }
}
