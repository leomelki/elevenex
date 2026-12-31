//! Antigravity's own log of a conversation, and what it shows.
//!
//! The CLI appends one JSON line per finished step to `transcript_full.jsonl`,
//! a few milliseconds after it happened. Steps are numbered from zero, the
//! live stream can use the same numbers, and a tool's result is the step right
//! after its call. So the log alone defines the items, live and saved alike;
//! the stream only fills in text while a step is still being written.
//!
//! Steps that failed before producing anything are numbered but not logged.

use base::Millis;
use harness::jsonl::Row;
use harness::{
    Body, Delivery, Execution, Image, Inbound, Item, Json, NativeAgent, Notice, NoticeKind, Phase,
    Tone, ToolCall, ToolResult, UserMessage, Work, WorkKind, WorkStatus,
};
use serde::Deserialize;
use serde_json::Value;
use std::{borrow::Cow, collections::VecDeque, sync::Arc};

use crate::tools::describe;

#[derive(Deserialize)]
pub struct Step<'a> {
    pub step_index: u64,
    #[serde(borrow, default)]
    source: Cow<'a, str>,
    #[serde(borrow, default)]
    r#type: Cow<'a, str>,
    #[serde(borrow, default)]
    status: Cow<'a, str>,
    #[serde(borrow, default)]
    created_at: Cow<'a, str>,
    #[serde(borrow, default)]
    content: Cow<'a, str>,
    #[serde(borrow, default)]
    thinking: Cow<'a, str>,
    #[serde(borrow, default)]
    error: Cow<'a, str>,
    #[serde(default)]
    exit_code: Option<i64>,
    #[serde(default)]
    tool_calls: Vec<Use>,
    #[serde(default)]
    pub media: Vec<Media>,
}
#[derive(Deserialize)]
struct Use {
    #[serde(default)]
    name: String,
    #[serde(default)]
    args: Value,
}
#[derive(Deserialize)]
pub struct Media {
    #[serde(default)]
    pub mime_type: String,
    #[serde(default)]
    pub uri: String,
}

impl Step<'_> {
    pub fn is_prompt(&self) -> bool {
        self.r#type == "USER_INPUT"
    }
    pub fn is_reply(&self) -> bool {
        self.r#type == "PLANNER_RESPONSE"
    }
    /// A reply that calls no tool, which is how the agent stops.
    pub fn is_last(&self) -> bool {
        self.is_reply() && self.tool_calls.is_empty()
    }
    pub fn is_failed(&self) -> bool {
        self.status == "ERROR"
    }
    pub fn is_canceled(&self) -> bool {
        self.status == "CANCELED" || self.error.contains("canceled")
    }
}

/// A tool call of the newest reply.
#[derive(Clone)]
struct Call {
    item: Item,
    name: String,
    /// The agent wants its plan reviewed.
    plan: Option<String>,
    daemon: bool,
    answered: bool,
}

/// More calls than this never wait for the stream. Bounds saved histories,
/// which have no stream at all.
const UNCLAIMED: usize = 256;

/// Something that goes on after its tool call returned.
#[derive(Clone)]
struct Running {
    /// The agent's name for the task, or the subagent's conversation.
    native: String,
    call: Arc<str>,
    title: String,
    since: Millis,
    daemon: bool,
    /// The result to complete when a command ends. `None` for subagents.
    result: Option<Item>,
}

/// Follows one conversation's steps. Cloned to resume reading later.
#[derive(Clone, Default)]
pub struct Projector {
    reply: u64,
    calls: Vec<Call>,
    /// Calls the live stream has not named yet, across replies: whoever reads
    /// the stream may be behind the log.
    unclaimed: VecDeque<(String, Arc<str>)>,
    running: Vec<Running>,
    /// Every subagent started here, with its role.
    agents: Vec<(String, String)>,
}

