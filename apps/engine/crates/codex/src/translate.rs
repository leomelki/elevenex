//! Codex's items in the shared vocabulary.
//!
//! A live item and the same item in saved history are the same JSON object, so
//! one translation serves both. That is what makes their ids and contents
//! agree, rather than two readers that have to be kept in step.
//!
//! Ids read `turn/item`. Codex only promises item ids to be unique within a
//! turn, and the turn is what forking and reading a single item ask for.

use crate::{
    crew::finished,
    wire::{Change, ItemKind, ThreadItem, Turn},
};
use base::Millis;
use harness::{
    Body, Delivery, Execution, Image, Inbound, Item, ItemId, Json, NativeAgent, Notice, NoticeKind,
    Phase, Tone, ToolCall, ToolResult, UserMessage, WorkStatus, tool,
};
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use std::{borrow::Cow, path::PathBuf, sync::Arc};

pub fn item_id(turn: &str, item: &str) -> ItemId {
    format!("{turn}/{item}").into()
}
/// The result of a call is an item of its own.
pub fn result_id(call: &str) -> ItemId {
    format!("{call}{RESULT}").into()
}
/// The turn and Codex's own item id.
pub fn split_id(id: &str) -> Option<(&str, &str)> {
    let (turn, rest) = id.split_once('/')?;
    Some((turn, rest.strip_suffix(RESULT).unwrap_or(rest)))
}
const RESULT: &str = "/result";
pub const DECLINED: &str = "This was not allowed.";

/// Where an item stands, which the item itself does not say.
#[derive(Clone, Copy)]
pub struct Place<'a> {
    pub turn: &'a str,
    /// Nothing but housekeeping came before it in this turn.
    pub first: bool,
    /// Keep picture data in the item instead of a reference to saved history.
    pub live: bool,
}

impl Place<'_> {
    fn id(&self, item: &ThreadItem) -> ItemId {
        item_id(self.turn, &item.id)
    }
}

/// Something a tool did, and therefore has a result once it is complete.
pub fn is_tool(kind: ItemKind) -> bool {
    use ItemKind as K;
    matches!(
        kind,
        K::CommandExecution
            | K::FileChange
            | K::McpToolCall
            | K::DynamicToolCall
            | K::CollabAgentToolCall
            | K::WebSearch
            | K::ImageView
            | K::ImageGeneration
            | K::Sleep
    )
}

/// Not part of the exchange, so a prompt after it still comes first.
pub fn is_housekeeping(kind: ItemKind) -> bool {
    matches!(kind, ItemKind::ContextCompaction | ItemKind::HookPrompt | ItemKind::Unknown)
}

/// What to show when the item starts. `None` for what a person need not see.
pub fn opening(item: &ThreadItem, place: Place<'_>, at: Millis) -> Option<Item> {
    use ItemKind as K;
    let body = match item.kind {
        K::UserMessage => {
            let (text, images) = user_content(item, place.live);
            let (editable, steered) = (place.first, !place.first);
            Body::User(UserMessage { text, images, editable, steered })
        }
        K::AgentMessage | K::Plan => {
            let text = item.text.clone().filter(|text| !text.trim().is_empty())?;
            Body::Assistant { text, phase: phase(item), plan: item.kind == K::Plan }
        }
        K::ExitedReviewMode => {
            Body::Assistant { text: item.review.clone()?, phase: Some(Phase::Final), plan: false }
        }
        K::Reasoning => Body::Thinking { text: reasoning(item)? },
        K::SubAgentActivity => activity(item, place)?,
        K::ContextCompaction => notice(NoticeKind::Compaction, Tone::Info, "Context compacted", ""),
        K::EnteredReviewMode => {
            notice(NoticeKind::Notification, Tone::Info, "Code review started", "")
        }
        K::HookPrompt => {
            let parts = item.fragments.iter().flatten().filter_map(|part| part.text.as_deref());
            let text = parts.collect::<Vec<_>>().join("\n\n");
            notice(NoticeKind::Hook, Tone::Info, "A hook added instructions", &text)
        }
        kind if is_tool(kind) => Body::Call(call(item, place)),
        _ => return None,
    };
    Some(Item { id: place.id(item), at, body })
}

