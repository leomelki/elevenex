//! One vocabulary for tools that every agent names differently.

use crate::shell;
use serde_json::{Map, Value, json};
use std::borrow::Cow;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ToolKind {
    Read,
    ViewImage,
    Write,
    Edit,
    EditNotebook,
    Shell,
    Grep,
    Glob,
    WebFetch,
    WebSearch,
    FileChanges,
    /// Runs a subagent.
    Agent,
    /// Talks to subagents already running.
    AgentMessage,
    Todos,
    Ask,
    EnterPlan,
    ExitPlan,
    Worktree,
    Lsp,
    Skill,
    Mcp,
    Other,
}

impl ToolKind {
    /// The name clients know it by.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::ViewImage => "image_view",
            Self::Write => "write",
            Self::Edit => "edit",
            Self::EditNotebook => "notebook_edit",
            Self::Shell => "bash",
            Self::Grep => "grep",
            Self::Glob => "glob",
            Self::WebFetch => "web_fetch",
            Self::WebSearch => "web_search",
            Self::FileChanges => "file_changes",
            Self::Agent => "task_agent",
            Self::AgentMessage => "agent_collaboration",
            Self::Todos => "todo_write",
            Self::Ask => "ask_user_question",
            Self::EnterPlan => "enter_plan_mode",
            Self::ExitPlan => "exit_plan_mode",
            Self::Worktree => "worktree",
            Self::Lsp => "lsp",
            Self::Skill => "skill",
            Self::Mcp => "mcp",
            Self::Other => "unknown",
        }
    }
    /// Whether running it can change files in the checkout.
    pub fn may_write(self) -> bool {
        matches!(
            self,
            Self::Write | Self::Edit | Self::EditNotebook | Self::FileChanges | Self::Shell
        )
    }
}

/// A tool call in the common vocabulary.
#[derive(Debug, PartialEq)]
pub struct Classified {
    pub kind: ToolKind,
    pub title: Cow<'static, str>,
    /// `read`, `write` and `edit` have `file_path`, edits `old_string` and
    /// `new_string`, shell calls `command`, MCP calls `server` and `tool`.
    pub input: Value,
}

/// Translate an agent's tool name and input. Adapters call this for every tool
/// so the rest of the engine never sees a provider's spelling.
pub fn classify(name: &str, input: Value) -> Classified {
    use ToolKind as K;
    let mut data = match input {
        Value::Object(map) => map,
        // A bare command string is the only useful non-object input.
        Value::String(text) => Map::from_iter([("input".to_owned(), Value::String(text))]),
        Value::Array(argv) => Map::from_iter([("input".to_owned(), Value::Array(argv))]),
        _ => Map::new(),
    };
    let key = squash(name);
    let named = |kind, title: &'static str, data| Classified {
        kind,
        title: title.into(),
        input: Value::Object(data),
    };
    let mcp_name = name.to_ascii_lowercase().starts_with("mcp");
    let has_server = data.get("server").is_some_and(Value::is_string);

    if !mcp_name && !has_server && name != "SendMessage" {
        let last = squash(name.rsplit('.').next().unwrap_or(name));
        // `wait` with a cell id waits for a notebook cell, not for an agent.
        let cell = last == "wait" && data.contains_key("cell_id");
        if let Some(title) = collaboration(&last).filter(|_| !cell) {
            return named(K::AgentMessage, title, data);
        }
    }

    match key.as_str() {
        "read" | "fileread" | "filereadtool" | "readfile" | "readmanyfiles" => {
            set_path(&mut data);
            named(K::Read, "Read", data)
        }
        "viewimage" if !has_server || data["server"] == "codex" => {
            let arguments = match data.remove("arguments") {
                Some(Value::Object(arguments)) => arguments,
                _ => data,
            };
            named(K::ViewImage, "View image", arguments)
        }
        "write" | "filewrite" | "filewritetool" | "writefile" | "create" => {
            set_path(&mut data);
            let creates = data.get("old_string").is_some_and(|old| old == "");
            named(K::Write, if creates { "Create" } else { "Write" }, data)
        }
        "edit"
        | "multiedit"
        | "fileedit"
        | "fileedittool"
        | "strreplace"
        | "strreplacebasededittool" => {
            set_path(&mut data);
            for (from, to) in [("oldString", "old_string"), ("newString", "new_string")] {
                if let Some(value) = data.remove(from) {
                    data.insert(to.into(), value);
                }
            }
            named(K::Edit, "Edit", data)
        }
        "notebookedit" => named(K::EditNotebook, "Edit notebook", data),
        "bash" | "shell" | "powershell" | "shellcommand" | "runshellcommand" | "execcommand" => {
            let command = command_text(&data);
            // An agent that knows its command only reads a file says so.
            let reads = read_target(&data);
            data.insert("command".into(), command.into());
            match reads {
                Some(path) => {
                    data.insert("file_path".into(), path.into());
                    named(K::Read, "Read", data)
                }
                None if key == "powershell" => named(K::Shell, "PowerShell", data),
                None => named(K::Shell, "Bash", data),
            }
        }
        "grep" | "searchfilecontent" => named(K::Grep, "Grep", data),
        "glob" => named(K::Glob, "Glob", data),
        "listdirectory" | "ls" | "list" => named(K::Glob, "List", data),
        "webfetch" => named(K::WebFetch, "WebFetch", data),
        "websearch" | "googlewebsearch" => named(K::WebSearch, "WebSearch", data),
        "filechanges" | "patch" | "applypatch" => named(K::FileChanges, "File changes", data),
        "task" | "subagent" | "agent" | "agenttool" => named(K::Agent, "Agent", data),
        "todowrite" | "writetodos" | "updateplan" | "functions.updateplan" => {
            named(K::Todos, "Todos", data)
        }
        "askuserquestion" | "question" | "requestuserinput" | "requestuserinputasync" => {
            named(K::Ask, "Question", data)
        }
        "enterplanmode" | "planenter" => named(K::EnterPlan, "Plan mode", data),
        "exitplanmode" | "planexit" => named(K::ExitPlan, "Plan review", data),
        "lsp" | "lsptool" => named(K::Lsp, "LSP", data),
        "skill" | "skilltool" => named(K::Skill, "Skill", data),
        "enterworktree" | "exitworktree" => {
            Classified { kind: K::Worktree, title: name.to_owned().into(), input: data.into() }
        }
        _ if mcp_name || has_server => {
            let mut parts = name.splitn(3, "__");
            let (_, server, tool) = (parts.next(), parts.next(), parts.next());
            if let (false, Some(server)) = (has_server, server) {
                data.insert("server".into(), server.into());
            }
            data.insert("tool".into(), tool.unwrap_or(name).into());
            named(K::Mcp, "MCP", data)
        }
        _ => {
            let title = if name.is_empty() { "Tool" } else { name };
            Classified { kind: K::Other, title: title.to_owned().into(), input: data.into() }
        }
    }
}

