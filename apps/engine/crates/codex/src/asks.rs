//! What Codex asks a person, and how it wants to be answered.

use crate::{
    form::{self, Field},
    translate,
    wire::AsyncQuestion,
};
use base::{Error, Millis, Result};
use harness::{Answer, Ask, AskKind, Choice, Decision, Json, Question, tool};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::sync::Arc;

/// What an answer has to look like.
#[derive(Debug)]
pub enum Shape {
    /// `always` is the decision Codex offers for remembering an approval.
    Approval { always: Option<Value> },
    /// The permissions asked for, which approving grants.
    Access(Value),
    /// The ids of the questions.
    Questions(Vec<String>),
    /// A tool server's request. `remember` is how it wants to be told to.
    Server { fields: Vec<Field>, remember: Option<&'static str> },
    /// Not a request: Codex went on working. The answer is a message.
    Later(Vec<String>),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Params {
    thread_id: String,
    turn_id: Option<String>,
    item_id: Option<String>,
    started_at_ms: Option<i64>,
    reason: Option<String>,
    // Commands
    kind: Option<String>,
    command: Option<String>,
    cwd: Option<String>,
    command_actions: Option<Value>,
    network_approval_context: Option<Value>,
    available_decisions: Option<Vec<Value>>,
    // Files and permissions
    grant_root: Option<String>,
    permissions: Option<Map<String, Value>>,
    // Questions
    questions: Option<Vec<WireQuestion>>,
    is_blocking: Option<bool>,
    // Tool servers
    server_name: Option<String>,
    mode: Option<String>,
    message: Option<String>,
    title: Option<String>,
    url: Option<String>,
    requested_schema: Option<Value>,
    #[serde(rename = "_meta")]
    meta: Option<Value>,
}
#[derive(Deserialize)]
struct WireQuestion {
    id: String,
    question: String,
    options: Option<Vec<WireOption>>,
}
#[derive(Deserialize)]
struct WireOption {
    label: String,
    #[serde(default)]
    description: String,
}

/// `None` for requests a person cannot help with. `changes` looks up the file
/// changes of an item, which the request itself leaves out.
pub fn read(
    id: Arc<str>,
    method: &str,
    params: &[u8],
    changes: impl FnOnce(&str) -> Option<Value>,
) -> Option<(Ask, Shape)> {
    let params: Params = serde_json::from_slice(params)
        .inspect_err(|error| tracing::warn!(%error, method, "unreadable Codex request"))
        .ok()?;
    let description = params.reason.clone().unwrap_or_default();
    let (kind, shape) = match method {
        "item/commandExecution/requestApproval" => command(&params, description),
        "item/fileChange/requestApproval" => {
            let mut input = json!({ "reason": params.reason, "grantRoot": params.grant_root });
            if let Some(changes) = params.item_id.as_deref().and_then(changes) {
                input["changes"] = changes;
            }
            let input = tool::classify("file_changes", input).input;
            let title = "Change files?";
            let always = Some("acceptForSession".into());
            (permission(title, description, &input, true), Shape::Approval { always })
        }
        "item/permissions/requestApproval" => {
            // Codex marks what it does not ask for with null.
            let mut wanted = params.permissions.clone().unwrap_or_default();
            wanted.retain(|_, value| !value.is_null());
            let wanted = Value::Object(wanted);
            let input = json!({ "permissions": wanted, "cwd": params.cwd });
            (permission("Allow more access?", description, &input, true), Shape::Access(wanted))
        }
        "item/tool/requestUserInput" => {
            let asked = params.questions.as_deref().unwrap_or_default();
            let ids = asked.iter().map(|question| question.id.clone()).collect();
            let kind = AskKind::Questions {
                message: String::new(),
                questions: asked.iter().map(question).collect(),
                blocking: params.is_blocking.unwrap_or(true),
            };
            (kind, Shape::Questions(ids))
        }
        "mcpServer/elicitation/request" => server_request(&params),
        _ => return None,
    };
    let call_id = match (&params.turn_id, &params.item_id) {
        (Some(turn), Some(item)) => Some(translate::item_id(turn, item)),
        _ => None,
    };
    let at = params.started_at_ms.map_or_else(Millis::now, Millis);
    let ask = Ask { id, at, kind, call_id, agent_id: Some(params.thread_id.into()) };
    Some((ask, shape))
}

fn permission(title: &str, description: String, input: &Value, can_always: bool) -> AskKind {
    AskKind::Permission {
        title: title.to_owned(),
        description,
        input: Json::from_value(input),
        can_always,
    }
}

fn command(params: &Params, description: String) -> (AskKind, Shape) {
    let mut input = json!({ "command": params.command, "cwd": params.cwd });
    if let Some(actions) = &params.command_actions {
        input["commandActions"] = actions.clone();
    }
    if let Some(network) = &params.network_approval_context {
        input["networkApprovalContext"] = network.clone();
    }
    let input = tool::classify("shell", input).input;
    // The decisions on offer depend on the command. Without a list, an older
    // Codex takes the plain ones.
    let always = match &params.available_decisions {
        None => Some("acceptForSession".into()),
        Some(offered) => offered.iter().find(|offer| remembers(offer)).cloned(),
    };
    let title = match params.kind.as_deref() {
        Some("writeStdin") => "Send input to a running command?",
        _ if params.network_approval_context.is_some() => "Allow network access?",
        _ => "Run this command?",
    };
    (permission(title, description, &input, always.is_some()), Shape::Approval { always })
}
fn remembers(decision: &Value) -> bool {
    match decision {
        Value::String(name) => name == "acceptForSession",
        // A network rule can also be one that blocks.
        Value::Object(rule) => {
            rule.contains_key("acceptWithExecpolicyAmendment")
                || rule.get("applyNetworkPolicyAmendment").is_some_and(|rule| {
                    rule["network_policy_amendment"]["action"].as_str() == Some("allow")
                })
        }
        _ => false,
    }
}

fn question(question: &WireQuestion) -> Question {
    let options = question.options.iter().flatten();
    Question {
        id: question.id.clone(),
        text: question.question.clone(),
        multiple: false,
        choices: options
            .map(|option| Choice {
                label: option.label.clone(),
                detail: option.description.clone(),
            })
            .collect(),
    }
}

fn server_request(params: &Params) -> (AskKind, Shape) {
    let source = params.server_name.clone().unwrap_or_else(|| "A tool server".into());
    let message = params.message.clone().unwrap_or_default();
    let plain = Shape::Server { fields: Vec::new(), remember: None };
    match (params.mode.as_deref(), &params.url) {
        (Some("url"), Some(url)) => (AskKind::Link { message, url: url.clone() }, plain),
        (Some("form"), _) => {
            let meta = params.meta.as_ref().unwrap_or(&Value::Null);
            // Codex uses a form without fields to ask whether a tool may run.
            if meta["codex_approval_kind"] == "mcp_tool_call" {
                let remember = remember(&meta["persist"]);
                let tool = meta["tool_title"].as_str().or(meta["tool_name"].as_str());
                let title = match tool {
                    Some(tool) => format!("Let {source} use {tool}?"),
                    None => format!("Let {source} use a tool?"),
                };
                let input = json!({ "server": source, "arguments": meta["tool_params"] });
                let kind = permission(&title, message, &input, remember.is_some());
                return (kind, Shape::Server { fields: Vec::new(), remember });
            }
            let schema = params.requested_schema.as_ref().unwrap_or(&Value::Null);
            match form::fields(schema) {
                Some(fields) if fields.is_empty() => {
                    let title = params.title.clone().unwrap_or_else(|| "Confirm".into());
                    (AskKind::Confirm { title, source, description: message }, plain)
                }
                Some(fields) => {
                    let questions = fields.iter().map(|field| field.question.clone()).collect();
                    let kind = AskKind::Questions { message, questions, blocking: true };
                    (kind, Shape::Server { fields, remember: None })
                }
                None => (AskKind::Unsupported { message }, plain),
            }
        }
        _ => (AskKind::Unsupported { message }, plain),
    }
}
fn remember(offer: &Value) -> Option<&'static str> {
    let offers = |name: &str| match offer {
        Value::String(one) => one == name,
        Value::Array(many) => many.iter().any(|one| one == name),
        _ => false,
    };
    ["session", "always"].into_iter().find(|name| offers(name))
}

/// Questions Codex sent along with a message while it goes on working.
pub fn later(id: Arc<str>, at: Millis, agent: &str, asked: &[AsyncQuestion]) -> (Ask, Shape) {
    let questions = asked
        .iter()
        .enumerate()
        .map(|(index, question)| Question {
            id: index.to_string(),
            text: question.title.clone(),
            multiple: false,
            choices: question
                .options
                .iter()
                .flatten()
                .map(|label| Choice { label: label.clone(), detail: String::new() })
                .collect(),
        })
        .collect();
    let kind = AskKind::Questions { message: String::new(), questions, blocking: false };
    let titles = asked.iter().map(|question| question.title.clone()).collect();
    (Ask { id, at, kind, call_id: None, agent_id: Some(agent.into()) }, Shape::Later(titles))
}

impl Shape {
    /// The reply Codex expects for this decision.
    pub fn reply(&self, decision: &Decision) -> Result<Value> {
        let mismatch = || Error::invalid("This request cannot be answered that way.");
        Ok(match (self, decision) {
            (Self::Approval { .. }, Decision::Approve { always: false }) => {
                json!({ "decision": "accept" })
            }
            (Self::Approval { always }, Decision::Approve { always: true }) => {
                json!({ "decision": always.as_ref().ok_or_else(mismatch)? })
            }
            // `cancel` would end the turn as well.
            (Self::Approval { .. }, Decision::Deny { .. } | Decision::Decline) => {
                json!({ "decision": "decline" })
            }
            (Self::Access(wanted), Decision::Approve { always }) => {
                json!({ "permissions": wanted, "scope": if *always { "session" } else { "turn" } })
            }
            (Self::Access(_), Decision::Deny { .. } | Decision::Decline) => {
                json!({ "permissions": {}, "scope": "turn" })
            }
            (Self::Questions(ids), Decision::Answers(answers)) => {
                let answers: Map<String, Value> = ids
                    .iter()
                    .map(|id| (id.clone(), json!({ "answers": values(answers, id) })))
                    .collect();
                json!({ "answers": answers })
            }
            (Self::Questions(_), Decision::Decline | Decision::Deny { .. }) => {
                json!({ "answers": {} })
            }
            (Self::Server { fields, remember }, Decision::Approve { always })
                if fields.is_empty() =>
            {
                let meta = match (always, remember) {
                    (true, Some(how)) => json!({ "persist": how }),
                    (true, None) => return Err(mismatch()),
                    (false, _) => Value::Null,
                };
                json!({ "action": "accept", "content": {}, "_meta": meta })
            }
            (Self::Server { fields, .. }, Decision::Answers(answers)) => {
                let content = form::content(fields, |id| values(answers, id))?;
                json!({ "action": "accept", "content": content, "_meta": null })
            }
            (Self::Server { .. }, Decision::Decline | Decision::Deny { .. }) => {
                json!({ "action": "decline", "content": null, "_meta": null })
            }
            _ => return Err(mismatch()),
        })
    }