/// What a finished tool produced.
pub fn outcome(item: &ThreadItem, place: Place<'_>, at: Millis) -> Option<Item> {
    use ItemKind as K;
    let mut result = ToolResult {
        call_id: place.id(item),
        text: String::new(),
        failed: item.is("failed") || item.is("declined"),
        images: Vec::new(),
        execution: None,
        detail: None,
    };
    match item.kind {
        _ if item.is("declined") => result.text = DECLINED.into(),
        K::CommandExecution => {
            result.text = item.aggregated_output.clone().unwrap_or_default();
            result.failed |= item.exit_code.is_some_and(|code| code != 0);
            // Codex reports -1 for a command that was ended from outside.
            let exit_code = item.exit_code.filter(|code| *code != -1);
            result.execution = Some(Execution {
                exit_code,
                cwd: item.cwd.clone(),
                interrupted: exit_code.is_none().then_some(true),
                output_is_text: true,
            });
        }
        K::FileChange => {
            let lines = item.changes.iter().flatten();
            let lines = lines.map(|change| format!("{}: {}", change.kind.name, change.path));
            result.text = lines.collect::<Vec<_>>().join("\n");
        }
        K::McpToolCall | K::DynamicToolCall => {
            result.failed |= item.success == Some(false) || item.error.is_some();
            result.text = match &item.error {
                Some(error) => error.message.clone(),
                None => tool_text(item),
            };
        }
        K::CollabAgentToolCall => {
            let states = item.agents_states.as_deref().filter(|raw| raw.get() != "{}");
            result.detail = states.map(Json::from_raw);
        }
        K::WebSearch => result.detail = item.results.as_deref().map(Json::from_raw),
        K::ImageGeneration => result.failed |= item.failure.is_some(),
        K::ImageView | K::Sleep => {}
        // Starting or messaging an agent is over at once. Its work is not.
        K::SubAgentActivity
            if matches!(item.activity.as_deref(), Some("started" | "interacted")) => {}
        _ => return None,
    }
    result.images = images(item, place.live);
    let id = result_id(&place.id(item));
    Some(Item { id, at, body: Body::Result(result) })
}

/// How a turn ended, when that is worth a line in the conversation.
pub fn ending(turn: &Turn, at: Millis) -> Option<Item> {
    let (suffix, body) = match turn.status.as_str() {
        "interrupted" => ("stopped", notice(NoticeKind::Interruption, Tone::Info, "Stopped", "")),
        "failed" => ("error", Body::Error { text: failure(turn) }),
        _ => return None,
    };
    Some(Item { id: item_id(&turn.id, suffix), at, body })
}
pub fn failure(turn: &Turn) -> String {
    let Some(error) = &turn.error else { return "Codex could not finish this turn.".into() };
    match error.additional_details.as_deref().map(str::trim) {
        Some(more) if !more.is_empty() && !error.message.contains(more) => {
            format!("{}\n\n{more}", error.message)
        }
        _ => error.message.clone(),
    }
}

/// Codex gives this in seconds. Saved history has nothing better, and both
/// have to agree.
pub fn ended_at(turn: &Turn) -> Millis {
    turn.completed_at.or(turn.started_at).map_or_else(Millis::now, |at| Millis(at * 1000))
}

/// Note on the call that started an agent how the agent ended. True if that
/// changed it.
pub fn settle(call: &mut Item, news: Delivery) -> bool {
    let status = match news {
        Delivery::Completed => finished("completed"),
        Delivery::Stopped => WorkStatus::Interrupted,
        Delivery::Failed => WorkStatus::Error,
        Delivery::Unavailable => WorkStatus::Unavailable,
        Delivery::Message | Delivery::Assignment => return false,
    };
    let Body::Call(started) = &mut call.body else { return false };
    let Some(agent) = &mut started.agent else { return false };
    agent.status.replace(status) != Some(status)
}

