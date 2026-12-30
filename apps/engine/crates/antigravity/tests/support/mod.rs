//! A scripted `agy` on the PATH, with a home of its own.
#![allow(dead_code)]

pub mod model;

use antigravity::Antigravity;
use base::Life;
use harness::{
    Conversation, Event, Harness, Item, Launch, Prompt, Saved, Selection, testing::Recorder,
};
use proc::{Environment, Environments};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    ffi::OsString,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

pub const SOON: Duration = Duration::from_secs(20);
pub const ID: &str = "11111111-aaaa";

pub struct Fake {
    pub folder: tempfile::TempDir,
    pub life: Life,
    pub agy: Antigravity,
}

pub fn environment(home: &Path, own: &[(&str, OsString)]) -> Environments {
    let replaced = |key: &OsString| {
        let same = |name: &str| key.eq_ignore_ascii_case(name);
        same("HOME") || same("USERPROFILE") || own.iter().any(|(name, _)| same(name))
    };
    let vars = std::env::vars_os().filter(|(key, _)| !replaced(key));
    let homes = [("HOME", home.into()), ("USERPROFILE", home.into())];
    let own = homes.into_iter().chain(own.iter().cloned()).map(|(key, value)| (key.into(), value));
    Environments::fixed(Environment::from_vars(vars.chain(own)))
}

impl Fake {
    /// One script per start of the program.
    pub fn new(scripts: impl FnOnce(&Path) -> Vec<Value>) -> Self {
        let folder = testkit::folder().unwrap();
        for (index, script) in scripts(folder.path()).iter().enumerate() {
            let path = folder.path().join(format!("{}.json", index + 1));
            std::fs::write(path, script.to_string()).unwrap();
        }
        let target = folder.path().join(format!("agy{}", std::env::consts::EXE_SUFFIX));
        testkit::put_program(env!("CARGO_BIN_EXE_fake-agy"), target).unwrap();
        let life = Life::new();
        let own = [("PATH", folder.path().into()), ("FAKE_SCRIPT", folder.path().into())];
        let agy = Antigravity::new(environment(folder.path(), &own), &life);
        Self { folder, life, agy }
    }
    pub fn path(&self) -> &Path {
        self.folder.path()
    }
    /// What the program received, arguments first.
    pub fn received(&self, run: usize) -> Vec<Value> {
        let log = std::fs::read_to_string(self.path().join(format!("{run}.log")));
        log.unwrap_or_default().lines().map(|line| serde_json::from_str(line).unwrap()).collect()
    }
    pub fn requests(&self, run: usize, method: &str) -> Vec<Value> {
        let mut all = self.received(run);
        all.retain(|message| message["method"] == method);
        all
    }
    pub async fn open(&self, launch: Launch) -> (Arc<dyn Conversation>, Recorder) {
        let (events, recorder) = Recorder::new();
        (self.agy.start(launch, events).await.unwrap(), recorder)
    }
}

pub fn launch(cwd: &Path) -> Launch {
    Launch {
        session: base::SessionId::new(1).unwrap(),
        cwd: cwd.to_owned(),
        saved: None,
        selection: Selection::default(),
        permission_mode: None,
        plan: false,
        mcp: None,
        instructions: None,
        extra_dirs: vec![],
    }
}
pub fn prompt(id: &str, text: &str) -> Prompt {
    Prompt { id: id.into(), text: text.into(), images: vec![] }
}
pub fn log(home: &Path, id: &str) -> PathBuf {
    let brain = home.join(".gemini/antigravity-cli/brain");
    brain.join(id).join(".system_generated/logs/transcript_full.jsonl")
}

// Scripts.