    /// The message that answers questions asked in passing. `None` when they
    /// were dismissed.
    pub fn message(&self, decision: &Decision) -> Option<String> {
        let (Self::Later(titles), Decision::Answers(answers)) = (self, decision) else {
            return None;
        };
        let lines = titles.iter().enumerate().map(|(index, title)| {
            format!("{title}\nAnswer: {}", values(answers, &index.to_string()).join(", "))
        });
        Some(lines.collect::<Vec<_>>().join("\n\n"))
    }
}

fn values<'a>(answers: &'a [Answer], id: &str) -> &'a [String] {
    answers.iter().find(|answer| answer.question == id).map_or(&[], |answer| &answer.values)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(method: &str, mut params: Value) -> (Ask, Shape) {
        params["threadId"] = "root".into();
        read("1".into(), method, params.to_string().as_bytes(), |_| None).unwrap()
    }
    const APPROVE: Decision = Decision::Approve { always: false };
    const ALWAYS: Decision = Decision::Approve { always: true };
    const DENY: Decision = Decision::Deny { reason: None };

    #[test]
    fn approving_always_uses_what_codex_offers() {
        let rule = json!({ "acceptWithExecpolicyAmendment": { "execpolicy_amendment": ["ls"] } });
        let offered = |decisions: Value| {
            let params = json!({ "command": "ls", "availableDecisions": decisions });
            ask("item/commandExecution/requestApproval", params)
        };
        let (question, shape) = offered(json!(["accept", rule, "cancel"]));
        assert!(matches!(question.kind, AskKind::Permission { can_always: true, .. }));
        assert_eq!(shape.reply(&ALWAYS).unwrap()["decision"], rule);
        assert_eq!(shape.reply(&APPROVE).unwrap()["decision"], "accept");
        assert_eq!(shape.reply(&DENY).unwrap()["decision"], "decline");
        assert!(shape.reply(&Decision::Answers(vec![])).is_err());

        let block = json!({ "applyNetworkPolicyAmendment": {
            "network_policy_amendment": { "host": "x", "action": "deny" } } });
        let (question, shape) = offered(json!(["accept", block, "cancel"]));
        assert!(matches!(question.kind, AskKind::Permission { can_always: false, .. }));
        assert!(shape.reply(&ALWAYS).is_err(), "a rule that blocks is not an approval");
    }

    #[test]
    fn grants_exactly_the_access_asked_for() {
        let wanted = json!({ "network": { "enabled": true }, "fileSystem": null });
        let (_, shape) = ask("item/permissions/requestApproval", json!({ "permissions": wanted }));
        let granted = shape.reply(&ALWAYS).unwrap();
        assert_eq!(granted["permissions"], json!({ "network": { "enabled": true } }));
        assert_eq!(granted["scope"], "session");
        assert_eq!(shape.reply(&DENY).unwrap()["permissions"], json!({}));
    }

    #[test]
    fn questions_keep_their_ids() {
        let (question, shape) = ask(
            "item/tool/requestUserInput",
            json!({ "turnId": "t", "itemId": "c", "isBlocking": false, "questions": [
                { "id": "a", "question": "Which?", "options": [{ "label": "X" }] },
                { "id": "b", "question": "Why?", "options": null },
            ] }),
        );
        assert_eq!(question.call_id.as_deref(), Some("t/c"));
        assert!(matches!(question.kind, AskKind::Questions { blocking: false, .. }));
        let answers = vec![Answer { question: "a".into(), values: vec!["X".into()] }];
        let reply = shape.reply(&Decision::Answers(answers)).unwrap();
        assert_eq!(reply["answers"], json!({ "a": { "answers": ["X"] }, "b": { "answers": [] } }));
    }

    #[test]
    fn tool_servers_ask_in_several_ways() {
        let request = |params| ask("mcpServer/elicitation/request", params);
        let (question, shape) = request(json!({
            "mode": "form", "serverName": "db", "message": "Sure?",
            "requestedSchema": { "type": "object", "properties": {} },
        }));
        assert!(matches!(question.kind, AskKind::Confirm { .. }));
        assert_eq!(shape.reply(&APPROVE).unwrap()["action"], "accept");
        assert_eq!(shape.reply(&Decision::Decline).unwrap()["action"], "decline");

        let (question, shape) = request(json!({
            "mode": "form", "serverName": "db", "message": "Run it?",
            "requestedSchema": { "type": "object", "properties": {} },
            "_meta": { "codex_approval_kind": "mcp_tool_call", "persist": ["session", "always"],
                "tool_title": "query", "tool_params": { "sql": "x" } },
        }));
        assert!(matches!(question.kind, AskKind::Permission { can_always: true, .. }));
        assert_eq!(shape.reply(&ALWAYS).unwrap()["_meta"], json!({ "persist": "session" }));

        let (question, _) = request(json!({ "mode": "url", "message": "m", "url": "https://x" }));
        assert!(matches!(question.kind, AskKind::Link { .. }));
        let (question, shape) = request(json!({ "mode": "openai/form", "message": "m" }));
        assert!(matches!(question.kind, AskKind::Unsupported { .. }));
        assert_eq!(shape.reply(&Decision::Decline).unwrap()["action"], "decline");
    }

    #[test]
    fn answers_in_passing_are_a_message() {
        let asked = [AsyncQuestion { title: "Which?".into(), options: None }];
        let (_, shape) = later("x".into(), Millis(1), "root", &asked);
        let answers = vec![Answer { question: "0".into(), values: vec!["A".into(), "B".into()] }];
        let message = shape.message(&Decision::Answers(answers));
        assert_eq!(message.as_deref(), Some("Which?\nAnswer: A, B"));
        assert_eq!(shape.message(&Decision::Decline), None);
    }
}