pub fn notice(kind: NoticeKind, tone: Tone, title: &str, detail: &str) -> Body {
    Body::Notice(Notice {
        kind,
        tone,
        title: title.to_owned(),
        detail: detail.to_owned(),
        inbound: None,
    })
}

pub fn phase(item: &ThreadItem) -> Option<Phase> {
    match item.phase.as_deref() {
        Some("commentary") => Some(Phase::Commentary),
        Some("final_answer") => Some(Phase::Final),
        _ => None,
    }
}

fn reasoning(item: &ThreadItem) -> Option<String> {
    let text = |parts: &[String]| {
        let joined = parts.join("\n\n");
        (!joined.trim().is_empty()).then_some(joined)
    };
    item.summary.as_deref().and_then(text).or_else(|| {
        let raw: Vec<String> = serde_json::from_str(item.content.as_deref()?.get()).ok()?;
        text(&raw)
    })
}

fn call(item: &ThreadItem, place: Place<'_>) -> ToolCall {
    let (name, input) = request(item);
    let tool = tool::classify(&name, input);
    let receiver = item.receiver_thread_ids.iter().flatten().next();
    ToolCall {
        call_id: place.id(item),
        kind: tool.kind,
        title: tool.title.into(),
        name: name.into(),
        input: Json::from_value(&tool.input),
        agent: receiver.map(|id| NativeAgent {
            id: id.as_str().into(),
            model: item.model.clone(),
            status: None,
            detail: None,
        }),
    }
}

/// The tool and what it was asked, before both are put in common terms.
pub fn request(item: &ThreadItem) -> (Cow<'_, str>, Value) {
    use ItemKind as K;
    let value = |raw: &Option<Box<RawValue>>| -> Value {
        raw.as_deref().and_then(|raw| serde_json::from_str(raw.get()).ok()).unwrap_or_default()
    };
    match item.kind {
        K::CommandExecution => {
            let command = item.command.as_deref().unwrap_or_default();
            let mut input = json!({ "command": command, "cwd": item.cwd });
            if item.command_actions.is_some() {
                input["commandActions"] = value(&item.command_actions);
            }
            (shell_name(command).into(), input)
        }
        K::FileChange => {
            let changes: Vec<_> = item.changes.iter().flatten().map(change).collect();
            ("file_changes".into(), json!({ "changes": changes }))
        }
        K::McpToolCall => {
            let input = json!({ "server": item.server, "arguments": value(&item.arguments) });
            (item.tool.as_deref().unwrap_or("tool").into(), input)
        }
        K::DynamicToolCall => {
            (item.tool.as_deref().unwrap_or("tool").into(), value(&item.arguments))
        }
        K::CollabAgentToolCall => {
            let input = json!({
                "receiverThreadIds": item.receiver_thread_ids.as_deref().unwrap_or_default(),
                "prompt": item.prompt.as_deref().filter(|text| is_readable(text)),
                "model": item.model,
                "reasoning_effort": item.reasoning_effort,
            });
            match item.tool.as_deref().unwrap_or("wait") {
                "spawnAgent" => ("agent".into(), input),
                name => (snake(name).into(), input),
            }
        }
        K::WebSearch => ("web_search".into(), search_input(item, value(&item.action))),
        K::ImageView => ("view_image".into(), json!({ "path": item.path })),
        K::ImageGeneration => ("image_generation".into(), json!({ "prompt": item.revised_prompt })),
        _ => ("sleep".into(), json!({ "duration_ms": item.duration_ms })),
    }
}

