//! From messages to what a person reads. Used for live and saved messages
//! alike, so both have the same ids and the same content.
//!
//! A prompt's item has the id of its message. Everything else is
//! `message.part`, with `.result` behind it for what a tool returned.

use crate::{model::*, rules};
use base::Millis;
use harness::{
    Ask, AskKind, Body, Delivery, Execution, Image, Inbound, Item, ItemId, Json, NativeAgent,
    Notice, NoticeKind, Phase, Question, Tone, ToolCall, ToolKind, ToolResult, UserMessage,
    WorkStatus, tool,
};
use serde_json::Value;
use std::sync::Arc;

/// What decides how a message is shown, besides the message.
#[derive(Clone, Copy)]
pub struct View<'a> {
    /// Tool servers the person configured. Their tools are named after them.
    pub servers: &'a [String],
    /// Pictures come along instead of being fetched when looked at.
    pub live: bool,
    /// The message joined a turn that was already running.
    pub steered: bool,
}

/// The message an item belongs to.
pub fn message_of(item: &str) -> &str {
    item.split_once('.').map_or(item, |(message, _)| message)
}

pub fn items(message: &Message, view: View<'_>) -> Vec<Item> {
    match &message.role {
        Role::User => prompt(message, view),
        Role::Assistant(step) if step.summary => vec![summary(message, step)],
        Role::Assistant(step) => reply(message, step, view),
        Role::Note => {
            let mut items = Vec::new();
            for part in &message.parts {
                match &part.kind {
                    // A command the person ran outside a turn.
                    PartKind::Tool(tool) => call(message, part, tool, view, &mut items),
                    _ => items.extend(other(message, part)),
                }
            }
            items
        }
    }
}

fn id(message: &Message, part: &str) -> ItemId {
    format!("{}.{part}", message.id).into()
}

fn prompt(message: &Message, view: View<'_>) -> Vec<Item> {
    let mut said: Option<UserMessage> = None;
    let mut complete = true;
    for part in &message.parts {
        match &part.kind {
            PartKind::Text(text) => {
                let said = said.get_or_insert_default();
                if !said.text.is_empty() && !text.is_empty() {
                    said.text.push('\n');
                }
                said.text.push_str(text);
            }
            PartKind::Picture(picture) => {
                let said = said.get_or_insert_default();
                said.images.push(image(picture, said.images.len(), view.live));
            }
            // Editing would lose it.
            PartKind::File => complete = false,
            _ => {}
        }
    }
    if let Some(mut said) = said {
        said.steered = view.steered;
        said.editable = complete && !view.steered;
        // Text the server added to a person's message explains the attachments
        // to the model. It is not worth a line of its own.
        let skills = message.parts.iter().filter(|part| matches!(part.kind, PartKind::Skill(_)));
        let mut items =
            vec![Item { id: message.id.clone(), at: message.at, body: Body::User(said) }];
        items.extend(skills.filter_map(|part| other(message, part)));
        return items;
    }
    message.parts.iter().filter_map(|part| other(message, part)).collect()
}

fn reply(message: &Message, step: &Step, view: View<'_>) -> Vec<Item> {
    let finish = step.end.as_ref().and_then(|end| end.finish.as_deref());
    let phase = match finish {
        Some("tool-calls") => Some(Phase::Commentary),
        Some(_) => Some(Phase::Final),
        None => None,
    };
    let is_text = |part: &Part| matches!(&part.kind, PartKind::Text(text) if !text.is_empty());
    let last_text = message.parts.iter().rposition(is_text);
    let mut items = Vec::with_capacity(message.parts.len() + 1);
    for (index, part) in message.parts.iter().enumerate() {
        let body = match &part.kind {
            PartKind::Text(text) if !text.is_empty() => Body::Assistant {
                text: text.clone(),
                phase,
                // Any answer of the plan agent that ends its turn is its plan.
                plan: step.agent == "plan"
                    && phase == Some(Phase::Final)
                    && last_text == Some(index),
            },
            PartKind::Reasoning(text) if !text.is_empty() => Body::Thinking { text: text.clone() },
            PartKind::Tool(tool) => {
                call(message, part, tool, view, &mut items);
                continue;
            }
            _ => continue,
        };
        items.push(Item { id: id(message, &part.id), at: message.at, body });
    }
    if let Some(End { at, broke: Some(broke), .. }) = &step.end {
        items.push(Item { id: id(message, "end"), at: *at, body: ended(broke) });
    }
    items
}

