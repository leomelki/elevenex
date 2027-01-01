//! The installed agents use the tools through their own MCP clients, started
//! as the engine starts them. Models are local stand-ins and each agent has a
//! configuration of its own, so nothing is paid for and nothing of the
//! person's is touched. They have to be installed, so none of this is part of
//! the normal run:
//!
//! `cargo test -p mcp --test installed -- --ignored --nocapture`

// A test that cannot go on should stop there.
#![allow(clippy::unwrap_used, clippy::expect_used)]

#[path = "../../../antigravity/tests/support/model.rs"]
#[allow(dead_code)]
mod agy_model;
#[path = "../../../claude/tests/common/api.rs"]
#[allow(dead_code)]
mod claude_api;
mod codex_model;
#[path = "../tools/fake.rs"]
mod fake;
mod listener;
#[path = "../../../opencode/tests/support/mod.rs"]
mod opencode_model;
#[path = "../../../pi/tests/support/model.rs"]
#[allow(dead_code)]
mod pi_model;
#[path = "../tools/world.rs"]
#[allow(dead_code)]
mod world;

use base::{Life, SessionId};
use harness::{
    Body, Event, Harness, Launch, Mcp, Outcome, Prompt, Selection, ToolResult, testing::Recorder,
};
use listener::Listener;
use proc::{Environment, Environments};
use serde_json::{Value, json};
use std::{ffi::OsString, path::Path, sync::Arc, time::Duration};
use world::World;

const LIMIT: Duration = Duration::from_secs(200);
/// Longer than the minute after which several clients give up on silence.
const WAIT: u64 = 70;

