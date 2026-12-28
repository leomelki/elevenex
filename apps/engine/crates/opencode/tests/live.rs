//! Against the installed OpenCode, with a model that runs in the test. No
//! account is used and no prompt leaves the machine, except in the one test
//! that says so. OpenCode's own data is redirected to a temporary directory.
//!
//! `cargo test -p opencode --test live -- --ignored --test-threads=1`
//!
//! Set `OPENCODE_TEST_DIR` to a directory with another `opencode` to test that.
#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "a failed interaction must fail the test"
)]

mod support;

use base::{Life, SessionId};
use harness::{
    Answer, AskKind, Body, Conversation, Cut, Decision, Event, Fork, Harness, Item, Launch, Mcp,
    NoticeKind, OneShot, Outcome, Phase, Prompt, PromptImage, Saved, Selection, SendError,
    ToolKind, testing::Recorder,
};
use opencode::OpenCode;
use proc::{Environment, Environments};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::Duration,
};
use support::Say;
use tokio::sync::mpsc;

const LIMIT: Duration = Duration::from_secs(40);
const PIXEL: &str = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAIklEQVR4nGOUS1nFQApgIkk1w6gG4gATkergYFQDMYBkDQDIGQFMxbWePwAAAABJRU5ErkJggg==";

struct World {
    harness: OpenCode,
    life: Life,
    v2: bool,
    task: PathBuf,
    folder: tempfile::TempDir,
}

fn git(directory: &Path) {
    std::fs::create_dir_all(directory).unwrap();
    std::fs::write(directory.join("note.txt"), "the secret word is plum").unwrap();
    for arguments in [
        &["init", "-q"][..],
        &["add", "."],
        &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "start"],
    ] {
        assert!(
            Command::new("git").args(arguments).current_dir(directory).status().unwrap().success()
        );
    }
}

impl World {
    /// `script` decides what the model answers to a request.
    async fn new(script: impl Fn(&Value) -> Vec<Say> + Send + Sync + 'static) -> Self {
        let folder = testkit::folder().unwrap();
        let root = folder.path().to_owned();
        let task = root.join("task");
        git(&task);
        let mut vars: Vec<_> = std::env::vars_os()
            .filter(|(key, _)| !key.to_string_lossy().starts_with("OPENCODE"))
            .collect();
        for (key, name) in [
            ("XDG_DATA_HOME", "data"),
            ("XDG_STATE_HOME", "state"),
            ("XDG_CACHE_HOME", "cache"),
            ("XDG_CONFIG_HOME", "config"),
        ] {
            let directory = root.join(name);
            std::fs::create_dir_all(&directory).unwrap();
            vars.retain(|(known, _)| !known.eq_ignore_ascii_case(key));
            vars.push((key.into(), directory.into()));
        }
        if let Some(other) = std::env::var_os("OPENCODE_TEST_DIR") {
            vars.retain(|(known, _)| !known.eq_ignore_ascii_case("PATH"));
            let path = std::env::var_os("PATH").unwrap_or_default();
            let folders = std::iter::once(other.into()).chain(std::env::split_paths(&path));
            vars.push(("PATH".into(), std::env::join_paths(folders).unwrap()));
        }
        let environment = Environment::from_vars(vars);
        let program = environment.find("opencode").await.expect("OpenCode is not installed");
        let version = Command::new(program).arg("--version").output().unwrap().stdout;
        let v2 = String::from_utf8_lossy(&version).trim().trim_start_matches('v').starts_with('2');

        let url = support::model(script).await;
        let limit = json!({ "context": 100_000, "output": 10_000 });
        let config = if v2 {
            let model = |name: &str| {
                json!({
                    "name": name, "limit": limit, "modelID": "fake",
                    "capabilities": { "tools": true, "input": ["text", "image"], "output": ["text"] },
                    "variants": [{ "id": "high", "settings": {} }, { "id": "low", "settings": {} }],
                })
            };
            json!({ "model": "test/fake", "providers": { "test": {
                "name": "Test",
                "package": "@opencode/ai/providers/openai-compatible",
                "settings": { "baseURL": url, "apiKey": "x" },
                "models": { "fake": model("Fake"), "other": model("Other") },
            } } })
        } else {
            let model = |name: &str| {
                json!({
                    "id": "fake", "name": name, "limit": limit, "tool_call": true,
                    "attachment": true, "reasoning": true,
                    "modalities": { "input": ["text", "image"], "output": ["text"] },
                    "variants": { "high": {}, "low": {} },
                })
            };
            json!({ "model": "test/fake", "provider": { "test": {
                "name": "Test",
                "npm": "@ai-sdk/openai-compatible",
                "options": { "baseURL": url, "apiKey": "x" },
                "models": { "fake": model("Fake"), "other": model("Other") },
            } } })
        };
        let folder_of_config = root.join("config").join("opencode");
        std::fs::create_dir_all(&folder_of_config).unwrap();
        std::fs::write(folder_of_config.join("opencode.json"), config.to_string()).unwrap();
        let life = Life::new();
        let harness = OpenCode::lingering(
            Environments::fixed(environment),
            &life,
            Duration::from_millis(500),
        );
        Self { harness, life, v2, task, folder }
    }