fn call(message: &Message, part: &Part, tool: &Tool, view: View<'_>, items: &mut Vec<Item>) {
    let classified = classify(&tool.name, tool.input.clone(), view.servers);
    let agent = tool.child().map(|child| {
        let model = tool.metadata.get("model");
        let name = |key| model.and_then(|model| model[key].as_str());
        NativeAgent {
            id: child.into(),
            model: name("providerID")
                .zip(name("modelID").or_else(|| name("id")))
                .map(|(provider, model)| format!("{provider}/{model}")),
            status: match tool.progress {
                Progress::Pending | Progress::Running => Some(WorkStatus::Running),
                Progress::Failed => Some(WorkStatus::Error),
                // The call is over, but its agent may work on.
                Progress::Completed if in_background(tool) => None,
                Progress::Completed => Some(WorkStatus::Completed),
            },
            detail: None,
        }
    });
    let started = tool.started.unwrap_or(message.at);
    let kind = classified.kind;
    items.push(Item {
        id: id(message, &part.id),
        at: started,
        body: Body::Call(ToolCall {
            call_id: tool.call.clone(),
            kind,
            title: classified.title.into(),
            name: tool.name.as_str().into(),
            input: Json::from_value(&classified.input),
            agent,
        }),
    });
    if !tool.is_over() {
        return;
    }
    let failed = tool.progress == Progress::Failed;
    let exit = ["exit", "exitCode"].iter().find_map(|key| tool.metadata.get(*key)?.as_i64());
    let changes_files = matches!(kind, ToolKind::Edit | ToolKind::Write | ToolKind::FileChanges);
    items.push(Item {
        id: id(message, &format!("{}.result", part.id)),
        at: tool.ended.unwrap_or(started),
        body: Body::Result(ToolResult {
            call_id: tool.call.clone(),
            text: tool.output.clone(),
            failed,
            images: tool
                .pictures
                .iter()
                .enumerate()
                .map(|(index, picture)| image(picture, index, view.live))
                .collect(),
            execution: (kind == ToolKind::Shell).then(|| Execution {
                exit_code: exit,
                interrupted: (failed && exit.is_none()).then_some(true),
                cwd: None,
                output_is_text: true,
            }),
            detail: (changes_files && !tool.metadata.is_empty())
                .then(|| Json::from_value(&Value::Object(tool.metadata.clone()))),
        }),
    });
}

pub fn in_background(tool: &Tool) -> bool {
    tool.metadata.get("background") == Some(&Value::Bool(true))
        || tool.metadata.get("status").and_then(Value::as_str) == Some("running")
}

fn image(picture: &Picture, index: usize, live: bool) -> Image {
    let mime = picture.mime.clone();
    if live {
        Image::Inline { mime, data: picture.data.clone() }
    } else {
        Image::Saved { mime, index }
    }
}

/// The pictures of the item with this id, for [`Image::Saved`].
pub fn pictures<'a>(message: &'a Message, item: &str) -> Vec<&'a Picture> {
    let part = item.split_once('.').map(|(_, part)| part.trim_end_matches(".result"));
    let mut found = Vec::new();
    for candidate in &message.parts {
        match (&candidate.kind, part) {
            (PartKind::Picture(picture), None) => found.push(picture),
            (PartKind::Tool(tool), Some(part)) if *candidate.id == *part => {
                found.extend(&tool.pictures);
            }
            _ => {}
        }
    }
    found
}

fn classify(name: &str, input: Value, servers: &[String]) -> tool::Classified {
    let mcp =
        |server: &str, tool: &str| tool::classify(&format!("mcp__{server}__{tool}"), input.clone());
    if let Some(own) = rules::own_tool(name) {
        return mcp("elevenex", own);
    }
    let plain = |c: char| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' };
    for server in servers {
        let prefix: String = server.chars().map(plain).collect();
        if let Some(tool) = name.strip_prefix(&prefix).and_then(|rest| rest.strip_prefix('_')) {
            return mcp(server, tool);
        }
    }
    tool::classify(name, input)
}