fn squash(name: &str) -> String {
    name.chars()
        .filter(|c| !matches!(c, '_' | '-') && !c.is_whitespace())
        .flat_map(char::to_lowercase)
        .collect()
}

fn collaboration(name: &str) -> Option<&'static str> {
    Some(match name {
        "spawnagent" => "Delegate task",
        "sendmessage" => "Message agent",
        "sendinput" => "Send input",
        "followuptask" => "Assign follow-up",
        "wait" | "waitagent" => "Wait for agents",
        "listagents" => "Check agents",
        "interruptagent" => "Interrupt agent",
        "resumeagent" => "Resume agent",
        "closeagent" => "Close agent",
        _ => return None,
    })
}

fn set_path(data: &mut Map<String, Value>) {
    let path = ["file_path", "path", "filePath"]
        .iter()
        .find_map(|key| data.get(*key).and_then(Value::as_str))
        .unwrap_or_default()
        .to_owned();
    data.insert("file_path".into(), json!(path));
}

fn command_text(data: &Map<String, Value>) -> String {
    let read = |value: &Value| match value {
        Value::String(text) => shell::unwrap(text).to_owned(),
        Value::Array(argv) => argv
            .iter()
            .map(Value::as_str)
            .collect::<Option<Vec<_>>>()
            .map(|argv| shell::from_argv(&argv))
            .unwrap_or_default(),
        _ => String::new(),
    };
    ["command", "cmd", "input"]
        .iter()
        .filter_map(|key| data.get(*key).map(read))
        .find(|text| !text.is_empty())
        .unwrap_or_default()
}

fn read_target(data: &Map<String, Value>) -> Option<String> {
    let actions = data.get("commandActions").or_else(|| data.get("command_actions"))?;
    let action = actions.as_array()?.iter().find(|action| action["type"] == "read")?;
    ["path", "name"]
        .iter()
        .filter_map(|key| action[*key].as_str())
        .find(|path| !path.trim().is_empty())
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(name: &str, input: Value, kind: ToolKind, title: &str, field: (&str, Value)) {
        let tool = classify(name, input);
        assert_eq!((tool.kind, tool.title.as_ref()), (kind, title), "{name}");
        assert_eq!(tool.input[field.0], field.1, "{name}");
    }

    #[test]
    fn translates_each_agents_names_to_one_vocabulary() {
        use ToolKind as K;
        check("Read", json!({"file_path": "a"}), K::Read, "Read", ("file_path", json!("a")));
        check("read_file", json!({"path": "a"}), K::Read, "Read", ("file_path", json!("a")));
        let edit = json!({"filePath": "a", "oldString": "x", "newString": "y"});
        check("edit", edit.clone(), K::Edit, "Edit", ("old_string", json!("x")));
        check("edit", edit, K::Edit, "Edit", ("new_string", json!("y")));
        let argv = json!({"command": ["bash", "-lc", "ls -a"]});
        check("shell", argv, K::Shell, "Bash", ("command", json!("ls -a")));
        check("exec_command", json!({"cmd": "ls"}), K::Shell, "Bash", ("command", json!("ls")));
        let read =
            json!({"command": "cat a.rs", "commandActions": [{"type": "read", "path": "a.rs"}]});
        check("shell", read, K::Read, "Read", ("file_path", json!("a.rs")));
        check(
            "collab.spawn_agent",
            json!({"m": 1}),
            K::AgentMessage,
            "Delegate task",
            ("m", json!(1)),
        );
        check("mcp__db__run__sql", json!({}), K::Mcp, "MCP", ("tool", json!("run__sql")));
        check("query", json!({"server": "db"}), K::Mcp, "MCP", ("tool", json!("query")));
        check("Mystery", json!({"a": 1}), K::Other, "Mystery", ("a", json!(1)));
        check("wait", json!({"cell_id": 1}), K::Other, "wait", ("cell_id", json!(1)));
    }
}
