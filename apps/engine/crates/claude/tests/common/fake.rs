//! `fake-claude` with a script, and short names for what a script says.

use claude::Claude;
use proc::{Environment, Environments};
use serde_json::{Value, json};
use std::{ffi::OsString, path::PathBuf, time::Duration};

pub struct Fake {
    pub claude: Claude,
    pub folder: tempfile::TempDir,
    script: PathBuf,
    pub life: base::Life,
    _end: tokio_util::sync::DropGuard,
}

impl Fake {
    pub fn new(script: Value) -> Self {
        Self::with(script, [])
    }
    pub fn with(script: Value, vars: impl IntoIterator<Item = (OsString, OsString)>) -> Self {
        let folder = testkit::folder().unwrap();
        let file = folder.path().join("script.json");
        std::fs::write(&file, script.to_string()).unwrap();
        std::fs::create_dir(folder.path().join("config")).unwrap();
        let own = [
            ("FAKE_CLAUDE".into(), file.clone().into_os_string()),
            ("CLAUDE_CONFIG_DIR".into(), folder.path().join("config").into_os_string()),
        ];
        let vars = std::env::vars_os().chain(own).chain(vars);
        let environments = Environments::fixed(Environment::from_vars(vars));
        let program = PathBuf::from(env!("CARGO_BIN_EXE_fake-claude"));
        let (life, end) = super::life();
        let claude = Claude::new(&life, environments, Some(program));
        Self { claude, folder, script: file, life, _end: end }
    }

    /// Its arguments and everything it received.
    pub fn log(&self) -> Vec<Value> {
        let log = std::fs::read_to_string(self.script.with_extension("json.log")).unwrap();
        log.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
    }
    pub fn arguments(&self) -> Vec<String> {
        let log = self.log();
        let arguments = log[0]["arguments"].as_array().unwrap();
        arguments.iter().map(|argument| argument.as_str().unwrap().to_owned()).collect()
    }
    /// The requests of this kind it received.
    pub fn requests(&self, subtype: &str) -> Vec<Value> {
        let requests = self.log().into_iter().map(|line| line["request"].clone());
        requests.filter(|request| request["subtype"] == subtype).collect()
    }
    /// Needs `beat` in the script.
    pub async fn is_alive(&self) -> bool {
        // One that ended before its first beat has no file.
        let beat = self.script.with_extension("json.beat");
        let size = || std::fs::metadata(&beat).map_or(0, |beat| beat.len());
        // Windows may tell the size of a file only after its process ended, so it
        // can grow once more. One that is alive goes on.
        let mut before = size();
        for _ in 0..10 {
            tokio::time::sleep(Duration::from_millis(300)).await;
            let now = size();
            if now == before {
                return false;
            }
            before = now;
        }
        true
    }
}

pub fn wait(message: Value) -> Value {
    json!({ "wait": message })
}
pub fn say(message: Value) -> Value {
    json!({ "say": message })
}
pub fn prompted() -> Value {
    wait(json!({ "type": "user" }))
}
pub fn lifecycle(prompt: &str, state: &str) -> Value {
    say(json!({ "type": "command_lifecycle", "command_uuid": prompt, "state": state,
                "session_id": "s1" }))
}
/// The next prompt is received and becomes the running turn.
pub fn turn(prompt: &str) -> [Value; 3] {
    [prompted(), lifecycle(prompt, "queued"), lifecycle(prompt, "started")]
}
pub fn stream(event: Value) -> Value {
    say(json!({ "type": "stream_event", "event": event, "parent_tool_use_id": null }))
}
/// Start of a reply with this much of its first text.
pub fn writing(id: &str, text: &str) -> [Value; 3] {
    [
        stream(json!({ "type": "message_start", "message": { "id": id } })),
        stream(json!({ "type": "content_block_start", "index": 0,
                       "content_block": { "type": "text", "text": "" } })),
        stream(json!({ "type": "content_block_delta", "index": 0,
                       "delta": { "type": "text_delta", "text": text } })),
    ]
}
pub fn assistant(uuid: &str, id: &str, block: Value) -> Value {
    say(json!({ "type": "assistant", "uuid": uuid, "parent_tool_use_id": null,
                "message": { "id": id, "content": [block] } }))
}
pub fn system(subtype: &str, mut fields: Value) -> Value {
    fields["type"] = json!("system");
    fields["subtype"] = json!(subtype);
    say(fields)
}
pub fn done() -> Value {
    say(json!({ "type": "result", "subtype": "success", "is_error": false, "session_id": "s1",
                "terminal_reason": "completed", "result": "" }))
}
pub fn permission(id: &str, agent: Option<&str>) -> Value {
    say(json!({ "type": "control_request", "request_id": id, "request": {
        "subtype": "can_use_tool", "tool_name": "Bash", "input": { "command": "ls" },
        "tool_use_id": "t1", "agent_id": agent } }))
}
/// Steps in order, from single ones and groups.
pub fn steps(parts: impl IntoIterator<Item = Vec<Value>>) -> Value {
    json!({ "steps": parts.into_iter().flatten().collect::<Vec<_>>() })
}