fn notice(kind: NoticeKind, tone: Tone, title: &str, detail: &str) -> Body {
    let (title, detail) = (title.to_owned(), detail.trim().to_owned());
    Body::Notice(Notice { kind, tone, title, detail, inbound: None })
}

fn ended(broke: &Broke) -> Body {
    match broke {
        Broke::Stopped => notice(NoticeKind::Interruption, Tone::Info, "Interrupted", ""),
        Broke::Failed(text) if text.is_empty() => {
            Body::Error { text: "OpenCode could not finish this turn.".into() }
        }
        Broke::Failed(text) => Body::Error { text: text.clone() },
    }
}

fn compaction(state: Option<Result<&str, &str>>) -> Body {
    let kind = NoticeKind::Compaction;
    match state {
        None => notice(kind, Tone::Info, "Compacting the conversation", ""),
        Some(Ok(summary)) => notice(kind, Tone::Success, "Conversation compacted", summary),
        Some(Err(error)) => notice(kind, Tone::Danger, "Compaction failed", error),
    }
}

fn summary(message: &Message, step: &Step) -> Item {
    let text: String = message
        .parts
        .iter()
        .filter_map(
            |part| if let PartKind::Text(text) = &part.kind { Some(text.as_str()) } else { None },
        )
        .collect();
    let state = step.end.as_ref().map(|end| match &end.broke {
        None => Ok(text.as_str()),
        Some(Broke::Stopped) => Err("It was interrupted."),
        Some(Broke::Failed(error)) => Err(error.as_str()),
    });
    Item { id: message.id.clone(), at: message.at, body: compaction(state) }
}

/// Parts that make an item of their own, whoever's message they are in.
fn other(message: &Message, part: &Part) -> Option<Item> {
    let body = match &part.kind {
        PartKind::Synthetic(text) => synthetic(text)?,
        PartKind::Skill(name) => {
            notice(NoticeKind::Skill, Tone::Info, &format!("Loaded skill {name}"), "")
        }
        PartKind::Compaction(state) => {
            compaction(state.as_ref().map(|state| state.as_deref().map_err(String::as_str)))
        }
        PartKind::Ended(Some(broke)) => ended(broke),
        _ => return None,
    };
    Some(Item { id: id(message, &part.id), at: message.at, body })
}

/// Messages the server writes in the person's name. Most are reports of
/// background work, in an envelope whose opening tag says what it is:
/// `<task id="…" state="…">` in V1,
/// `<background-result kind="…" sessionID="…" state="…" description="…">` in V2.
fn synthetic(text: &str) -> Option<Body> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    let (tag, rest) = text.split_once('\n').unwrap_or((text, ""));
    let v1 = tag.starts_with("<task ");
    if !v1 && !tag.starts_with("<background-result ") {
        return Some(notice(NoticeKind::Notification, Tone::Info, "OpenCode added context", text));
    }
    let attribute = |name: &str| {
        let value = tag.split_once(&format!(" {name}=\""))?.1;
        value.split_once('"').map(|(value, _)| value)
    };
    let state = attribute("state").unwrap_or_default();
    let (delivery, tone, verb) = match state {
        "completed" => (Delivery::Completed, Tone::Success, "finished"),
        "error" | "failed" => (Delivery::Failed, Tone::Danger, "failed"),
        "stopped" | "interrupted" => (Delivery::Stopped, Tone::Info, "stopped"),
        _ => (Delivery::Message, Tone::Info, "reported"),
    };
    let report = if v1 {
        // `<summary>…</summary>`, then `<task_result>` or `<task_error>`.
        let body = rest.split_once("<task_").and_then(|(_, body)| body.split_once('>'));
        body.map_or(rest, |(_, body)| body.rsplit_once("</task_").map_or(body, |(body, _)| body))
    } else {
        rest.rsplit_once("</background-result>").map_or(rest, |(body, _)| body)
    };
    let agent = attribute(if v1 { "id" } else { "sessionID" });
    let is_agent = v1 || attribute("kind") == Some("subagent");
    let kind = if is_agent { NoticeKind::Agent } else { NoticeKind::Background };
    let subject = if is_agent { "Agent" } else { "Background task" };
    let Body::Notice(mut notice) = notice(kind, tone, &format!("{subject} {verb}"), report) else {
        return None;
    };
    notice.inbound = is_agent.then(|| Inbound {
        name: attribute("description").map(str::to_owned),
        agent_id: agent.map(Arc::from),
        delivery,
        withheld: false,
    });
    Some(Body::Notice(notice))
}