/// What the model is made to call, by the name of a tool.
fn calls(child: SessionId) -> [(&'static str, Value); 3] {
    [
        ("get_current_session", json!({})),
        // A missing task gives a real server refusal. Some clients reject
        // unknown fields locally and others remove them before dispatch.
        ("get_task", json!({ "taskId": 99 })),
        ("await_session_event", json!({ "sessionIds": [child], "waitSeconds": WAIT })),
    ]
}

struct Desk {
    world: World,
    listener: Listener,
    folder: tempfile::TempDir,
    child: SessionId,
}

impl Desk {
    async fn new() -> Self {
        let world = World::new().await;
        let work = json!({ "requestId": "1", "prompt": "hold" });
        let child = world::session(&world.call("create_session", work).await["sessionId"]);
        let listener = Listener::start(world.tools.clone(), world.me).await;
        Self { world, listener, folder: testkit::folder().unwrap(), child }
    }

    fn environment(&self, own: Vec<(&str, OsString)>) -> Environments {
        let theirs = std::env::vars_os()
            .filter(|(key, _)| !own.iter().any(|(name, _)| key.eq_ignore_ascii_case(name)));
        let vars: Vec<_> =
            theirs.chain(own.iter().map(|(key, value)| (key.into(), value.clone()))).collect();
        Environments::fixed(Environment::from_vars(vars))
    }

    fn launch(&self, mode: Option<&str>) -> Launch {
        let cwd = self.folder.path().join("work");
        std::fs::create_dir_all(&cwd).unwrap();
        Launch {
            session: self.world.me,
            cwd,
            saved: None,
            selection: Selection::default(),
            permission_mode: mode.map(Into::into),
            plan: false,
            mcp: Some(Mcp { url: self.listener.url.clone(), token: listener::TOKEN.into() }),
            instructions: None,
            extra_dirs: vec![],
        }
    }

    /// Let the agent run its calls, and check what came back to it.
    async fn play(&self, name: &str, harness: &dyn Harness, launch: Launch, text: String) {
        let (events, mut recorder) = Recorder::new();
        let agent = harness.start(launch, events).await.unwrap();
        let prompt = Prompt { id: base::uuid().into(), text, images: vec![] };
        agent.send(prompt).await.unwrap();
        let ended = |event: &Event| matches!(event, Event::TurnEnded { .. });
        let end = format!("{:?}", recorder.until(LIMIT, ended).await);
        // A result can be reported again with more in it.
        let mut results: Vec<ToolResult> = vec![];
        for event in &recorder.seen {
            if let Event::Item(item) = event
                && let Body::Result(result) = &item.body
            {
                results.retain(|known| known.call_id != result.call_id);
                results.push(result.clone());
            }
        }
        println!("{name}: {}", self.listener.hello());
        for result in &results {
            println!("{name}: failed={} {:.300}", result.failed, result.text);
        }
        agent.close().await;
        assert_eq!(end, format!("{:?}", Event::TurnEnded { outcome: Outcome::Done }));
        let last = &results[results.len() - 3..];
        let me = format!("\"sessionId\":{}", self.world.me);
        assert!(!last[0].failed && last[0].text.contains(&me));
        assert!(last[1].failed && last[1].text.contains("missing-task"), "{}", last[1].text);
        assert!(!last[2].failed && last[2].text.contains("timeout"), "{}", last[2].text);
    }
}

fn folder(root: &Path, name: &str) -> OsString {
    let path = root.join(name);
    std::fs::create_dir_all(&path).unwrap();
    path.into()
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Claude Code"]
async fn claude_code() {
    let desk = Desk::new().await;
    let api = claude_api::Api::start().await;
    let environments = desk.environment(vec![
        ("ANTHROPIC_BASE_URL", api.url.clone().into()),
        ("ANTHROPIC_API_KEY", "sk-ant-made-up".into()),
        ("CLAUDE_CONFIG_DIR", folder(desk.folder.path(), "config")),
    ]);
    let life = Life::new();
    let claude = claude::Claude::new(&life, environments, None);
    let calls = calls(desk.child);
    let name = |tool: &str| format!("mcp__elevenex__{tool}");
    api.answer(calls.map(|(tool, input)| claude_api::call(&name(tool), input)));
    api.answer([claude_api::text("OK")]);
    let mut launch = desk.launch(Some("bypassPermissions"));
    launch.selection.model = Some("haiku".into());
    desk.play("claude", &claude, launch, "go".into()).await;
    // What the model was offered.
    let request = api.requests.lock()[0].clone();
    let offered = request["tools"].as_array().unwrap();
    let ours = offered.iter().filter(|tool| tool["name"].to_string().contains("elevenex"));
    let names: Vec<_> = ours.map(|tool| tool["name"].clone()).collect();
    println!("claude: {} of our tools offered, {} in all", names.len(), offered.len());
    let everything = request.to_string();
    println!("claude: mentions create_session: {}", everything.contains("create_session"));
    println!("claude: instructions: {}", everything.contains("runs coding agents side by side"));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Pi"]
async fn pi() {
    let desk = Desk::new().await;
    let home = folder(desk.folder.path(), "home");
    pi_model::serve(Path::new(&home)).await;
    let environments = desk.environment(vec![("PI_CODING_AGENT_DIR", home)]);
    let pi = pi::Pi::new(environments, &Life::new());
    let calls = calls(desk.child)
        .map(|(tool, input)| json!([{ "call": [format!("mcp__elevenex__{tool}"), input] }]));
    let mut replies = calls.to_vec();
    replies.push(json!([{ "text": "OK" }]));
    let text = format!("SAY:{}:END", Value::from(replies));
    desk.play("pi", &pi, desk.launch(None), text).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Antigravity"]
async fn antigravity() {
    let desk = Desk::new().await;
    let home = folder(desk.folder.path(), "home");
    let (own, _) = agy_model::serve(Path::new(&home)).await;
    let mut vars = vec![("HOME", home.clone()), ("USERPROFILE", home)];
    vars.extend(own);
    let agy = antigravity::Antigravity::new(desk.environment(vars), &Life::new());
    let calls = calls(desk.child).map(|(tool, input)| {
        let call = json!({ "ServerName": "elevenex", "ToolName": tool, "Arguments": input });
        json!([{ "call": ["call_mcp_tool", call] }])
    });
    let mut replies = calls.to_vec();
    replies.push(json!([{ "text": "OK" }]));
    let text = format!("SAY:{}:END", Value::from(replies));
    desk.play("agy", &agy, desk.launch(Some("bypassPermissions")), text).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs OpenCode"]
async fn opencode() {
    use opencode_model::Say;
    let desk = Desk::new().await;
    let root = desk.folder.path();
    let (child, me) = (desk.child, desk.world.me);
    let url = opencode_model::model(move |request| {
        let messages = request["messages"].as_array().cloned().unwrap_or_default();
        let done = messages.iter().filter(|message| message["role"] == "tool").count();
        // Titles are made without tools.
        let has_tools = request["tools"].as_array().is_some_and(|tools| !tools.is_empty());
        match calls(child).into_iter().nth(done).filter(|_| has_tools) {
            Some((tool, input)) => {
                let name: &'static str = Box::leak(format!("elevenex-{me}_{tool}").into());
                vec![Say::Tool(name, input)]
            }
            None => vec![Say::Text("OK".into())],
        }
    })
    .await;
    let config = json!({ "model": "test/fake", "provider": { "test": {
        "name": "Test",
        "npm": "@ai-sdk/openai-compatible",
        "options": { "baseURL": url, "apiKey": "x" },
        "models": { "fake": { "id": "fake", "name": "Fake", "tool_call": true,
                              "limit": { "context": 100_000, "output": 10_000 } } },
    } } });
    let settings = folder(root, "config/opencode");
    std::fs::write(Path::new(&settings).join("opencode.json"), config.to_string()).unwrap();
    let environments = desk.environment(vec![
        ("XDG_DATA_HOME", folder(root, "data")),
        ("XDG_STATE_HOME", folder(root, "state")),
        ("XDG_CACHE_HOME", folder(root, "cache")),
        ("XDG_CONFIG_HOME", folder(root, "config")),
    ]);
    let life = Life::new();
    let opencode = opencode::OpenCode::lingering(environments, &life, Duration::from_millis(500));
    desk.play("opencode", &opencode, desk.launch(Some("bypassPermissions")), "go".into()).await;
    opencode.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Codex"]
async fn codex() {
    let desk = Desk::new().await;
    let home = folder(desk.folder.path(), "home");
    let url = codex_model::serve(calls(desk.child).to_vec()).await;
    let config = format!(
        "model = \"fake\"\nmodel_provider = \"fake\"\n\n[model_providers.fake]\n\
         name = \"Fake\"\nbase_url = \"{url}\"\nwire_api = \"responses\"\n"
    );
    std::fs::write(Path::new(&home).join("config.toml"), config).unwrap();
    let environments = desk.environment(vec![("CODEX_HOME", home)]);
    let life = Life::new();
    let codex: Arc<dyn Harness> = Arc::new(codex::Codex::new(&life, environments));
    desk.play("codex", &*codex, desk.launch(None), "go".into()).await;
    codex.shutdown().await;
}