/// News about a subagent: a card where it was started or addressed, a notice
/// where it finished.
fn activity(item: &ThreadItem, place: Place<'_>) -> Option<Body> {
    let agent_id: Arc<str> = item.agent_thread_id.as_deref()?.into();
    let name = agent_title(item.agent_path.as_deref());
    let addressed = |tool_name: &str, input: Value| {
        let tool = tool::classify(tool_name, input);
        Body::Call(ToolCall {
            call_id: place.id(item),
            kind: tool.kind,
            title: tool.title.into(),
            name: tool_name.into(),
            input: Json::from_value(&tool.input),
            agent: Some(NativeAgent {
                id: agent_id.clone(),
                model: item.model.clone(),
                status: None,
                detail: None,
            }),
        })
    };
    let told = |delivery, tone, what: &str| {
        let title = format!("{} {what}", name.as_deref().unwrap_or("An agent"));
        Body::Notice(Notice {
            kind: NoticeKind::Agent,
            tone,
            title,
            detail: String::new(),
            inbound: Some(Inbound {
                name: name.clone(),
                agent_id: Some(agent_id.clone()),
                delivery,
                withheld: false,
            }),
        })
    };
    Some(match item.activity.as_deref()? {
        "started" => addressed(
            "agent",
            json!({
                "description": name,
                "agent_path": item.agent_path,
                "reasoning_effort": item.reasoning_effort,
            }),
        ),
        "interacted" => addressed("send_message", json!({ "target": item.agent_path })),
        "completed" => told(Delivery::Completed, Tone::Success, "finished"),
        "interrupted" => told(Delivery::Stopped, Tone::Info, "was stopped"),
        "failed" => told(Delivery::Failed, Tone::Danger, "failed"),
        _ => return None,
    })
}

/// `/root/check_tests` is called "Check tests".
pub fn agent_title(path: Option<&str>) -> Option<String> {
    let name = path?.rsplit('/').find(|part| !part.is_empty() && *part != "root")?;
    let mut letters = name.chars().map(|c| if matches!(c, '_' | '-') { ' ' } else { c });
    let first = letters.next()?.to_uppercase();
    Some(first.chain(letters).collect())
}

/// Codex seals some messages between agents. Their text is of use to nobody.
pub fn is_readable(text: &str) -> bool {
    let sealed = text.len() > 100
        && text.starts_with("gAAAAA")
        && text.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'='));
    !sealed && !text.trim().is_empty()
}

fn shell_name(command: &str) -> &'static str {
    let command = command.trim_start_matches('"').to_ascii_lowercase();
    let program = command.split(['"', ' ']).next().unwrap_or_default();
    if program.contains("powershell") || program.contains("pwsh") { "powershell" } else { "shell" }
}

fn change(change: &Change) -> Value {
    let mut value = json!({
        "path": change.path,
        "kind": change.kind.name,
        "diff": change.diff,
    });
    // A new or deleted file comes as its content, not as a patch.
    if change.kind.name != "update" {
        value["diffFormat"] = "content".into();
    }
    if let Some(target) = &change.kind.move_path {
        value["movePath"] = target.as_str().into();
    }
    value
}
pub fn changes(item: &ThreadItem) -> Value {
    item.changes.iter().flatten().map(change).collect()
}