/// A retry is news only while it lasts and leaves nothing in saved history.
pub fn retry(id: ItemId, attempt: u64, message: &str) -> Item {
    let title = format!("Trying again (attempt {})", attempt + 1);
    let body = notice(NoticeKind::Retry, Tone::Warning, &title, message);
    Item { id, at: Millis::now(), body }
}

/// Mark the prompts that joined a turn. Returns the flags in order.
///
/// V1 dates a prompt when it arrives, so it joined if the reply before it was
/// still being written. V2 dates it when the model reads it, but records where
/// each run ends.
pub fn steered<'a>(messages: impl Iterator<Item = &'a Message>) -> Vec<bool> {
    let mut last_end = None;
    let mut run_goes_on = false;
    messages
        .map(|message| match &message.role {
            Role::Assistant(step) => {
                last_end = step.end.as_ref().map(|end| end.at);
                run_goes_on = step.parent.is_none();
                false
            }
            Role::User => run_goes_on || last_end.is_some_and(|end| end > message.at),
            Role::Note => {
                run_goes_on &=
                    !message.parts.iter().any(|part| matches!(part.kind, PartKind::Ended(_)));
                false
            }
        })
        .collect()
}

/// `agent` is the session asking, unless it is the conversation itself.
pub fn ask(request: &Request, agent: Option<&Id>, servers: &[String]) -> Ask {
    let kind = match &request.kind {
        RequestKind::Permission { name, patterns, input, can_always } => {
            let classified = classify(name, input.clone(), servers);
            let title = match (classified.kind, name.as_str()) {
                (_, "external_directory") => "Access outside the task".into(),
                (_, "doom_loop") => "Repeating the same call".into(),
                (ToolKind::Mcp, _) => classified.input["tool"].as_str().unwrap_or(name).to_owned(),
                _ => classified.title.into_owned(),
            };
            AskKind::Permission {
                title,
                description: patterns
                    .iter()
                    .map(String::as_str)
                    .filter(|pattern| *pattern != "*")
                    .collect::<Vec<_>>()
                    .join("\n"),
                input: Json::from_value(&classified.input),
                can_always: *can_always,
            }
        }
        RequestKind::Form { title, fields } => form(title, fields),
    };
    Ask {
        id: request.id.clone(),
        at: Millis::now(),
        kind,
        call_id: request.call.clone(),
        agent_id: agent.cloned(),
    }
}

fn form(title: &str, fields: &[Field]) -> AskKind {
    let message = if title.is_empty() { "OpenCode has a question." } else { title };
    if let [Field { kind: FieldKind::Link, text, .. }] = fields {
        return AskKind::Link { message: message.to_owned(), url: text.clone() };
    }
    let choice = |label: &str| harness::Choice { label: label.into(), detail: String::new() };
    // A page to open next to questions cannot be shown together.
    if fields.is_empty() || fields.iter().any(|field| field.kind == FieldKind::Link) {
        return AskKind::Unsupported { message: message.to_owned() };
    }
    AskKind::Questions {
        message: message.to_owned(),
        questions: fields
            .iter()
            .map(|field| Question {
                id: field.key.clone(),
                text: field.text.clone(),
                multiple: field.kind == FieldKind::Many,
                choices: if field.kind == FieldKind::Boolean {
                    vec![choice("Yes"), choice("No")]
                } else {
                    field.choices.clone()
                },
            })
            .collect(),
        blocking: true,
    }
}