    fn launch(&self, session: i64) -> Launch {
        Launch {
            session: SessionId::new(session).unwrap(),
            cwd: self.task.clone(),
            saved: None,
            selection: Selection::default(),
            permission_mode: None,
            plan: false,
            mcp: None,
            instructions: None,
            extra_dirs: vec![],
        }
    }

    async fn start(&self, launch: Launch) -> Talk {
        let (events, recorder) = Recorder::new();
        let conversation = self.harness.start(launch, events).await.unwrap();
        let mut talk =
            Talk { conversation, recorder, native: String::new(), cwd: self.task.clone() };
        if let Event::Bound { native_id, .. } =
            talk.recorder.until(LIMIT, |event| matches!(event, Event::Bound { .. })).await
        {
            talk.native = native_id.clone();
        }
        talk
    }

    async fn end(self) {
        self.harness.shutdown().await;
        assert!(self.life.close(LIMIT).await, "nothing is left running");
    }

    async fn history(&self, saved: &Saved) -> Vec<Arc<Item>> {
        self.harness.history(saved.clone(), None).await.unwrap().items.clone()
    }
}

struct Talk {
    conversation: Arc<dyn Conversation>,
    recorder: Recorder,
    native: String,
    cwd: PathBuf,
}

fn prompt(text: &str) -> Prompt {
    Prompt { id: base::uuid().into(), text: text.into(), images: vec![] }
}

impl Talk {
    fn saved(&self) -> Saved {
        Saved { native_id: self.native.clone(), state: None, cwd: self.cwd.clone() }
    }
    async fn until(&mut self, wanted: impl Fn(&Event) -> bool) -> &Event {
        self.recorder.until(LIMIT, wanted).await
    }
    async fn ended(&mut self) -> Outcome {
        match self.until(|event| matches!(event, Event::TurnEnded { .. })).await {
            Event::TurnEnded { outcome } => outcome.clone(),
            _ => unreachable!(),
        }
    }
    /// Run a turn to its end and return what was reported for it.
    async fn turn(&mut self, text: &str) -> (Outcome, usize) {
        let from = self.recorder.seen.len();
        self.conversation.send(prompt(text)).await.unwrap();
        (self.ended().await, from)
    }
    /// The items as a reader would have them after all events since `from`.
    fn shown(&self, from: usize) -> Vec<Item> {
        let mut items: Vec<Item> = Vec::new();
        for event in &self.recorder.seen[from..] {
            match event {
                Event::Item(item) => match items.iter_mut().find(|known| known.id == item.id) {
                    Some(known) => *known = (**item).clone(),
                    None => items.push((**item).clone()),
                },
                Event::Append { id, text } => {
                    let known =
                        items.iter_mut().find(|item| item.id == *id).expect("an item to append to");
                    match &mut known.body {
                        Body::Assistant { text: known, .. } | Body::Thinking { text: known } => {
                            known.push_str(text);
                        }
                        other => panic!("cannot append to {other:?}"),
                    }
                }
                Event::Remove { id } => items.retain(|item| item.id != *id),
                _ => {}
            }
        }
        items
    }
    fn turns(&self) -> usize {
        self.recorder.seen.iter().filter(|event| matches!(event, Event::TurnStarted { .. })).count()
    }
}

/// Saved pictures are fetched on demand, live ones come along.
fn without_pictures(items: Vec<Item>) -> Vec<Item> {
    let mut items = items;
    for item in &mut items {
        match &mut item.body {
            Body::User(message) => message.images.clear(),
            Body::Result(result) => result.images.clear(),
            _ => {}
        }
    }
    items
}
fn same(shown: Vec<Item>, saved: &[Arc<Item>]) {
    let saved = saved.iter().map(|item| (**item).clone()).collect();
    assert_eq!(without_pictures(shown), without_pictures(saved), "live and saved differ");
}