fn search_input(item: &ThreadItem, action: Value) -> Value {
    let queries: Vec<&str> =
        action["queries"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    let page = [action["pattern"].as_str(), action["url"].as_str()];
    let query = if !queries.is_empty() {
        queries.join("\n")
    } else if let Some(query) = item.query.as_deref().filter(|query| !query.is_empty()) {
        query.to_owned()
    } else {
        page.into_iter().flatten().collect::<Vec<_>>().join(" in ")
    };
    json!({ "query": query, "action": action })
}

fn snake(name: &str) -> String {
    let mut out = String::with_capacity(name.len() + 4);
    for c in name.chars() {
        if c.is_ascii_uppercase() {
            out.push('_');
        }
        out.push(c.to_ascii_lowercase());
    }
    out
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Part<'a> {
    #[serde(rename = "type")]
    kind: String,
    text: Option<String>,
    /// Kept as written: it can be megabytes of base64.
    #[serde(borrow)]
    url: Option<&'a RawValue>,
    #[serde(borrow, alias = "imageUrl")]
    image_url: Option<&'a RawValue>,
    #[serde(borrow)]
    data: Option<&'a RawValue>,
    mime_type: Option<String>,
    path: Option<PathBuf>,
}

/// A picture inside an item, borrowed from it.
pub enum Picture<'a> {
    Data { mime: String, base64: &'a str },
    File(PathBuf),
}

fn parts(raw: Option<&RawValue>) -> Vec<Part<'_>> {
    raw.and_then(|raw| serde_json::from_str(raw.get()).ok()).unwrap_or_default()
}

/// The pictures of an item, in the order [`Image::Saved`] counts them.
pub fn pictures(item: &ThreadItem) -> Vec<Picture<'_>> {
    #[derive(Deserialize)]
    struct McpResult<'a> {
        #[serde(borrow)]
        content: Option<&'a RawValue>,
    }
    let blocks = match item.kind {
        ItemKind::UserMessage => item.content.as_deref(),
        ItemKind::DynamicToolCall => item.content_items.as_deref(),
        ItemKind::McpToolCall => item
            .result
            .as_deref()
            .and_then(|raw| serde_json::from_str::<McpResult<'_>>(raw.get()).ok())
            .and_then(|result| result.content),
        ItemKind::ImageView => {
            return item
                .path
                .as_deref()
                .map(|path| Picture::File(local(path)))
                .into_iter()
                .collect();
        }
        ItemKind::ImageGeneration => {
            let saved = item.saved_path.as_deref().map(|path| Picture::File(path.into()));
            let raw = item.result.as_deref().map(|raw| raw.get().trim_matches('"'));
            let inline = raw.filter(|data| !data.is_empty()).map(|data| {
                data_url(data).unwrap_or(Picture::Data { mime: "image/png".into(), base64: data })
            });
            return saved.or(inline).into_iter().collect();
        }
        _ => None,
    };
    parts(blocks)
        .into_iter()
        .filter_map(|part| {
            if let Some(path) = part.path.filter(|_| part.kind == "localImage") {
                return Some(Picture::File(path));
            }
            if let (Some(data), Some(mime)) = (part.data, part.mime_type) {
                let base64 = data.get().trim_matches('"');
                return mime.starts_with("image/").then_some(Picture::Data { mime, base64 });
            }
            data_url(part.url.or(part.image_url)?.get().trim_matches('"'))
        })
        .collect()
}

fn data_url(url: &str) -> Option<Picture<'_>> {
    let (mime, base64) = url.strip_prefix("data:")?.split_once(";base64,")?;
    mime.starts_with("image/").then(|| Picture::Data { mime: mime.to_owned(), base64 })
}

/// Paths also come as `file:` addresses.
fn local(path: &str) -> PathBuf {
    let Some(rest) = path.strip_prefix("file://") else { return path.into() };
    let mut bytes = Vec::with_capacity(rest.len());
    let mut left = rest.as_bytes();
    while let [first, tail @ ..] = left {
        let hex = tail.get(..2).and_then(|hex| std::str::from_utf8(hex).ok());
        match hex.filter(|_| *first == b'%').and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
            Some(byte) => {
                bytes.push(byte);
                left = &tail[2..];
            }
            None => {
                bytes.push(*first);
                left = tail;
            }
        }
    }
    let path = String::from_utf8_lossy(&bytes).into_owned();
    // `/C:/work` names a drive.
    let drive = path.as_bytes().get(2) == Some(&b':');
    if drive { path[1..].into() } else { path.into() }
}