/// The name a tool goes by in one line of text.
pub fn tool_label(tool: &Tool, servers: &[String]) -> String {
    let classified = classify(&tool.name, tool.input.clone(), servers);
    let key = ["command", "file_path", "pattern", "description", "tool", "url", "query"];
    let subject = key.iter().find_map(|key| classified.input[*key].as_str());
    match subject.filter(|subject| !subject.is_empty()) {
        Some(subject) => format!("{} {}", classified.title, base::clip(subject, 160).text),
        None => classified.title.into_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const VIEW: View<'static> = View { servers: &[], live: false, steered: false };

    fn message(role: Role, parts: Vec<(&str, PartKind)>) -> Message {
        let parts = parts.into_iter().map(|(id, kind)| Part { id: id.into(), kind }).collect();
        Message { id: "msg_1".into(), at: Millis(1), role, parts }
    }
    fn body(items: Vec<Item>) -> Body {
        assert_eq!(items.len(), 1, "{items:?}");
        items.into_iter().next().unwrap().body
    }

    #[test]
    fn reads_reports_of_background_agents_from_both_versions() {
        let v1 = "<task id=\"ses_1\" state=\"error\">\n<summary>Background task failed: x</summary>\n<task_error>\nNo \"luck\"\n</task_error>\n</task>";
        let v2 = "<background-result kind=\"subagent\" sessionID=\"ses_1\" state=\"completed\" description=\"Look\">\nDone </background-result>\nreally\n</background-result>";
        for (text, delivery, detail, name) in [
            (v1, Delivery::Failed, "No \"luck\"", None),
            (v2, Delivery::Completed, "Done </background-result>\nreally", Some("Look")),
        ] {
            let parts = vec![("p", PartKind::Synthetic(text.into()))];
            let Body::Notice(notice) = body(items(&message(Role::User, parts), VIEW)) else {
                panic!("not a notice")
            };
            assert_eq!(notice.detail, detail);
            let inbound = notice.inbound.unwrap();
            assert_eq!(inbound.agent_id.as_deref(), Some("ses_1"));
            assert_eq!((inbound.delivery, inbound.name.as_deref()), (delivery, name));
        }
    }

    #[test]
    fn a_prompt_is_one_item_whatever_it_is_made_of() {
        let picture = Picture { mime: "image/png".into(), data: "AA==".into() };
        let parts = vec![
            ("a", PartKind::Text("Look".into())),
            ("b", PartKind::Synthetic("Called the Read tool".into())),
            ("c", PartKind::Picture(picture)),
            ("d", PartKind::File),
        ];
        let message = message(Role::User, parts);
        let Body::User(said) = body(items(&message, VIEW)) else { panic!("not a prompt") };
        assert_eq!(said.text, "Look");
        assert_eq!(said.images, [Image::Saved { mime: "image/png".into(), index: 0 }]);
        assert!(!said.editable, "the file would be lost");
        assert_eq!(pictures(&message, "msg_1").len(), 1);
    }

    #[test]
    fn names_the_tool_server_behind_a_tool() {
        let servers = ["my db".to_owned()];
        let tool = |name: &str| classify(name, json!({ "a": 1 }), &servers);
        assert_eq!(
            tool("my_db_run_sql").input,
            json!({"a": 1, "server": "my db", "tool": "run_sql"})
        );
        assert_eq!(tool("elevenex-4_list_tasks").input["server"], "elevenex");
        assert_eq!(tool("bash").kind, ToolKind::Shell);
    }

    #[test]
    fn only_a_prompt_sent_during_a_reply_is_steered() {
        let user = |at| Message { at: Millis(at), ..message(Role::User, vec![]) };
        let reply = |at, parent: Option<&str>| {
            let end = End { at: Millis(at), finish: None, tokens: 0, broke: None };
            let parent = parent.map(Id::from);
            message(Role::Assistant(Step { end: Some(end), parent, ..Step::default() }), vec![])
        };
        let v1 = |at| reply(at, Some("msg_1"));
        let list = [user(1), v1(5), user(3), v1(8), user(9)];
        assert_eq!(steered(list.iter()), [false, false, true, false, false]);
        let idle = message(Role::Note, vec![("end", PartKind::Ended(None))]);
        let note = message(Role::Note, vec![]);
        let v2 = |at| reply(at, None);
        let list = [user(1), v2(5), note, user(6), v2(8), idle, user(9)];
        assert_eq!(steered(list.iter()), [false, false, false, true, false, false, false]);
    }
}
