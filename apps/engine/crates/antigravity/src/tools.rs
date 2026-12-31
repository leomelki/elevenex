//! Antigravity's tools in the common vocabulary.

use harness::tool::{Classified, classify};
use serde_json::{Map, Value, json};

/// Antigravity capitalizes its arguments. These have a common name.
const FIELDS: [(&str, &str); 8] = [
    ("Path", "file_path"),
    ("Content", "content"),
    ("Target", "old_string"),
    ("Replacement", "new_string"),
    ("CommandLine", "command"),
    ("Url", "url"),
    ("Prompt", "prompt"),
    ("Role", "description"),
];

pub fn describe(name: &str, arguments: Value) -> Classified {
    let mut data = match arguments {
        Value::Object(data) => data,
        other => return classify(name, other),
    };
    // Recent clients expose each Elevenex tool directly. The server name is
    // fixed here, so underscores inside a tool name stay intact.
    if let Some(tool) = name.strip_prefix("mcp_elevenex_").filter(|tool| !tool.is_empty()) {
        return classify(&format!("mcp__elevenex__{tool}"), data.into());
    }
    // Older clients route everything through one tool.
    if name == "call_mcp_tool" {
        let take = |data: &mut Map<String, Value>, key: &str| {
            data.remove(key).and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default()
        };
        let (server, tool) = (take(&mut data, "ServerName"), take(&mut data, "ToolName"));
        let arguments = data.remove("Arguments").filter(Value::is_object).unwrap_or(json!({}));
        return classify(&format!("mcp__{server}__{tool}"), arguments);
    }
    for (from, to) in FIELDS {
        if let Some(value) = data.remove(from) {
            data.entry(to).or_insert(value);
        }
    }
    if let Some(Value::Array(edits)) = data.remove("Edits") {
        let edit = |edit: Value| json!({ "old_string": edit["Target"], "new_string": edit["Replacement"] });
        data.insert("edits".into(), edits.into_iter().map(edit).collect());
    }
    if let Some(Value::Array(steps)) = data.remove("steps") {
        let step = |step: Value| json!({ "content": step["title"], "status": status(&step) });
        data.insert("todos".into(), steps.into_iter().map(step).collect());
    }
    let common = match name {
        "invoke_subagent" => "agent",
        "ask_question" => "AskUserQuestion",
        "update_steps" => "TodoWrite",
        "search_web" => "web_search",
        "read_url" | "read_url_content" => "web_fetch",
        "edit_file" => "edit",
        "run_command" => "bash",
        "find_files" => "glob",
        other => other,
    };
    classify(common, data.into())
}

fn status(step: &Value) -> &str {
    match step["status"].as_str().unwrap_or_default() {
        "done" | "skipped" => "completed",
        "failed" => "cancelled",
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use harness::ToolKind as K;

    #[test]
    fn speaks_the_common_vocabulary() {
        let check = |name: &str, input: Value, kind: K, field: &str, value: Value| {
            let tool = describe(name, input);
            assert_eq!((tool.kind, &tool.input[field]), (kind, &value), "{name}");
        };
        let path = json!({ "Path": "/a" });
        check("read_file", path.clone(), K::Read, "file_path", json!("/a"));
        check("write_file", path, K::Write, "file_path", json!("/a"));
        let edit = json!({ "Path": "/a", "Target": "x", "Replacement": "y" });
        check("edit_file", edit, K::Edit, "old_string", json!("x"));
        let run = json!({ "CommandLine": "ls", "toolSummary": "List" });
        check("run_command", run, K::Shell, "command", json!("ls"));
        let mcp = json!({ "ServerName": "db", "ToolName": "run", "Arguments": { "sql": "1" } });
        check("call_mcp_tool", mcp.clone(), K::Mcp, "sql", json!("1"));
        check("call_mcp_tool", mcp, K::Mcp, "tool", json!("run"));
        let direct = json!({ "child": 4, "toolSummary": "Start verification" });
        check("mcp_elevenex_lead_dispatch", direct.clone(), K::Mcp, "tool", json!("lead_dispatch"));
        check("mcp_elevenex_lead_dispatch", direct, K::Mcp, "server", json!("elevenex"));
        let steps = json!({ "steps": [{ "title": "One", "status": "done" }] });
        let todo = json!([{ "content": "One", "status": "completed" }]);
        check("update_steps", steps, K::Todos, "todos", todo);
        check("invoke_subagent", json!({ "Role": "R" }), K::Agent, "description", json!("R"));
    }
}