impl Projector {
    pub fn step(&mut self, step: &Step) -> Vec<Row> {
        let at = Millis::parse(&step.created_at).unwrap_or_default();
        let number = step.step_index;
        match (step.r#type.as_ref(), step.source.as_ref()) {
            ("USER_INPUT", _) => {
                self.calls.clear();
                let body = Body::User(UserMessage {
                    text: typed(&step.content).to_owned(),
                    images: images(&step.media),
                    // Forks are cut at exactly these steps.
                    editable: true,
                    // The log does not tell messages that joined a turn apart.
                    steered: false,
                });
                vec![add(format!("s{number}"), at, body)]
            }
            ("PLANNER_RESPONSE", _) => self.reply(step, at),
            ("CHECKPOINT", _) => {
                vec![notice(
                    number,
                    at,
                    NoticeKind::Compaction,
                    Tone::Info,
                    "Context compacted",
                    "",
                )]
            }
            ("SYSTEM_MESSAGE", _) => self.told(number, at, &step.content),
            (_, "MODEL") => self.result(step, at),
            _ => vec![],
        }
    }

    fn reply(&mut self, step: &Step, at: Millis) -> Vec<Row> {
        let number = step.step_index;
        let mut rows = Vec::new();
        if !step.thinking.is_empty() {
            let body = Body::Thinking { text: step.thinking.clone().into() };
            rows.push(add(thinking_id(number), at, body));
        }
        if !step.content.is_empty() {
            let ended = step.is_last() && step.status == "DONE";
            let phase = match (ended, step.is_last()) {
                (true, _) => Some(Phase::Final),
                (_, false) => Some(Phase::Commentary),
                _ => None,
            };
            let text = step.content.clone().into();
            rows.push(add(text_id(number), at, Body::Assistant { text, phase, plan: false }));
        }
        self.reply = number;
        self.calls.clear();
        for (index, call) in step.tool_calls.iter().enumerate() {
            let id: Arc<str> = format!("s{number}:{index}").into();
            let feedback = call.args["ArtifactMetadata"]["RequestFeedback"] == true;
            let plan = call.args["Content"].as_str().filter(|_| feedback).map(str::to_owned);
            let daemon = call.args["IsDaemon"] == true;
            let tool = describe(&call.name, call.args.clone());
            let body = Body::Call(ToolCall {
                call_id: id.clone(),
                kind: tool.kind,
                title: tool.title.as_ref().into(),
                name: call.name.as_str().into(),
                input: Json::from_value(&tool.input),
                agent: None,
            });
            let item = Item { id, at, body };
            rows.push(item.clone().into());
            let name = call.name.clone();
            if self.unclaimed.len() == UNCLAIMED {
                self.unclaimed.pop_front();
            }
            self.unclaimed.push_back((name.clone(), item.id.clone()));
            self.calls.push(Call { item, name, plan, daemon, answered: false });
        }
        if step.status == "ERROR" {
            rows.push(if step.is_canceled() {
                let id = format!("s{number}:stopped");
                told(id, at, NoticeKind::Interruption, Tone::Info, "Stopped", "", None)
            } else {
                add(format!("s{number}:error"), at, Body::Error { text: step.error.clone().into() })
            });
        }
        rows
    }