pub fn options(mode: &str) -> Value {
    let list = |values: &[&str]| -> Value {
        values.iter().map(|value| json!({ "value": value, "name": value.to_uppercase() })).collect()
    };
    let option = |id: &str, current: &str, values: &[&str]| {
        json!({ "id": id, "category": id, "type": "select", "currentValue": current,
                "options": list(values) })
    };
    json!([
        option("model", "neon", &["neon", "flash"]),
        option("thought_level", "high", &["low", "high"]),
        option("mode", mode, &["default", "accept-edits", "plan"]),
    ])
}
pub fn result(value: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": "$id", "result": value })
}
pub fn fault(code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": "$id", "error": { "code": code, "message": message } })
}
pub fn opened() -> Value {
    let variants = ["neon-high", "neon-low", "flash-low", "flash-high"];
    let variants: Vec<_> = variants.iter().map(|id| json!({ "modelId": id })).collect();
    json!({ "sessionId": ID, "configOptions": options("default"),
            "models": { "availableModels": variants } })
}
pub fn reply(method: &str, answers: Vec<Value>) -> Value {
    json!({ "when": { "method": method }, "send": answers })
}
pub fn script(steps: Vec<Value>) -> Value {
    script_with(vec![], steps)
}
/// `replies` come before the usual ones.
pub fn script_with(mut replies: Vec<Value>, steps: Vec<Value>) -> Value {
    let hello = json!({ "protocolVersion": 1, "agentInfo": { "version": "1.6.4" } });
    replies.extend([
        reply("initialize", vec![result(hello)]),
        reply("session/new", vec![result(opened())]),
        reply("session/resume", vec![result(opened())]),
        reply("session/close", vec![result(json!({}))]),
    ]);
    json!({ "replies": replies, "steps": steps })
}
pub fn wait(message: Value) -> Value {
    json!({ "wait": message })
}
pub fn prompted() -> Value {
    wait(json!({ "method": "session/prompt" }))
}
pub fn send(message: Value) -> Value {
    json!({ "send": message })
}
pub fn update(update: Value) -> Value {
    let params = json!({ "sessionId": ID, "update": update });
    send(json!({ "jsonrpc": "2.0", "method": "session/update", "params": params }))
}
pub fn chunk(step: u64, text: &str) -> Value {
    update(json!({ "sessionUpdate": "agent_message_chunk", "messageId": format!("step-{step}"),
                   "content": { "type": "text", "text": text } }))
}
pub fn end(reason: &str) -> Value {
    send(result(json!({ "stopReason": reason, "usage": { "totalTokens": 5 } })))
}
pub fn logged(home: &Path, line: Value) -> Value {
    json!({ "append": { "to": log(home, ID), "line": line } })
}

// The log's lines.

pub fn user(index: u64, text: &str) -> Value {
    let content = format!("<USER_REQUEST>\n{text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nx");
    step(index, "USER_EXPLICIT", "USER_INPUT", json!({ "content": content }))
}
pub fn planner(index: u64, more: Value) -> Value {
    step(index, "MODEL", "PLANNER_RESPONSE", more)
}
pub fn tool(index: u64, more: Value) -> Value {
    step(index, "MODEL", "GENERIC", more)
}
pub fn system(index: u64, sender: &str, content: &str) -> Value {
    let content = format!(
        "Not sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=1 sender={sender} \
         priority=HIGH content={content}\n</SYSTEM_MESSAGE>"
    );
    step(index, "SYSTEM", "SYSTEM_MESSAGE", json!({ "content": content }))
}
pub fn step(index: u64, source: &str, kind: &str, more: Value) -> Value {
    let mut step = json!({ "step_index": index, "source": source, "type": kind, "status": "DONE",
                           "created_at": "2026-12-27T08:05:33Z" });
    for (key, value) in more.as_object().unwrap() {
        step[key] = value.clone();
    }
    step
}

// What came out.

pub fn ended(event: &Event) -> bool {
    matches!(event, Event::TurnEnded { .. })
}
pub fn started(event: &Event) -> bool {
    matches!(event, Event::TurnStarted { .. })
}
pub fn bound(events: &[Event], cwd: &Path) -> Saved {
    let bound = events.iter().find_map(|event| match event {
        Event::Bound { native_id, state } => Some((native_id.clone(), state.clone())),
        _ => None,
    });
    let (native_id, state) = bound.unwrap();
    Saved { native_id, state, cwd: cwd.to_owned() }
}
/// What a client holds after applying the events.
pub fn held(events: &[Event]) -> Vec<Item> {
    use harness::Body;
    let mut order: Vec<Arc<str>> = Vec::new();
    let mut items: BTreeMap<Arc<str>, Item> = BTreeMap::new();
    for event in events {
        match event {
            Event::Item(item) => {
                if !items.contains_key(&item.id) {
                    order.push(item.id.clone());
                }
                items.insert(item.id.clone(), item.as_ref().clone());
            }
            Event::Append { id, text } => match &mut items.get_mut(id).unwrap().body {
                Body::Assistant { text: held, .. } | Body::Thinking { text: held } => {
                    held.push_str(text);
                }
                other => panic!("appended to {other:?}"),
            },
            Event::Remove { id } => {
                items.remove(id);
                order.retain(|held| held != id);
            }
            _ => {}
        }
    }
    order.iter().map(|id| items.remove(id).unwrap()).collect()
}
