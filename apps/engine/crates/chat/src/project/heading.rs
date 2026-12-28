//! The one line a tool call is known by while it is folded.
//!
//! The same rules as `session-chat-tool-heading.ts`, which the desktop uses for
//! evidence it has loaded; the contract test compares the two.

use super::input::{Fields, string};
use crate::{text::cut, wire::Execution};
use base::clip_utf16;
use harness::{ToolCall, ToolKind, ToolResult};

const SUMMARY: usize = 500;
const META: usize = 100;

#[derive(Debug, PartialEq, Eq)]
pub struct Titles {
    /// Never empty.
    pub summary: String,
    pub meta: Option<String>,
}

pub fn of_call(call: &ToolCall) -> Titles {
    use ToolKind as K;
    let input = Fields::of(call.input.as_str());
    let name = || {
        if call.title.is_empty() { "Tool".to_owned() } else { call.title.to_string() }
    };
    let general = || {
        let keys = ["description", "title", "query", "pattern", "url", "file_path", "path"];
        input.text(&keys).unwrap_or_else(name)
    };
    let path = input.text(&["file_path", "path", "filePath", "notebook_path"]);
    let or = |found: Option<String>, otherwise: &str| found.unwrap_or_else(|| otherwise.to_owned());
    let mut meta = None;
    let summary = match call.kind {
        K::Shell => {
            let command = input.text(&["command", "cmd", "input"]).unwrap_or_default();
            let first = clip_utf16(&command, SUMMARY).text.split('\n').next().unwrap_or_default();
            if first.is_empty() { general() } else { first.to_owned() }
        }
        K::Read => {
            let mut paths: Vec<String> = path.into_iter().collect();
            for action in input.list(&["commandActions", "command_actions"]) {
                let action = Fields::of(action.get());
                if action.text(&["type"]).as_deref() == Some("read")
                    && let Some(file) = action.text(&["path", "name"])
                    && !paths.contains(&file)
                {
                    paths.push(file);
                }
            }
            let more = match paths.len() {
                0 | 1 => String::new(),
                count => format!(" +{} more", count - 1),
            };
            let first = paths.into_iter().next().unwrap_or_else(general);
            cut(&first, SUMMARY - more.len()) + &more
        }
        K::Write | K::Edit => path.unwrap_or_else(general),
        K::ViewImage => or(path, "Image"),
        K::FileChanges => match input.list(&["changes"]).len() {
            0 => or(path, "File changes"),
            1 => "1 file".into(),
            count => format!("{count} files"),
        },
        K::EditNotebook => or(path, "Notebook cell"),
        K::Grep | K::Glob => or(input.text(&["pattern", "query", "path"]), "Repository search"),
        K::WebSearch | K::WebFetch => {
            let found = input
                .text(&["query", "url", "search_term"])
                .or_else(|| input.object("action").text(&["url", "pattern"]))
                .or_else(|| {
                    let first = input.list(&["queries"]).first().map(|raw| Fields::of(raw.get()));
                    first?.text(&["q", "query"])
                });
            or(found, "Web search")
        }
        K::Todos => {
            let todos = input.list(&["todos", "items", "plan"]);
            let done = todos.iter().filter(|todo| {
                let todo = Fields::of(todo.get());
                let status = todo.text(&["status"]);
                todo.is_true("completed")
                    || matches!(status.as_deref(), Some("completed" | "done" | "success"))
            });
            match todos.len() {
                0 => "Update plan".into(),
                count => format!("{} of {count} complete", done.count()),
            }
        }
        K::Agent | K::AgentMessage => input
            .text(&["description", "task_name", "target", "agent_id"])
            .unwrap_or_else(|| if call.title.is_empty() { "Agent".into() } else { name() }),
        K::Ask => {
            let first = input.list(&["questions"]).first().map(|raw| Fields::of(raw.get()));
            or(first.and_then(|first| first.text(&["question", "header", "title"])), "Question")
        }
        K::EnterPlan => "Enter plan mode".into(),
        K::ExitPlan => "Review plan".into(),
        K::Worktree => input
            .text(&["name", "branch", "path"])
            .unwrap_or_else(|| if call.title.is_empty() { "Workspace".into() } else { name() }),
        K::Lsp => or(input.text(&["operation", "method"]), "Code intelligence"),
        K::Skill => or(input.text(&["skill", "name"]), "Skill"),
        K::Mcp => {
            meta = input.text(&["server"]);
            match input.text(&["tool"]) {
                Some(tool) => spoken(&tool),
                None if call.title.is_empty() => "Connected tool".into(),
                None => name(),
            }
        }
        K::Other => general(),
    };
    let summary = if summary.is_empty() { name() } else { summary };
    Titles { summary: cut(&summary, SUMMARY), meta: meta.map(|meta| cut(&meta, META)) }
}

/// What the result adds to the heading of its call.
pub fn of_result(
    kind: Option<ToolKind>,
    result: &ToolResult,
    failed: bool,
    execution: Option<&Execution>,
) -> Option<String> {
    let interrupted = execution.is_some_and(|known| known.interrupted == Some(true));
    let exit = execution.and_then(|known| known.exit_code);
    match kind {
        Some(ToolKind::Shell | ToolKind::Read) | None if interrupted => Some("Interrupted".into()),
        Some(ToolKind::Shell) | None => exit.map(|code| format!("Exit {code}")),
        Some(ToolKind::Read) => exit.filter(|code| *code != 0).map(|code| format!("Exit {code}")),
        Some(ToolKind::Glob) if !failed => {
            // A result may itself be JSON. Only plain text is a list of paths.
            let text = match serde_json::from_str::<&serde_json::value::RawValue>(&result.text) {
                Ok(raw) => string(raw)?,
                Err(_) => result.text.clone(),
            };
            match text.trim().split('\n').filter(|line| !line.is_empty()).count() {
                0 => None,
                count => Some(format!("{count} paths")),
            }
        }
        _ => None,
    }
}

/// `mcp__db__runQuery_by_id` reads as `RunQuery by ID`, close to how a person
/// would say it.
fn spoken(tool: &str) -> String {
    let bare = tool
        .strip_prefix("mcp__")
        .and_then(|rest| rest.split_once("__"))
        .filter(|(server, _)| !server.is_empty() && !server.contains('_'))
        .map_or(tool, |(_, tool)| tool);
    let mut words = String::with_capacity(bare.len() + 8);
    let mut before = ' ';
    for c in bare.chars() {
        let gap = matches!(c, '_' | '-');
        if before.is_ascii_lowercase() && c.is_ascii_uppercase() {
            words.push(' ');
        }
        if !(gap && matches!(before, '_' | '-')) {
            words.push(if gap || c == '.' { ' ' } else { c });
        }
        before = c;
    }
    let mut out = String::with_capacity(words.len() + 16);
    let mut rest = words.as_str();
    while !rest.is_empty() {
        let is_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
        let end = rest.find(|c| !is_word(c)).unwrap_or(rest.len());
        let word = &rest[..end];
        match word.to_ascii_lowercase().as_str() {
            "cwd" if word == "cwd" => out.push_str("Working directory"),
            "url" | "uri" | "id" | "cwd" => out.push_str(&word.to_ascii_uppercase()),
            _ => out.push_str(word),
        }
        let gap = rest[end..].find(is_word).map_or(rest.len(), |start| end + start);
        out.push_str(&rest[end..gap]);
        rest = &rest[gap..];
    }
    let mut chars = out.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => out,
    }
}