    /// The outcome of a tool call. Each call has the step after the last one.
    fn result(&mut self, step: &Step, at: Millis) -> Vec<Row> {
        let expected = step.step_index.checked_sub(self.reply + 1).map(|index| index as usize);
        let position = expected
            .filter(|index| self.calls.get(*index).is_some_and(|call| !call.answered))
            .or_else(|| self.calls.iter().position(|call| !call.answered));
        let Some(call) = position.and_then(|position| self.calls.get_mut(position)) else {
            return vec![];
        };
        call.answered = true;
        let output = without_times(&step.content);
        // A failed step repeats its error in the content, cut short.
        let text = if step.error.is_empty() { output } else { &step.error };
        // Some CLI versions only record the exit status in the command
        // header. Never infer it from arbitrary lines in a program's output.
        let exit_code = step.exit_code.or_else(|| {
            if call.name != "run_command" {
                return None;
            }
            output
                .lines()
                .next()?
                .strip_prefix("Command exited with code ")?
                .strip_suffix('.')?
                .parse()
                .ok()
        });
        let failed = !matches!(step.status.as_ref(), "DONE" | "RUNNING")
            || exit_code.is_some_and(|code| code != 0);
        let id = call.item.id.clone();
        let result = ToolResult {
            call_id: id.clone(),
            text: text.to_owned(),
            failed,
            images: images(&step.media),
            execution: (call.name == "run_command").then(|| Execution {
                exit_code,
                interrupted: step.is_canceled().then_some(true),
                ..Execution::default()
            }),
            detail: None,
        };
        let item = Item { id: format!("{id}:result").into(), at, body: Body::Result(result) };
        let mut rows = vec![item.clone().into()];
        if let Some(text) = call.plan.take().filter(|_| !failed) {
            let body = Body::Assistant { text, phase: None, plan: true };
            rows.push(add(format!("{id}:plan"), at, body));
        }
        if step.status == "RUNNING"
            && let Some(native) = between(output, "background task with task id: ", "\n")
        {
            let title = between(output, "Task Description: ", "\n").unwrap_or(&call.name);
            self.running.push(Running {
                native: native.to_owned(),
                call: id,
                title: title.to_owned(),
                since: at,
                daemon: call.daemon,
                result: Some(item),
            });
        } else if call.name == "invoke_subagent"
            && let Some(native) = between(output, "\"conversationId\":", ",")
        {
            let native = native.trim().trim_matches('"').to_owned();
            if let Body::Call(tool) = &mut call.item.body {
                let title =
                    tool.input.value()["description"].as_str().unwrap_or_default().to_owned();
                tool.agent = Some(NativeAgent {
                    id: native.as_str().into(),
                    model: None,
                    status: None,
                    detail: None,
                });
                self.agents.push((native.clone(), title.clone()));
                self.running.push(Running {
                    native,
                    call: id,
                    title,
                    since: at,
                    daemon: false,
                    result: None,
                });
            }
            rows.insert(0, Row { item: call.item.clone(), replaces: true });
        }
        rows
    }

    /// Messages the runtime puts in front of the agent.
    fn told(&mut self, number: u64, at: Millis, content: &str) -> Vec<Row> {
        let content =
            between(content, "<SYSTEM_MESSAGE>\n", "\n</SYSTEM_MESSAGE>").unwrap_or(content);
        let sender = between(content, " sender=", " ").unwrap_or_default();
        let text = content.split_once(" content=").map_or(content, |(_, text)| text);

        if let Some((native, output)) = finished(text)
            && let Some(position) = self.running.iter().position(|run| run.native == native)
            && let Some(mut item) = self.running.remove(position).result
            && let Body::Result(result) = &mut item.body
        {
            let code = between(output, "Command exited with code ", ".");
            let code = code.and_then(|code| code.parse().ok());
            result.text = output.to_owned();
            result.failed = code.is_some_and(|code: i64| code != 0);
            result.execution = Some(Execution { exit_code: code, ..Execution::default() });
            return vec![Row { item, replaces: true }];
        }
        if text.contains("background tasks have been stopped due to server restart") {
            self.running.clear();
            let title = "Background work was stopped when Antigravity restarted";
            return vec![notice(number, at, NoticeKind::Background, Tone::Warning, title, "")];
        }
        let idle =
            text.strip_prefix("Subagent ").and_then(|rest| rest.split_once(" has gone idle"));
        let from = idle.map_or(sender, |(native, _)| native);
        if let Some((native, role)) = self.agents.iter().find(|(native, _)| native == from).cloned()
        {
            let (delivery, title, detail) = match idle {
                Some((_, rest)) => {
                    self.running.retain(|run| run.native != native);
                    let said = rest.split_once("most recent response: ").map(|(_, said)| said);
                    (Delivery::Completed, format!("{role} finished"), said.unwrap_or_default())
                }
                None => (Delivery::Message, format!("Message from {role}"), text),
            };
            let inbound = Inbound {
                name: Some(role),
                agent_id: Some(native.into()),
                delivery,
                withheld: false,
            };
            let id = format!("s{number}");
            let (kind, tone) = (NoticeKind::Agent, Tone::Info);
            return vec![told(id, at, kind, tone, &title, detail, Some(inbound))];
        }
        let title = "Message from Antigravity";
        vec![notice(number, at, NoticeKind::Notification, Tone::Info, title, text)]
    }

