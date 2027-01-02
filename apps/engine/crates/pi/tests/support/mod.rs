//! A scripted `pi` on the PATH.
#![allow(dead_code)]

pub mod model;

use base::Life;
use harness::{
    Conversation, Event, Events, Harness, Launch, Mcp, Prompt, Selection, testing::Recorder,
};
use proc::{Environment, Environments};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

pub const SOON: Duration = Duration::from_secs(20);

pub struct Fake {
    pub folder: tempfile::TempDir,
    pub life: Life,
}

impl Fake {
    /// One script per start of the program.
    pub fn new(scripts: &[Value]) -> Self {
        let folder = testkit::folder().unwrap();
        for (index, script) in scripts.iter().enumerate() {
            let path = folder.path().join(format!("{}.json", index + 1));
            std::fs::write(path, script.to_string()).unwrap();
        }
        let target = folder.path().join(format!("pi{}", std::env::consts::EXE_SUFFIX));
        testkit::put_program(env!("CARGO_BIN_EXE_fake-pi"), target).unwrap();
        Self { folder, life: Life::new() }
    }
    pub fn path(&self) -> &Path {
        self.folder.path()
    }
    pub fn pi(&self) -> pi::Pi {
        let vars = std::env::vars_os().filter(|(key, _)| !key.eq_ignore_ascii_case("PATH"));
        let own = [
            ("PATH".into(), self.path().into()),
            ("FAKE_SCRIPT".into(), self.path().into()),
            ("HOME".into(), self.path().into()),
            ("USERPROFILE".into(), self.path().into()),
        ];
        let keep =
            |key: &std::ffi::OsString| key != "HOME" && !key.eq_ignore_ascii_case("USERPROFILE");
        let vars = vars.filter(|(key, _)| keep(key)).chain(own);
        pi::Pi::new(Environments::fixed(Environment::from_vars(vars)), &self.life)
    }
    /// Whether the process of this start has ended, or does within `limit`.
    pub async fn ended(&self, run: usize, limit: Duration) -> bool {
        let alive = std::fs::File::open(self.path().join(format!("{run}.alive"))).unwrap();
        let gone = async {
            while alive.try_lock_shared().is_err() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(limit, gone).await.is_ok()
    }
    /// What the program received, arguments first.
    pub fn received(&self, run: usize) -> Vec<Value> {
        let log = std::fs::read_to_string(self.path().join(format!("{run}.log"))).unwrap();
        log.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
    }
    /// The arguments of one start, as one string.
    pub fn args(&self, run: usize) -> String {
        self.received(run)[0]["args"].to_string()
    }
    pub async fn open(&self, launch: Launch) -> (Arc<dyn Conversation>, Recorder) {
        let (events, recorder) = Recorder::new();
        let conversation = self.pi().start(launch, events).await.unwrap();
        (conversation, recorder)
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
pub fn mcp(url: String) -> Mcp {
    Mcp { url, token: "very-secret".into() }
}
pub fn prompt(id: &str, text: &str) -> Prompt {
    Prompt { id: id.into(), text: text.into(), images: vec![] }
}
pub fn selection(model: &str, effort: Option<&str>) -> Selection {
    Selection { model: Some(model.into()), effort: effort.map(Into::into), fast: false }
}

/// Answers what every start asks, then follows the steps.
pub fn script(steps: Value) -> Value {
    script_using("fake/small", steps)
}
pub fn script_using(model: &str, steps: Value) -> Value {
    let (provider, id) = model.split_once('/').unwrap();
    let state = json!({
        "model": { "provider": provider, "id": id }, "thinkingLevel": "off",
        "isStreaming": true, "sessionFile": state_file(),
    });
    let stats = json!({ "contextUsage": { "tokens": 1200, "contextWindow": 100_000 } });
    let mut all =
        vec![json!({ "send": { "type": "extension_ui_request", "id": "s", "method": "setStatus",
                          "statusKey": "elevenex", "statusText": "ready" } })];
    all.extend(steps.as_array().unwrap().iter().cloned());
    json!({
        "replies": [
            { "when": { "type": "get_state" }, "send": [ok(state)] },
            { "when": { "type": "get_session_stats" }, "send": [ok(stats)] },
        ],
        "steps": all,
    })
}
pub fn state_file() -> PathBuf {
    std::env::temp_dir().join("no-such-folder").join("fake.jsonl")
}
pub fn ok(data: Value) -> Value {
    json!({ "type": "response", "id": "$id", "success": true, "data": data })
}
pub fn no(error: &str) -> Value {
    json!({ "type": "response", "id": "$id", "success": false, "error": error })
}
pub fn send(message: Value) -> Value {
    json!({ "send": message })
}
pub fn wait(message: Value) -> Value {
    json!({ "wait": message })
}

pub fn names(events: &[Event]) -> Vec<String> {
    let name = |event: &Event| {
        let text = format!("{event:?}");
        text.split([' ', '(', '{']).next().unwrap_or_default().to_owned()
    };
    events.iter().map(name).collect()
}
pub fn unused() -> Events {
    Events::channel().0
}