fn last_prompt(body: &Value) -> String {
    let messages = body["messages"].as_array().unwrap();
    let user = messages.iter().rfind(|message| message["role"] == "user");
    user.map(|message| message["content"].to_string()).unwrap_or_default()
}
fn is_answered(body: &Value) -> bool {
    body["messages"].as_array().and_then(|all| all.last()).is_some_and(|m| m["role"] == "tool")
}
fn has_tool(body: &Value, name: &str) -> bool {
    let tools = body["tools"].as_array().map(Vec::as_slice).unwrap_or_default();
    tools.iter().any(|tool| tool["function"]["name"] == name)
}
fn text(text: &str) -> Vec<Say> {
    vec![Say::Text(text.into())]
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs OpenCode"]
async fn a_turn_streams_and_is_saved_the_same() {
    let world = World::new(|body| {
        let read = has_tool(body, "read") && !is_answered(body);
        if last_prompt(body).contains("word") && read {
            let arguments = json!({ "path": "note.txt", "filePath": "note.txt" });
            return vec![
                Say::Think("Let me "),
                Say::Think("look."),
                Say::Text("I will read it.".into()),
                Say::Tool("read", arguments),
            ];
        }
        vec![Say::Text("It is ".into()), Say::Pause(100), Say::Text("plum.".into())]
    })
    .await;

    let catalog = world.harness.catalog(false).await.unwrap();
    let ids: Vec<_> = catalog.models.iter().map(|model| model.id.as_str()).collect();
    assert!(ids.contains(&"test/fake"), "{ids:?}");
    assert_eq!(catalog.default_model.as_deref(), Some("test/fake"));
    let model = catalog.models.iter().find(|model| model.id == "test/fake").unwrap();
    assert_eq!(model.label, "Test · Fake");
    assert!(model.efforts.as_ref().unwrap().starts_with(&["low".into()]), "{model:?}");

    let mut talk = world.start(world.launch(1)).await;
    let from = talk.recorder.seen.len();
    let question = prompt("What is the word?");
    talk.conversation.send(question.clone()).await.unwrap();
    assert_eq!(talk.ended().await, Outcome::Done);
    let events = &talk.recorder.seen[from..];
    assert!(
        events.iter().any(|event| matches!(event, Event::Append { text, .. } if text == "plum."))
    );
    assert!(events.iter().any(
        |event| matches!(event, Event::TurnStarted { prompt: Some(id) } if *id == question.id)
    ));
    assert!(
        events.iter().any(
            |event| matches!(event, Event::PromptSeen { prompt, .. } if *prompt == question.id)
        )
    );
    let context = events.iter().rev().find_map(|event| match event {
        Event::Context(usage) => Some(*usage),
        _ => None,
    });
    assert_eq!(context.map(|usage| (usage.tokens, usage.limit)), Some((1030, 100_000)));

    let shown = talk.shown(from);
    let bodies: Vec<&Body> = shown.iter().map(|item| &item.body).collect();
    let [
        Body::User(asked),
        Body::Thinking { text: thought },
        Body::Assistant { text: said, phase: Some(Phase::Commentary), .. },
        Body::Call(call),
        Body::Result(result),
        Body::Assistant { text: answer, phase: Some(Phase::Final), plan: false },
    ] = bodies[..]
    else {
        panic!("unexpected items {bodies:#?}")
    };
    assert_eq!((asked.text.as_str(), asked.editable), ("What is the word?", true));
    assert_eq!((thought.as_str(), said.as_str()), ("Let me look.", "I will read it."));
    assert_eq!(call.kind, ToolKind::Read);
    assert_eq!(call.input.value()["file_path"], "note.txt");
    assert!(!result.failed && result.text.contains("plum") && result.call_id == call.call_id);
    assert_eq!(answer, "It is plum.");
    same(shown, &world.history(&talk.saved()).await);

    talk.conversation.close().await;
    assert!(matches!(
        talk.until(|event| matches!(event, Event::Closed(_))).await,
        Event::Closed(Ok(()))
    ));
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs OpenCode"]
async fn steering_stopping_and_failing() {
    let world = World::new(|body| {
        let asked = last_prompt(body);
        if asked.contains("slow") {
            let mut say = vec![Say::Text("One".into())];
            say.extend((0..12).flat_map(|_| [Say::Pause(150), Say::Text(".".into())]));
            return say;
        }
        if asked.contains("break") {
            return vec![Say::Break];
        }
        text("Two")
    })
    .await;
    let mut talk = world.start(world.launch(1)).await;

    let (first, second) = (prompt("slow"), prompt("and now?"));
    let steer = talk.conversation.steer(second.clone()).await;
    assert!(matches!(steer, Err(SendError::Refused(error)) if error.has_code("no-turn")));
    talk.conversation.send(first.clone()).await.unwrap();
    talk.until(|event| matches!(event, Event::Append { .. })).await;
    talk.conversation.steer(second.clone()).await.unwrap();
    assert_eq!(talk.ended().await, Outcome::Done);
    assert_eq!(talk.turns(), 1, "it joined the turn");
    let shown = talk.shown(0);
    let said: Vec<String> = shown
        .iter()
        .map(|item| match &item.body {
            Body::User(message) => {
                format!("{}{}", message.text, if message.steered { "+" } else { "" })
            }
            Body::Assistant { text, .. } => text.clone(),
            other => panic!("{other:?}"),
        })
        .collect();
    assert_eq!(said, ["slow", "One............", "and now?+", "Two"]);
    same(shown, &world.history(&talk.saved()).await);

    // Stopping keeps what was said and reports it before the turn ends.
    let from = talk.recorder.seen.len();
    talk.conversation.send(prompt("slow again")).await.unwrap();
    talk.until(|event| matches!(event, Event::Append { .. })).await;
    talk.conversation.interrupt().await.unwrap();
    assert_eq!(talk.ended().await, Outcome::Interrupted);
    let stopped = talk.shown(from);
    assert!(matches!(&stopped[1].body, Body::Assistant { text, .. } if text.starts_with("One")));
    let Body::Notice(notice) = &stopped.last().unwrap().body else { panic!("{stopped:#?}") };
    assert_eq!(notice.kind, NoticeKind::Interruption);
    same(talk.shown(0), &world.history(&talk.saved()).await);
    talk.conversation.interrupt().await.unwrap();

    // A provider that cannot be reached is tried again until we stop it.
    let from = talk.recorder.seen.len();
    talk.conversation.send(prompt("break")).await.unwrap();
    talk.until(|event| {
        matches!(event, Event::Item(item) if matches!(&item.body, Body::Notice(n) if n.kind == NoticeKind::Retry))
    })
    .await;
    talk.conversation.interrupt().await.unwrap();
    assert_eq!(talk.ended().await, Outcome::Interrupted);
    let left = talk.shown(from);
    let is_retry =
        |item: &Item| matches!(&item.body, Body::Notice(n) if n.kind == NoticeKind::Retry);
    assert!(!left.iter().any(is_retry), "a retry is gone when it is over");

    // A model that does not exist fails with a reason.
    let model = Some("test/missing".to_owned());
    talk.conversation.select(Selection { model, ..Selection::default() }).await.unwrap();
    let (outcome, _) = talk.turn("hello").await;
    assert!(
        matches!(&outcome, Outcome::Failed { message } if message.contains("missing")),
        "{outcome:?}"
    );
    talk.conversation.select(Selection::default()).await.unwrap();
    assert_eq!(talk.turn("hello").await.0, Outcome::Done);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs OpenCode"]
async fn asks_before_commands_and_passes_answers_on() {
    let world = World::new(|body| {
        let asked = last_prompt(body);
        if is_answered(body) || body["tools"].is_null() {
            return text("Done");
        }
        let shell = if has_tool(body, "shell") { "shell" } else { "bash" };
        if asked.contains("command") {
            let command = json!({ "command": "echo from-the-shell", "description": "Say it" });
            return vec![Say::Tool(shell, command)];
        }
        if asked.contains("color") {
            let option = |label: &str| json!({ "label": label, "description": "" });
            let options = [option("Red"), option("Blue")];
            let question =
                json!({ "question": "Which color?", "header": "Color", "options": options });
            return vec![Say::Tool("question", json!({ "questions": [question] }))];
        }
        text("Hm")
    })
    .await;
    let mode = Some("acceptEdits".to_owned());
    let mut talk = world.start(Launch { permission_mode: mode, ..world.launch(1) }).await;
    let ask = |event: &Event| matches!(event, Event::Asked(_));

    talk.conversation.send(prompt("run the command")).await.unwrap();
    let Event::Asked(asked) = talk.until(ask).await else { unreachable!() };
    let AskKind::Permission { title, description, can_always, .. } = &asked.kind else {
        panic!("{asked:?}")
    };
    assert_eq!(
        (title.as_str(), description.as_str(), *can_always),
        ("Bash", "echo from-the-shell", true)
    );
    let (id, call) = (asked.id.clone(), asked.call_id.clone());
    talk.conversation.decide(id.clone(), Decision::Approve { always: false }).await.unwrap();
    let again = talk.conversation.decide(id, Decision::Approve { always: false }).await;
    assert_eq!(again.unwrap_err().kind(), base::Kind::Conflict);
    assert_eq!(talk.ended().await, Outcome::Done);
    let shown = talk.shown(0);
    let result = shown.iter().find_map(|item| match &item.body {
        Body::Result(result) => Some(result),
        _ => None,
    });
    let result = result.unwrap();
    assert!(result.text.contains("from-the-shell"));
    assert_eq!(Some(&result.call_id), call.as_ref());
    assert_eq!(result.execution.as_ref().unwrap().exit_code, Some(0));

    // Stopping while it asks withdraws the question.
    talk.conversation.send(prompt("run the command")).await.unwrap();
    talk.until(ask).await;
    talk.conversation.interrupt().await.unwrap();
    assert_eq!(talk.ended().await, Outcome::Interrupted);
    assert!(matches!(talk.recorder.seen.iter().rev().nth(1), Some(Event::Withdrawn { .. })));

    // Refusing with a reason lets the agent go on with it.
    talk.conversation.send(prompt("run the command")).await.unwrap();
    let Event::Asked(asked) = talk.until(ask).await else { unreachable!() };
    let deny = Decision::Deny { reason: Some("Use the other one".into()) };
    let id = asked.id.clone();
    let from = talk.recorder.seen.len();
    talk.conversation.decide(id, deny).await.unwrap();
    assert_eq!(talk.ended().await, Outcome::Done);
    let refused = talk.shown(from).into_iter().find_map(|item| match item.body {
        Body::Result(result) => Some(result),
        _ => None,
    });
    let refused = refused.unwrap();
    assert!(refused.failed && refused.text.contains("Use the other one"), "{refused:?}");

    // The mode can change back to what the person configured in OpenCode.
    talk.conversation.set_permission_mode("default".into()).await.unwrap();
    assert_eq!(talk.turn("run the command").await.0, Outcome::Done);
    assert!(talk.conversation.set_permission_mode("yolo".into()).await.is_err());

    talk.conversation.send(prompt("which color")).await.unwrap();
    let Event::Asked(asked) = talk.until(ask).await else { unreachable!() };
    let AskKind::Questions { questions, .. } = &asked.kind else { panic!("{asked:?}") };
    assert_eq!(questions[0].text, "Which color?");
    assert_eq!(questions[0].choices[1].label, "Blue");
    let answer = Answer { question: questions[0].id.clone(), values: vec!["Blue".into()] };
    let id = asked.id.clone();
    let from = talk.recorder.seen.len();
    talk.conversation.decide(id, Decision::Answers(vec![answer])).await.unwrap();
    assert_eq!(talk.ended().await, Outcome::Done);
    let result = talk.shown(from).into_iter().find_map(|item| match item.body {
        Body::Result(result) => Some(result.text),
        _ => None,
    });
    assert!(result.unwrap().contains("Blue"));
    world.end().await;
}

/// The little of MCP that a client needs to list and call one tool.
async fn tool_server(calls: mpsc::UnboundedSender<String>) -> String {
    use tokio::io::AsyncWriteExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let calls = calls.clone();
            tokio::spawn(async move {
                let Some((line, body)) = support::request(&mut stream).await else { return };
                let message: Value = serde_json::from_slice(&body).unwrap_or_default();
                let result = match message["method"].as_str() {
                    Some("initialize") => json!({
                        "protocolVersion": message["params"]["protocolVersion"],
                        "capabilities": { "tools": {} },
                        "serverInfo": { "name": "elevenex", "version": "1" },
                    }),
                    Some("tools/list") => json!({ "tools": [{
                        "name": "list_tasks", "description": "List tasks",
                        "inputSchema": { "type": "object", "properties": {} },
                    }] }),
                    Some("tools/call") => {
                        let _ = calls.send(String::new());
                        json!({ "content": [{ "type": "text", "text": "no tasks" }] })
                    }
                    _ => json!({}),
                };
                let (status, body) = if !line.starts_with("POST") {
                    ("405 Method Not Allowed", String::new())
                } else if message["id"].is_null() {
                    ("202 Accepted", String::new())
                } else {
                    let reply = json!({ "jsonrpc": "2.0", "id": message["id"], "result": result });
                    ("200 OK", reply.to_string())
                };
                let reply = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(reply.as_bytes()).await;
            });
        }
    });
    url
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs OpenCode"]
async fn conversations_share_a_server_but_not_their_tools() {
    let (offered, mut tools) = mpsc::unbounded_channel();
    let world = World::new(move |body| {
        let names: Vec<String> = body["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|tool| tool["function"]["name"].as_str())
            .filter(|name| name.starts_with("elevenex"))
            .map(str::to_owned)
            .collect();
        let asked = last_prompt(body);
        if body["tools"].is_array() {
            offered.send((asked.clone(), names.clone())).unwrap();
        }
        if is_answered(body) {
            return text("Done");
        }
        if asked.contains("delegate") {
            let start = json!({
                "description": "Look around", "prompt": "child: use it",
                "subagent_type": "general", "agent": "general",
            });
            let tool = if has_tool(body, "task") { "task" } else { "subagent" };
            return vec![Say::Tool(tool, start)];
        }
        match names.first() {
            Some(name) if asked.contains("use it") => {
                vec![Say::Tool(name.clone().leak(), json!({}))]
            }
            _ => text("Done"),
        }
    })
    .await;
    let (calls, mut called) = mpsc::unbounded_channel();
    let url = tool_server(calls).await;
    let launch = |session| Launch {
        mcp: Some(Mcp { url: url.clone(), token: format!("token-{session}") }),
        permission_mode: Some("acceptEdits".into()),
        ..world.launch(session)
    };
    let mut seven = world.start(launch(7)).await;
    let mut other = world.start(launch(71)).await;
    for (talk, name) in
        [(&mut seven, "elevenex-7_list_tasks"), (&mut other, "elevenex-71_list_tasks")]
    {
        assert_eq!(talk.turn("use it").await.0, Outcome::Done, "own tools need no approval");
        while let Ok((_, names)) = tools.try_recv() {
            assert_eq!(names, [name]);
        }
        called.try_recv().expect("the tool was called");
        let shown = talk.shown(0);
        let call = shown.iter().find_map(|item| match &item.body {
            Body::Call(call) => Some(call),
            _ => None,
        });
        let call = call.unwrap();
        assert_eq!(call.kind, ToolKind::Mcp);
        let input = call.input.value();
        assert_eq!((&input["server"], &input["tool"]), (&json!("elevenex"), &json!("list_tasks")));
    }

    // A subagent works for its conversation, with that conversation's tools.
    seven.conversation.set_permission_mode("bypassPermissions".into()).await.unwrap();
    let from = seven.recorder.seen.len();
    seven.conversation.send(prompt("delegate")).await.unwrap();
    let Event::Work(work) =
        seven.until(|event| matches!(event, Event::Work(work) if !work.is_empty())).await
    else {
        unreachable!()
    };
    let agent = work[0].id.clone();
    assert_eq!(work[0].title, "Look around");
    seven.until(|event| matches!(event, Event::Work(work) if work.is_empty())).await;
    seven.ended().await;
    if world.v2 {
        // Its report starts a turn of its own.
        seven.until(|event| matches!(event, Event::TurnStarted { prompt: None })).await;
        seven.ended().await;
    }
    let mut child_tools = vec![];
    while let Ok((asked, names)) = tools.try_recv() {
        assert_eq!(names, ["elevenex-7_list_tasks"], "{asked}");
        child_tools.extend(asked.contains("child").then_some(names));
    }
    assert!(!child_tools.is_empty(), "the subagent has them too");
    let call = seven.shown(from).into_iter().find_map(|item| match item.body {
        Body::Call(call) => call.agent,
        _ => None,
    });
    assert_eq!(call.unwrap().id, agent);

    let page = world.harness.agent(seven.saved(), agent.clone(), None).await.unwrap();
    assert_eq!((page.title.as_str(), page.prompt.as_str()), ("Look around", "child: use it"));
    assert_eq!(page.role.as_deref(), Some("general"));
    assert_eq!(page.status, harness::WorkStatus::Completed);
    assert_eq!(page.items.len(), 3, "a call, its result and an answer: {:#?}", page.items);
    let foreign = world.harness.agent(other.saved(), agent, None).await;
    assert!(foreign.unwrap_err().has_code("unknown-agent"));
    same(seven.shown(0), &world.history(&seven.saved()).await);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs OpenCode"]
async fn stops_one_agent_and_nothing_else() {
    let world = World::new(|body| {
        let asked = last_prompt(body);
        if asked.contains("child") {
            return vec![Say::Text("Working".into()), Say::Pause(30_000), Say::Text("late".into())];
        }
        if asked.contains("delegate") && !is_answered(body) {
            let start = json!({
                "description": "Long work", "prompt": "child",
                "subagent_type": "general", "agent": "general",
            });
            let tool = if has_tool(body, "task") { "task" } else { "subagent" };
            return vec![Say::Tool(tool, start)];
        }
        text("Fine")
    })
    .await;
    let mut talk = world.start(world.launch(1)).await;
    talk.conversation.send(prompt("delegate")).await.unwrap();
    let running = |event: &Event| matches!(event, Event::Work(work) if !work.is_empty());
    let Event::Work(work) = talk.until(running).await else { unreachable!() };
    let agent = work[0].id.clone();
    talk.conversation.stop_work(agent.clone()).await.unwrap();
    let again = talk.conversation.stop_work(agent.clone()).await;
    assert!(again.unwrap_err().has_code("not-running"));
    talk.until(|event| matches!(event, Event::Work(work) if work.is_empty())).await;
    assert_eq!(talk.ended().await, Outcome::Done, "the conversation goes on");
    let page = world.harness.agent(talk.saved(), agent, None).await.unwrap();
    assert_eq!(page.status, harness::WorkStatus::Interrupted);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs OpenCode"]
async fn survives_restarts_forks_and_moves() {
    let world = World::new(|body| {
        let asked = last_prompt(body);
        if asked.contains("remember") {
            let all = body["messages"].to_string();
            let known = ["apricot", "banana", "cherry"]
                .map(|word| if all.contains(word) { "y" } else { "n" });
            return text(&known.concat());
        }
        text("ok")
    })
    .await;
    let mut talk = world.start(world.launch(1)).await;
    let image = PromptImage { mime: "image/png".into(), data: PIXEL.into() };
    let first = Prompt { images: vec![image], ..prompt("apricot") };
    talk.conversation.send(first).await.unwrap();
    assert_eq!(talk.ended().await, Outcome::Done);
    talk.turn("banana").await;
    let saved = talk.saved();
    let before = world.harness.history(saved.clone(), None).await.unwrap();
    let unchanged = world.harness.history(saved.clone(), Some(before.clone())).await.unwrap();
    assert_eq!((unchanged.epoch, unchanged.revision), (before.epoch, before.revision));
    talk.turn("cherry").await;
    let after = world.harness.history(saved.clone(), Some(before.clone())).await.unwrap();
    assert_eq!((after.epoch, after.items.len()), (before.epoch, before.items.len() + 2));
    assert!(after.revision > before.revision);
    assert!(before.items.iter().zip(&after.items).all(|(old, new)| Arc::ptr_eq(old, new)));

    let picture = world.harness.image(saved.clone(), after.items[0].id.clone(), 0).await.unwrap();
    assert!(picture.starts_with(b"\x89PNG"));

    // The server is stopped once nobody needs it, and nothing is lost.
    talk.conversation.close().await;
    drop(talk);
    tokio::time::sleep(Duration::from_secs(3)).await;
    let mut talk = world.start(Launch { saved: Some(saved.clone()), ..world.launch(1) }).await;
    assert_eq!(talk.native, saved.native_id);
    let (_, from) = talk.turn("remember").await;
    let last = |talk: &Talk, from| match talk.shown(from).pop().unwrap().body {
        Body::Assistant { text, .. } => text,
        other => panic!("{other:?}"),
    };
    assert_eq!(last(&talk, from), "yyy");

    // Editing the second prompt continues from the first, in another checkout.
    let elsewhere = world.folder.path().join("elsewhere");
    let add = Command::new("git")
        .args(["worktree", "add", "-q", "-b", "other"])
        .arg(&elsewhere)
        .current_dir(&world.task)
        .status();
    assert!(add.unwrap().success());
    let second = after.items.iter().filter(|item| item.starts_turn()).nth(1).unwrap().id.clone();
    let cut = |cut| Fork { from: saved.clone(), cut, cwd: elsewhere.clone() };
    let edited = world.harness.fork(cut(Cut::Before(second.clone()))).await.unwrap();
    assert_ne!(edited.native_id, saved.native_id);
    assert_eq!(world.history(&edited).await.len(), 2);
    let kept = world.harness.fork(cut(Cut::After(second))).await.unwrap();
    assert_eq!(world.history(&kept).await.len(), 4);
    let missing = world.harness.fork(cut(Cut::Before("msg_none".into()))).await;
    assert!(missing.unwrap_err().has_code("missing-item"));
    let whole = world.history(&saved).await;
    assert_eq!(whole.len(), 8, "the original is as it was");

    let launch = Launch { saved: Some(edited), cwd: elsewhere, ..world.launch(2) };
    let mut fork = world.start(launch).await;
    let (_, from) = fork.turn("remember").await;
    assert_eq!(last(&fork, from), "ynn");

    let gone = Saved { native_id: "ses_none".into(), ..saved };
    assert!(world.harness.history(gone, None).await.unwrap_err().has_code("missing-conversation"));
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs OpenCode"]
async fn plans_commands_compaction_and_one_shots() {
    let world = World::new(|body| {
        let system = body["messages"].to_string();
        if system.contains("Name this") {
            return text(" A fine title\n");
        }
        if last_prompt(body).contains("instructions?") {
            return text(if system.contains("Always say please") { "please" } else { "no" });
        }
        text("The answer")
    })
    .await;
    let folder = world.task.join(".opencode").join(if world.v2 { "commands" } else { "command" });
    std::fs::create_dir_all(&folder).unwrap();
    let command = "---\ndescription: Greets\n---\nSay hello to $ARGUMENTS";
    std::fs::write(folder.join("greet.md"), command).unwrap();

    let commands = world.harness.commands(world.task.clone()).await.unwrap();
    let greet = commands.iter().find(|command| command.name == "greet").unwrap();
    assert_eq!((greet.description.as_str(), greet.kind), ("Greets", "command"));
    assert!(commands.iter().any(|command| command.name == "compact"));

    let instructions = Some("Always say please".to_owned());
    let mut talk = world.start(Launch { instructions, plan: true, ..world.launch(1) }).await;
    let (outcome, from) = talk.turn("instructions?").await;
    assert_eq!(outcome, Outcome::Done);
    let shown = talk.shown(from);
    let Body::Assistant { text, plan, .. } = &shown[1].body else { panic!("{shown:#?}") };
    assert_eq!((text.as_str(), *plan), ("please", true));
    talk.conversation.set_plan(false).await.unwrap();

    let (outcome, from) = talk.turn("/greet the world").await;
    assert_eq!(outcome, Outcome::Done);
    let shown = talk.shown(from);
    let Body::User(message) = &shown[0].body else { panic!("{shown:#?}") };
    assert_eq!(message.text, "Say hello to the world");
    let Body::Assistant { plan, .. } = &shown[1].body else { panic!("{shown:#?}") };
    assert!(!plan);
    let events = &talk.recorder.seen[from..];
    assert!(
        events
            .iter()
            .any(|event| matches!(event, Event::PromptSeen { item, .. } if *item == shown[0].id))
    );
    assert_eq!(talk.turn("/not a command").await.0, Outcome::Done);

    let (outcome, from) = talk.turn("/compact").await;
    assert_eq!(outcome, Outcome::Done);
    let shown = talk.shown(from);
    let Body::Notice(notice) = &shown[0].body else { panic!("{shown:#?}") };
    assert_eq!(notice.kind, NoticeKind::Compaction);
    assert!(!notice.detail.is_empty(), "{shown:#?}");
    let events = &talk.recorder.seen[from..];
    assert!(
        events
            .iter()
            .any(|event| matches!(event, Event::PromptSeen { item, .. } if *item == shown[0].id))
    );
    same(talk.shown(0), &world.history(&talk.saved()).await);

    let shot = |limit| OneShot {
        prompt: "Name this".into(),
        cwd: world.task.clone(),
        model: Some("test/fake".into()),
        limit,
    };
    assert_eq!(world.harness.complete(shot(LIMIT)).await.unwrap(), "A fine title");
    let error = world.harness.complete(shot(Duration::from_millis(1))).await.unwrap_err();
    assert_eq!(error.kind(), base::Kind::Timeout);
    world.end().await;
}