    /// The next call of this tool that the stream has not named yet.
    pub fn claim(&mut self, name: &str) -> Option<Arc<str>> {
        let position = self.unclaimed.iter().position(|(called, _)| called == name)?;
        self.unclaimed.remove(position).map(|(_, id)| id)
    }
    pub fn answered(&self, call: &str) -> bool {
        // Calls of earlier replies were all answered before the next one.
        self.calls.iter().find(|open| open.item.id.as_ref() == call).is_none_or(|c| c.answered)
    }

    pub fn work(&self) -> Vec<Work> {
        let work = |run: &Running| Work {
            id: run.native.as_str().into(),
            kind: match run.result {
                Some(_) => WorkKind::Task,
                None => WorkKind::Agent {
                    agent_id: run.native.as_str().into(),
                    name: Some(run.title.clone()),
                    role: None,
                    model: None,
                    effort: None,
                    context: None,
                },
            },
            title: run.title.clone(),
            detail: String::new(),
            status: WorkStatus::Running,
            started_at: Some(run.since),
            // The turn stays open for everything but daemons.
            background: run.daemon,
            can_stop: false,
            can_background: false,
            call_id: Some(run.call.clone()),
            tokens: None,
            tool_uses: None,
        };
        self.running.iter().map(work).collect()
    }
    /// The turn is over. Only daemons outlive it, and nothing outlives a stop.
    pub fn settle(&mut self, stopped: bool) {
        self.running.retain(|run| run.daemon && !stopped);
        self.unclaimed.clear();
    }
}

pub fn text_id(step: u64) -> String {
    format!("s{step}:text")
}
pub fn thinking_id(step: u64) -> String {
    format!("s{step}:thinking")
}
/// The step an item came from.
pub fn step_of(item: &str) -> Option<u64> {
    item.strip_prefix('s')?.split(':').next()?.parse().ok()
}

fn add(id: String, at: Millis, body: Body) -> Row {
    Item { id: id.into(), at, body }.into()
}
fn notice(step: u64, at: Millis, kind: NoticeKind, tone: Tone, title: &str, detail: &str) -> Row {
    told(format!("s{step}"), at, kind, tone, title, detail, None)
}
fn told(
    id: String,
    at: Millis,
    kind: NoticeKind,
    tone: Tone,
    title: &str,
    detail: &str,
    inbound: Option<Inbound>,
) -> Row {
    let (title, detail) = (title.to_owned(), detail.trim().to_owned());
    add(id, at, Body::Notice(Notice { kind, tone, title, detail, inbound }))
}

fn images(media: &[Media]) -> Vec<Image> {
    let images = media.iter().enumerate().filter(|(_, m)| m.mime_type.starts_with("image/"));
    images.map(|(index, m)| Image::Saved { mime: m.mime_type.as_str().into(), index }).collect()
}

/// What the person sent, without the context the CLI wraps around it. The last
/// closing tag is the CLI's own, whatever the text contains.
fn typed(content: &str) -> &str {
    let inner = content.strip_prefix("<USER_REQUEST>\n");
    inner.and_then(|rest| Some(&rest[..rest.rfind("\n</USER_REQUEST>")?])).unwrap_or(content)
}

/// The CLI sometimes writes the same timestamp pair twice.
fn without_times(content: &str) -> &str {
    let mut rest = content;
    for label in ["Created At: ", "Completed At: "] {
        if rest.starts_with(label) {
            rest = rest.split_once('\n').map_or("", |(_, rest)| rest);
        }
    }
    let header = &content[..content.len() - rest.len()];
    rest.strip_prefix(header).unwrap_or(rest)
}

fn finished(text: &str) -> Option<(&str, &str)> {
    let rest = text.strip_prefix("Task id \"")?;
    let (native, rest) = rest.split_once("\" finished with result:")?;
    Some((native, rest.trim_start_matches('\n')))
}

fn between<'a>(text: &'a str, start: &str, end: &str) -> Option<&'a str> {
    let (_, rest) = text.split_once(start)?;
    Some(rest.split_once(end).map_or(rest, |(inner, _)| inner))
}