fn images(item: &ThreadItem, live: bool) -> Vec<Image> {
    let show = |(index, picture)| match picture {
        Picture::File(path) => Image::File { mime: mime_of(&path).into(), path },
        Picture::Data { mime, base64 } if live => {
            Image::Inline { mime: mime.into(), data: base64.into() }
        }
        Picture::Data { mime, .. } => Image::Saved { mime: mime.into(), index },
    };
    pictures(item).into_iter().enumerate().map(show).collect()
}

fn mime_of(path: &std::path::Path) -> &'static str {
    let extension = path.extension().unwrap_or_default().to_string_lossy().to_ascii_lowercase();
    match extension.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        _ => "image/png",
    }
}

fn user_content(item: &ThreadItem, live: bool) -> (String, Vec<Image>) {
    let texts: Vec<String> =
        parts(item.content.as_deref()).into_iter().filter_map(|part| part.text).collect();
    (texts.join("\n"), images(item, live))
}

fn tool_text(item: &ThreadItem) -> String {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct McpResult {
        #[serde(default)]
        content: Vec<Value>,
        structured_content: Option<Value>,
    }
    let (blocks, structured) = if item.kind == ItemKind::DynamicToolCall {
        let blocks = item.content_items.as_deref();
        (blocks.and_then(|raw| serde_json::from_str(raw.get()).ok()).unwrap_or_default(), None)
    } else {
        let result = item.result.as_deref();
        match result.and_then(|raw| serde_json::from_str::<McpResult>(raw.get()).ok()) {
            Some(result) => (result.content, result.structured_content),
            None => (Vec::new(), None),
        }
    };
    let text = |block: &Value| {
        block["text"].as_str().or(block["resource"]["text"].as_str()).map(str::to_owned)
    };
    let lines: Vec<String> = blocks.iter().filter_map(text).collect();
    match structured.filter(|value| lines.is_empty() && !value.is_null()) {
        Some(value) => value.to_string(),
        None => lines.join("\n"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use harness::ToolKind;

    const PLACE: Place<'static> = Place { turn: "t", first: true, live: false };

    fn item(value: Value) -> ThreadItem {
        serde_json::from_value(value).unwrap()
    }
    fn open(value: Value) -> Body {
        opening(&item(value), PLACE, Millis(1)).unwrap().body
    }
    fn close(value: Value) -> ToolResult {
        match outcome(&item(value), PLACE, Millis(1)).unwrap().body {
            Body::Result(result) => result,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn commands_show_what_ran_and_how_it_ended() {
        let done = json!({
            "type": "commandExecution", "id": "exec-1", "status": "failed", "exitCode": 2,
            "command": r#""C:\\Windows\\powershell.exe" -Command 'cargo test'"#,
            "cwd": "/w", "aggregatedOutput": "boom\n", "commandActions": [], "new": { "x": 1 },
        });
        let Body::Call(call) = open(done.clone()) else { panic!() };
        assert_eq!((call.kind, &*call.title), (ToolKind::Shell, "PowerShell"));
        assert_eq!(call.input.value()["command"], "cargo test");
        let result = close(done);
        assert_eq!((&*result.call_id, &*result.text), ("t/exec-1", "boom\n"));
        assert!(result.failed && result.execution.unwrap().exit_code == Some(2));

        let refused = close(json!({
            "type": "commandExecution", "id": "e", "status": "declined", "command": "rm x",
        }));
        assert!(refused.failed && refused.execution.is_none(), "it never ran");
    }

    #[test]
    fn pictures_stay_out_of_saved_items_and_can_be_found_again() {
        let message = item(json!({
            "type": "userMessage", "id": "u", "clientId": null, "content": [
                { "type": "text", "text": "look" },
                { "type": "image", "url": "https://example.com/a.png" },
                { "type": "image", "url": "data:image/webp;base64,AAAA" },
                { "type": "localImage", "path": "/tmp/b.jpg" },
            ],
        }));
        let saved = opening(&message, PLACE, Millis(1)).unwrap();
        let Body::User(user) = saved.body else { panic!() };
        assert_eq!(user.text, "look");
        assert_eq!(
            user.images,
            [
                Image::Saved { mime: "image/webp".into(), index: 0 },
                Image::File { mime: "image/jpeg".into(), path: "/tmp/b.jpg".into() },
            ]
        );
        assert!(matches!(&pictures(&message)[0], Picture::Data { base64: "AAAA", .. }));
        let live = opening(&message, Place { live: true, ..PLACE }, Millis(1)).unwrap();
        let Body::User(user) = live.body else { panic!() };
        assert!(matches!(&user.images[0], Image::Inline { data, .. } if &**data == "AAAA"));
    }

    #[test]
    fn mcp_results_become_text_pictures_or_an_error() {
        let base = json!({
            "type": "mcpToolCall", "id": "m", "server": "db", "tool": "query",
            "arguments": { "sql": "select 1" }, "status": "completed",
        });
        let with = |key: &str, value: Value| {
            let mut item = base.clone();
            item[key] = value;
            item
        };
        let Body::Call(call) = open(base.clone()) else { panic!() };
        assert_eq!(call.kind, ToolKind::Mcp);
        assert_eq!(call.input.value()["tool"], "query");
        let mixed = close(with(
            "result",
            json!({ "content": [
                { "type": "text", "text": "one" },
                { "type": "image", "data": "BBBB", "mimeType": "image/png" },
            ] }),
        ));
        assert_eq!((&*mixed.text, mixed.images.len(), mixed.failed), ("one", 1, false));
        let structured = json!({ "content": [], "structuredContent": { "n": 1 } });
        assert_eq!(close(with("result", structured)).text, r#"{"n":1}"#);
        let failed = close(with("error", json!({ "message": "no such table" })));
        assert!(failed.failed && failed.text == "no such table");
    }

    #[test]
    fn news_about_subagents() {
        let about = |kind: &str| {
            open(json!({
                "type": "subAgentActivity", "id": "c", "kind": kind, "model": "m",
                "agentThreadId": "child", "agentPath": "/root/check_tests",
            }))
        };
        let Body::Call(call) = about("started") else { panic!() };
        assert_eq!(call.kind, ToolKind::Agent);
        assert_eq!(&*call.agent.unwrap().id, "child");
        let Body::Notice(notice) = about("completed") else { panic!() };
        assert_eq!(notice.title, "Check tests finished");
        assert_eq!(notice.inbound.unwrap().delivery, Delivery::Completed);
        let unknown = item(json!({ "type": "subAgentActivity", "id": "c", "kind": "danced",
            "agentThreadId": "child" }));
        assert!(opening(&unknown, PLACE, Millis(1)).is_none());
    }

    #[test]
    fn hides_what_nobody_can_read() {
        for quiet in [
            json!({ "type": "reasoning", "id": "r", "summary": [], "content": [] }),
            json!({ "type": "agentMessage", "id": "a", "text": "" }),
            json!({ "type": "somethingNew", "id": "n" }),
        ] {
            assert!(opening(&item(quiet), PLACE, Millis(1)).is_none());
        }
        assert!(!is_readable(&format!("gAAAAA{}", "x".repeat(120))));
        let raw = json!({ "type": "reasoning", "id": "r", "summary": [], "content": ["raw"] });
        assert_eq!(open(raw), Body::Thinking { text: "raw".into() });
    }

    #[test]
    fn reads_file_addresses() {
        assert_eq!(local("file:///C:/my%20work/a.png"), PathBuf::from("C:/my work/a.png"));
        assert_eq!(local("file:///home/a%2Fb.png"), PathBuf::from("/home/a/b.png"));
        assert_eq!(local("/plain/100%.png"), PathBuf::from("/plain/100%.png"));
    }
}
