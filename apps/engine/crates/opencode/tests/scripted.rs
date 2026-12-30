//! What a real server does too rarely to test: lost replies, broken streams,
//! crashes. A script plays OpenCode 1.x.
//!
//! The adapter wants to start a process, so this program is one: called with
//! `serve`, it passes every connection on to the script in the test.
#![expect(clippy::unwrap_used, reason = "a failed interaction must fail the test")]

mod support;

use base::{Life, SessionId};
use harness::{
    Body, Conversation, Decision, Event, Harness, Item, Launch, Outcome, Prompt, Selection,
    SendError, testing::Recorder,
};
use opencode::OpenCode;
use parking_lot::Mutex;
use proc::{Environment, Environments};
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    panic::AssertUnwindSafe,
    pin::Pin,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{broadcast, mpsc},
};

type Test = fn() -> Pin<Box<dyn Future<Output = ()>>>;

macro_rules! tests {
    ($($name:ident),+ $(,)?) => { &[$((stringify!($name), || Box::pin($name()))),+] };
}
const TESTS: &[(&str, Test)] = tests![
    servers_share_only_equal_checkout_environments,
    a_lost_reply_is_looked_up,
    a_prompt_that_may_not_have_arrived_is_never_repeated,
    a_refusal_is_a_refusal_however_it_arrives,
    a_broken_stream_costs_nothing_but_time,
    questions_asked_during_a_gap_are_found,
    a_reader_that_falls_behind_still_gets_everything,
    a_crash_is_reported_and_the_next_start_works,
    a_prompt_that_joins_too_late_is_run_after_all,
    idle_with_an_unfinished_reply_is_not_success,
    a_stopped_run_ends_with_its_last_words,
    nothing_outlives_a_dropped_conversation,
    a_cancelled_start_leaves_no_session,
];

fn main() {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    if arguments == ["export", "json"] {
        // The fake direnv authorizes only this test's own fixture.
        let address = std::fs::read_to_string("allowed").unwrap();
        println!("{}", json!({ "FAKE_OPENCODE": address, "DIRENV_DIFF": base::uuid() }));
        return;
    }
    if arguments.first().is_some_and(|first| first == "serve") {
        return relay(arguments.last().unwrap());
    }
    let has = |flag: &str| arguments.iter().any(|argument| argument == flag);
    if has("--ignored") {
        return;
    }
    let wanted: Vec<_> = arguments.iter().filter(|argument| !argument.starts_with('-')).collect();
    let mut failed = 0;
    for (name, test) in TESTS {
        if !wanted.is_empty() && !wanted.iter().any(|part| name.contains(part.as_str())) {
            continue;
        }
        if has("--list") {
            println!("{name}: test");
            continue;
        }
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let limited = async { tokio::time::timeout(Duration::from_secs(60), test()).await };
        let result = std::panic::catch_unwind(AssertUnwindSafe(|| runtime.block_on(limited)));
        let passed = matches!(result, Ok(Ok(())));
        failed += usize::from(!passed);
        println!("test {name} ... {}", if passed { "ok" } else { "FAILED" });
    }
    assert_eq!(failed, 0, "some tests failed");
}

/// Stand in for the server process. It lives as long as its leash.
fn relay(port: &str) {
    let script = std::env::var("FAKE_OPENCODE")
        .unwrap_or_else(|_| std::fs::read_to_string("default-address").unwrap());
    let mut leash = std::net::TcpStream::connect(&script).unwrap();
    leash.write_all(b"LEASH / HTTP/1.1\r\n\r\n").unwrap();
    std::thread::spawn(move || {
        let _ = leash.read(&mut [0]);
        std::process::exit(3);
    });
    let listener = std::net::TcpListener::bind(format!("127.0.0.1:{port}")).unwrap();
    println!("opencode server listening on http://127.0.0.1:{port}");
    for client in listener.incoming() {
        let client = client.unwrap();
        let server = std::net::TcpStream::connect(&script).unwrap();
        for (mut from, mut to) in
            [(client.try_clone().unwrap(), server.try_clone().unwrap()), (server, client)]
        {
            std::thread::spawn(move || {
                let _ = std::io::copy(&mut from, &mut to);
                let _ = to.shutdown(std::net::Shutdown::Both);
            });
        }
    }
}

/// How the server treats the next prompts.
#[derive(Clone, Copy, PartialEq)]
enum Post {
    Answer,
    /// Take the prompt, then hang up.
    TakeAndHangUp,
    HangUp,
    /// Say yes, then report an error instead of a message.
    Fail,
    Refuse,
}

struct Fake {
    state: Mutex<State>,
    /// Every request, as `METHOD /path`.
    requests: broadcast::Sender<(String, Value)>,
}
struct State {
    post: Post,
    busy: bool,
    messages: Vec<Value>,
    questions: Vec<Value>,
    streams: Vec<mpsc::UnboundedSender<String>>,
    /// What happens now is before anybody connects again, however quick they are.
    unheard: bool,
    leash: Vec<TcpStream>,
    log: Vec<String>,
    clock: i64,
}

impl Fake {
    async fn new() -> (Arc<Self>, String) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let fake = Arc::new(Self {
            state: Mutex::new(State {
                post: Post::Answer,
                busy: false,
                messages: vec![],
                questions: vec![],
                streams: vec![],
                unheard: false,
                leash: vec![],
                log: vec![],
                clock: 1000,
            }),
            requests: broadcast::channel(1024).0,
        });
        let serving = fake.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(serving.clone().serve(stream));
            }
        });
        (fake, address)
    }

    async fn serve(self: Arc<Self>, mut stream: TcpStream) {
        let Some((line, body)) = support::request(&mut stream).await else { return };
        if line.starts_with("LEASH") {
            self.state.lock().leash.push(stream);
            return;
        }
        let body: Value = serde_json::from_slice(&body).unwrap_or_default();
        self.state.lock().log.push(line.clone());
        let _ = self.requests.send((line.clone(), body.clone()));
        if line == "GET /global/event" {
            return self.stream(stream).await;
        }
        let (status, reply) = match self.reply(&line, &body) {
            Some(reply) => reply,
            // Hang up.
            None => return,
        };
        let reply = reply.to_string();
        let head = format!(
            "HTTP/1.1 {status} OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n",
            if status == 204 { 0 } else { reply.len() },
        );
        let _ = stream.write_all(head.as_bytes()).await;
        if status != 204 {
            let _ = stream.write_all(reply.as_bytes()).await;
        }
        let _ = stream.shutdown().await;
    }

    async fn stream(&self, mut stream: TcpStream) {
        let (sender, mut events) = mpsc::unbounded_channel();
        let head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\n";
        let hello = json!({ "payload": { "type": "server.connected", "properties": {} } });
        sender.send(format!("data: {hello}\n\n")).unwrap();
        self.state.lock().streams.push(sender);
        let _ = stream.write_all(head.as_bytes()).await;
        while let Some(event) = events.recv().await {
            if stream.write_all(event.as_bytes()).await.is_err() {
                return;
            }
        }
        let _ = stream.shutdown().await;
    }

    fn reply(&self, line: &str, body: &Value) -> Option<(u16, Value)> {
        let path = line.split('?').next().unwrap();
        let session = json!({
            "id": "ses_1", "directory": "", "title": "", "time": { "created": 1, "updated": 1 },
        });
        let model = json!({ "name": "Fake", "limit": { "context": 1000 } });
        let providers = json!([{ "id": "p", "name": "P", "models": { "fake": model } }]);
        let state = self.state.lock();
        Some(match path {
            "GET /global/health" => (200, json!({ "healthy": true, "version": "1.18.0" })),
            "GET /config/providers" => (200, json!({ "providers": providers })),
            "GET /config" | "GET /experimental/capabilities" => (200, json!({})),
            "GET /agent" | "GET /command" | "GET /session/ses_1/children" | "GET /permission" => {
                (200, json!([]))
            }
            "GET /question" => (200, state.questions.clone().into()),
            "GET /session/status" if state.busy => (200, json!({ "ses_1": { "type": "busy" } })),
            "GET /session/status" => (200, json!({})),
            "GET /session/ses_1/message" => (200, state.messages.clone().into()),
            "POST /session" | "GET /session/ses_1" | "PATCH /session/ses_1" => (200, session),
            "POST /session/ses_1/prompt_async" => {
                let post = state.post;
                drop(state);
                match post {
                    Post::HangUp => return None,
                    Post::Refuse => {
                        return Some((400, json!({ "name": "Bad", "data": { "message": "No." } })));
                    }
                    Post::Fail => {
                        self.emit("session.error", json!({
                            "error": { "name": "UnknownError", "data": { "message": "No agent." } },
                        }));
                    }
                    Post::Answer | Post::TakeAndHangUp => self.take(body),
                }
                if post == Post::TakeAndHangUp {
                    return None;
                }
                (204, Value::Null)
            }
            _ => match path.strip_prefix("GET /session/ses_1/message/") {
                Some(id) => match state.messages.iter().find(|m| m["info"]["id"] == id) {
                    Some(message) => (200, message.clone()),
                    None => (404, json!({ "data": { "message": "Not found" } })),
                },
                None => (200, json!(true)),
            },
        })
    }

    fn emit(&self, kind: &str, mut properties: Value) {
        properties["sessionID"] = "ses_1".into();
        let event = json!({ "payload": { "type": kind, "properties": properties } });
        let event = format!("data: {event}\n\n");
        let mut state = self.state.lock();
        if !state.unheard {
            state.streams.retain(|stream| stream.send(event.clone()).is_ok());
        }
    }
    fn status(&self, kind: &str) {
        self.state.lock().busy = kind != "idle";
        self.emit("session.status", json!({ "status": { "type": kind } }));
    }
    fn now(&self) -> i64 {
        let mut state = self.state.lock();
        state.clock += 10;
        state.clock
    }

    fn take(&self, body: &Value) {
        let info = json!({
            "id": body["messageID"], "sessionID": "ses_1", "role": "user",
            "time": { "created": self.now() }, "agent": "build",
        });
        self.save(&info);
        for part in body["parts"].as_array().unwrap() {
            let mut part = part.clone();
            part["messageID"] = body["messageID"].clone();
            self.save_part(part);
        }
    }
    /// Create or change a message and say so.
    fn save(&self, info: &Value) {
        {
            let mut state = self.state.lock();
            let known = state.messages.iter_mut().find(|m| m["info"]["id"] == info["id"]);
            match known {
                Some(known) => known["info"] = info.clone(),
                None => state.messages.push(json!({ "info": info, "parts": [] })),
            }
        }
        self.emit("message.updated", json!({ "info": info }));
    }
    fn save_part(&self, mut part: Value) {
        part["sessionID"] = "ses_1".into();
        {
            let mut state = self.state.lock();
            let message = state.messages.iter_mut().find(|m| m["info"]["id"] == part["messageID"]);
            let parts = message.unwrap()["parts"].as_array_mut().unwrap();
            match parts.iter_mut().find(|known| known["id"] == part["id"]) {
                Some(known) => *known = part.clone(),
                None => parts.push(part.clone()),
            }
        }
        self.emit("message.part.updated", json!({ "part": part }));
    }

    /// A reply that has begun. The real server saves its text at the end.
    fn begin_reply(&self, id: &str, parent: &Value) {
        self.status("busy");
        self.save(&self.reply_info(id, parent, None));
        self.save_part(json!({ "id": "prt_t", "messageID": id, "type": "text", "text": "" }));
    }
    fn reply_info(&self, id: &str, parent: &Value, finish: Option<&str>) -> Value {
        let created = self.state.lock().messages.iter().find_map(|message| {
            (message["info"]["id"] == id).then(|| message["info"]["time"]["created"].clone())
        });
        let mut time = json!({ "created": created.unwrap_or_else(|| self.now().into()) });
        if finish.is_some() {
            time["completed"] = self.now().into();
        }
        json!({
            "id": id, "sessionID": "ses_1", "role": "assistant", "parentID": parent,
            "agent": "build", "providerID": "p", "modelID": "fake", "time": time,
            "finish": finish, "tokens": { "input": 90, "output": 10 },
        })
    }
    fn say(&self, id: &str, text: &str) {
        let delta = json!({ "messageID": id, "partID": "prt_t", "field": "text", "delta": text });
        self.emit("message.part.delta", delta);
    }
    fn end_reply(&self, id: &str, parent: &Value, text: &str) {
        self.save_part(json!({ "id": "prt_t", "messageID": id, "type": "text", "text": text }));
        self.save(&self.reply_info(id, parent, Some("stop")));
    }
    fn last_prompt(&self) -> Value {
        let state = self.state.lock();
        let prompt = state.messages.iter().rfind(|m| m["info"]["role"] == "user");
        prompt.unwrap()["info"]["id"].clone()
    }
    fn count(&self, line: &str) -> usize {
        self.state.lock().log.iter().filter(|known| known.starts_with(line)).count()
    }
    async fn until_asked(&self, line: &str) {
        let mut requests = self.requests.subscribe();
        while !requests.recv().await.unwrap().0.starts_with(line) {}
    }
}

struct World {
    fake: Arc<Fake>,
    harness: Arc<OpenCode>,
    folder: tempfile::TempDir,
}

impl World {
    async fn new() -> Self {
        let (fake, address) = Fake::new().await;
        let folder = testkit::folder().unwrap();
        let name = if cfg!(windows) { "opencode.exe" } else { "opencode" };
        testkit::put_program(std::env::current_exe().unwrap(), folder.path().join(name)).unwrap();
        let mut vars: Vec<_> =
            std::env::vars_os().filter(|(key, _)| !key.eq_ignore_ascii_case("PATH")).collect();
        let path = std::env::var_os("PATH").unwrap_or_default();
        let folders = std::iter::once(folder.path().into()).chain(std::env::split_paths(&path));
        vars.push(("PATH".into(), std::env::join_paths(folders).unwrap()));
        vars.push(("FAKE_OPENCODE".into(), address.into()));
        let environments = Environments::fixed(Environment::from_vars(vars));
        let harness = OpenCode::lingering(environments, &Life::new(), Duration::from_millis(200));
        Self { fake, harness: Arc::new(harness), folder }
    }
    fn launch(&self) -> Launch {
        Self::at(self.folder.path().to_owned())
    }
    fn at(cwd: std::path::PathBuf) -> Launch {
        Launch {
            session: SessionId::new(1).unwrap(),
            cwd,
            saved: None,
            selection: Selection::default(),
            permission_mode: None,
            plan: false,
            mcp: None,
            instructions: None,
            extra_dirs: vec![],
        }
    }
    async fn start(&self) -> (Arc<dyn Conversation>, Recorder) {
        let (events, recorder) = Recorder::new();
        (self.harness.start(self.launch(), events).await.unwrap(), recorder)
    }
}

const LIMIT: Duration = Duration::from_secs(20);

fn prompt(text: &str) -> Prompt {
    Prompt { id: base::uuid().into(), text: text.into(), images: vec![] }
}
async fn ended(recorder: &mut Recorder) -> Outcome {
    match recorder.until(LIMIT, |event| matches!(event, Event::TurnEnded { .. })).await {
        Event::TurnEnded { outcome } => outcome.clone(),
        _ => unreachable!(),
    }
}
/// What was said, as a reader has it after all events.
fn said(recorder: &Recorder) -> Vec<String> {
    let mut items: Vec<(Arc<str>, String)> = vec![];
    let text = |item: &Item| match &item.body {
        Body::User(message) => message.text.clone(),
        Body::Assistant { text, .. } => text.clone(),
        other => format!("{other:?}"),
    };
    for event in &recorder.seen {
        match event {
            Event::Item(item) => match items.iter_mut().find(|(id, _)| *id == item.id) {
                Some((_, known)) => *known = text(item),
                None => items.push((item.id.clone(), text(item))),
            },
            Event::Append { id, text } => {
                items.iter_mut().find(|(known, _)| known == id).unwrap().1.push_str(text);
            }
            Event::Remove { id } => items.retain(|(known, _)| known != id),
            _ => {}
        }
    }
    items.into_iter().map(|(_, text)| text).collect()
}

async fn servers_share_only_equal_checkout_environments() {
    // Use a separate process to supply a real login PATH without changing
    // this runner's environment or using the person's installed CLI.
    if std::env::var_os("FAKE_CHECKOUT_TEST").is_none() {
        let home = testkit::folder().unwrap();
        let executable = std::env::current_exe().unwrap();
        for name in ["opencode", "direnv"] {
            let path = home.path().join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
            testkit::put_program(&executable, path).unwrap();
        }
        let spec = proc::Spec::new(executable, home.path(), Arc::new(Environment::current()))
            .env("HOME", home.path())
            .env("USERPROFILE", home.path())
            .env("SHELL", home.path().join("no-login-profile"))
            .env("PATH", home.path())
            .without_env("FAKE_OPENCODE")
            .env("FAKE_CHECKOUT_TEST", "1")
            .arg("servers_share_only_equal_checkout_environments");
        let done = proc::run(&spec, 65536, Duration::from_secs(50)).await.unwrap();
        assert!(done.exit.success(), "{}", done.stderr);
        return;
    }

    let root = std::env::current_dir().unwrap();
    let (plain, address) = Fake::new().await;
    let (red, a) = Fake::new().await;
    let (blue, b) = Fake::new().await;
    // The test agent uses its inherited address to reach exactly one fake.
    let folder = |name: &str, address: Option<&str>| {
        let cwd = root.join(name);
        std::fs::create_dir(&cwd).unwrap();
        std::fs::write(cwd.join(".git"), "").unwrap();
        if let Some(address) = address {
            std::fs::write(cwd.join(".envrc"), "").unwrap();
            std::fs::write(cwd.join("allowed"), address).unwrap();
        }
        cwd
    };
    let life = Life::new();
    let agent = OpenCode::new(Environments::new(), &life);
    let first = folder("first", None);
    let second = folder("second", None);
    let red_path = folder("red", Some(&a));
    let blue_path = folder("blue", Some(&b));
    std::fs::write(root.join("default-address"), address).unwrap();
    for cwd in
        [first.clone(), second, red_path.clone(), blue_path.clone(), folder("also-red", Some(&a))]
    {
        agent.commands(cwd).await.unwrap();
    }
    for (server, calls) in [(&plain, 2), (&red, 2), (&blue, 1)] {
        assert_eq!(server.count("GET /command"), calls);
        assert_eq!(server.count("GET /global/health"), 1);
    }
    // Three active servers must survive a fourth environment. Once its
    // request ends, only that fourth server is eligible for eviction.
    let mut live = vec![];
    for cwd in [first, red_path.clone(), blue_path] {
        let (events, recorder) = Recorder::new();
        let conversation = agent.start(World::at(cwd), events).await.unwrap();
        live.push((conversation, recorder));
    }
    let (extra, other) = Fake::new().await;
    let overflow = folder("overflow", Some(&other));
    agent.commands(overflow.clone()).await.unwrap();
    agent.commands(overflow).await.unwrap();
    assert_eq!(extra.count("GET /global/health"), 2);
    std::fs::write(red_path.join("allowed"), b).unwrap();
    agent.catalog(true).await.unwrap();
    agent.commands(red_path.clone()).await.unwrap();
    assert_eq!(blue.count("GET /command"), 2, "refresh invalidates checkout snapshots");
    let (red_session, recorder) = &mut live[1];
    red_session.send(prompt("still red")).await.unwrap();
    let parent = red.last_prompt();
    red.begin_reply("msg_z", &parent);
    red.end_reply("msg_z", &parent, "Hello");
    red.status("idle");
    assert_eq!(ended(recorder).await, Outcome::Done);
    assert_eq!(red.count("POST /session/ses_1/prompt_async"), 1);
    assert_eq!(blue.count("POST /session/ses_1/prompt_async"), 0);
    let saved = harness::Saved { native_id: "ses_1".into(), cwd: red_path, state: None };
    let history = agent.history(saved, None).await.unwrap();
    assert!(!history.items.is_empty());
    for (session, _) in live {
        session.close().await;
    }
    agent.shutdown().await;
}

async fn a_lost_reply_is_looked_up() {
    let world = World::new().await;
    let (conversation, mut recorder) = world.start().await;
    world.fake.state.lock().post = Post::TakeAndHangUp;
    conversation.send(prompt("Hi")).await.unwrap();
    let parent = world.fake.last_prompt();
    world.fake.begin_reply("msg_z", &parent);
    world.fake.end_reply("msg_z", &parent, "Hello");
    world.fake.status("idle");
    assert_eq!(ended(&mut recorder).await, Outcome::Done);
    assert_eq!(said(&recorder), ["Hi", "Hello"]);
    assert_eq!(world.fake.count("POST /session/ses_1/prompt_async"), 1);
}

async fn a_prompt_that_may_not_have_arrived_is_never_repeated() {
    let world = World::new().await;
    let (conversation, mut recorder) = world.start().await;
    world.fake.state.lock().post = Post::HangUp;
    let sent = conversation.send(prompt("Hi")).await;
    assert!(matches!(sent, Err(SendError::Unknown(_))), "{sent:?}");
    assert_eq!(world.fake.count("POST /session/ses_1/prompt_async"), 1);
    // The conversation is as good as before.
    world.fake.state.lock().post = Post::Answer;
    conversation.send(prompt("Again")).await.unwrap();
    let parent = world.fake.last_prompt();
    world.fake.begin_reply("msg_z", &parent);
    world.fake.end_reply("msg_z", &parent, "Hello");
    world.fake.status("idle");
    assert_eq!(ended(&mut recorder).await, Outcome::Done);
    assert_eq!(said(&recorder), ["Again", "Hello"]);
}

async fn a_refusal_is_a_refusal_however_it_arrives() {
    let world = World::new().await;
    let (conversation, _recorder) = world.start().await;
    for (post, reason) in [(Post::Refuse, "No."), (Post::Fail, "No agent.")] {
        world.fake.state.lock().post = post;
        let sent = conversation.send(prompt("Hi")).await;
        let Err(SendError::Refused(error)) = &sent else { panic!("{sent:?}") };
        assert_eq!(error.message(), reason);
    }
}

async fn a_broken_stream_costs_nothing_but_time() {
    let world = World::new().await;
    let fake = &world.fake;
    let (conversation, mut recorder) = world.start().await;
    // First the reply goes on while the stream is down, then it also ends.
    for ends_meanwhile in [false, true] {
        let from = recorder.seen.len();
        let id = if ends_meanwhile { "msg_y" } else { "msg_x" };
        conversation.send(prompt("Hi")).await.unwrap();
        let parent = fake.last_prompt();
        fake.begin_reply(id, &parent);
        fake.say(id, "Hel");
        recorder
            .until(LIMIT, |event| matches!(event, Event::Item(item) if item.id.starts_with(id)))
            .await;
        {
            let mut state = fake.state.lock();
            state.streams.clear();
            state.unheard = true;
        }
        fake.say(id, "lo ");
        if ends_meanwhile {
            fake.end_reply(id, &parent, "Hello world");
            fake.status("idle");
        }
        fake.state.lock().unheard = false;
        fake.until_asked("GET /session/ses_1/message").await;
        if !ends_meanwhile {
            fake.say(id, "world");
            fake.end_reply(id, &parent, "Hello world");
            fake.status("idle");
        }
        assert_eq!(ended(&mut recorder).await, Outcome::Done);
        assert_eq!(said(&recorder).last().unwrap(), "Hello world");
        let events = &recorder.seen[from..];
        let turns =
            events.iter().filter(|event| matches!(event, Event::TurnStarted { .. })).count();
        assert_eq!(turns, 1);
        let appended = events.iter().filter(|event| matches!(event, Event::Append { .. })).count();
        assert_eq!(appended, 0, "a piece after a hole is not shown");
    }
}

async fn questions_asked_during_a_gap_are_found() {
    let world = World::new().await;
    let fake = &world.fake;
    let (conversation, mut recorder) = world.start().await;
    conversation.send(prompt("Hi")).await.unwrap();
    let parent = fake.last_prompt();
    fake.begin_reply("msg_z", &parent);
    recorder.until(LIMIT, |event| matches!(event, Event::PromptSeen { .. })).await;
    let question = json!({ "question": "Which?", "options": [] });
    let request = json!({ "id": "que_1", "sessionID": "ses_1", "questions": [question] });
    {
        let mut state = fake.state.lock();
        state.streams.clear();
        state.questions = vec![request];
    }
    recorder.until(LIMIT, |event| matches!(event, Event::Asked(_))).await;
    // Another gap does not ask twice, and shows that it was answered elsewhere.
    fake.state.lock().questions.clear();
    fake.state.lock().streams.clear();
    recorder.until(LIMIT, |event| matches!(event, Event::Withdrawn { .. })).await;
    let gone = conversation.decide("que_1".into(), Decision::Decline).await;
    assert!(gone.unwrap_err().has_code("not-pending"));
}

async fn a_reader_that_falls_behind_still_gets_everything() {
    let world = World::new().await;
    let fake = &world.fake;
    let (conversation, mut recorder) = world.start().await;
    conversation.send(prompt("Hi")).await.unwrap();
    let parent = fake.last_prompt();
    fake.begin_reply("msg_z", &parent);
    // More than every queue on the way holds, while nobody reads.
    let words: Vec<String> = (0..9000).map(|n| format!("{n} ")).collect();
    for word in &words {
        fake.say("msg_z", word);
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    fake.end_reply("msg_z", &parent, &words.concat());
    fake.status("idle");
    assert_eq!(ended(&mut recorder).await, Outcome::Done);
    assert_eq!(said(&recorder), ["Hi".to_owned(), words.concat()]);
}

async fn a_crash_is_reported_and_the_next_start_works() {
    let world = World::new().await;
    let (conversation, mut recorder) = world.start().await;
    conversation.send(prompt("Hi")).await.unwrap();
    world.fake.begin_reply("msg_z", &world.fake.last_prompt());
    recorder.until(LIMIT, |event| matches!(event, Event::PromptSeen { .. })).await;
    let closed = |event: &Event| matches!(event, Event::Closed(_));
    world.fake.state.lock().leash.clear();
    let Event::Closed(Err(error)) = recorder.until(LIMIT, closed).await else {
        panic!("a lost turn is an error")
    };
    assert!(error.has_code("server-lost"));
    let refused = conversation.send(prompt("Hi")).await;
    assert!(matches!(refused, Err(SendError::Refused(_))));

    world.fake.status("idle");
    let (_conversation, mut recorder) = world.start().await;
    recorder.until(LIMIT, |event| matches!(event, Event::Bound { .. })).await;
    world.fake.state.lock().leash.clear();
    let quiet = recorder.until(LIMIT, closed).await;
    assert!(matches!(quiet, Event::Closed(Ok(()))), "nothing was lost");
}

async fn a_prompt_that_joins_too_late_is_run_after_all() {
    let world = World::new().await;
    let fake = &world.fake;
    let (conversation, mut recorder) = world.start().await;
    conversation.send(prompt("Hi")).await.unwrap();
    let first = fake.last_prompt();
    fake.begin_reply("msg_x", &first);
    recorder.until(LIMIT, |event| matches!(event, Event::PromptSeen { .. })).await;
    fake.end_reply("msg_x", &first, "Hello");
    conversation.steer(prompt("Wait")).await.unwrap();
    let mut requests = fake.requests.subscribe();
    fake.status("idle");
    let repeated = loop {
        let (line, body) = requests.recv().await.unwrap();
        if line.starts_with("POST /session/ses_1/prompt_async") {
            break body;
        }
    };
    let second = fake.last_prompt();
    assert_eq!(repeated["messageID"], second, "the same message, not a copy");
    assert!(repeated["parts"][0]["id"].is_string());
    fake.begin_reply("msg_y", &second);
    fake.end_reply("msg_y", &second, "Yes?");
    fake.status("idle");
    assert_eq!(ended(&mut recorder).await, Outcome::Done);
    assert_eq!(said(&recorder), ["Hi", "Hello", "Wait", "Yes?"]);
}

async fn idle_with_an_unfinished_reply_is_not_success() {
    let world = World::new().await;
    let fake = &world.fake;
    let (conversation, mut recorder) = world.start().await;
    conversation.send(prompt("Hi")).await.unwrap();
    fake.begin_reply("msg_z", &fake.last_prompt());
    fake.say("msg_z", "Part of an answer");
    recorder.until(LIMIT, |event| matches!(event, Event::PromptSeen { .. })).await;
    fake.status("idle");
    assert!(matches!(ended(&mut recorder).await, Outcome::Failed { .. }));
}

async fn a_stopped_run_ends_with_its_last_words() {
    let world = World::new().await;
    let fake = &world.fake;
    let (conversation, mut recorder) = world.start().await;
    conversation.send(prompt("Hi")).await.unwrap();
    let parent = fake.last_prompt();
    fake.begin_reply("msg_z", &parent);
    fake.say("msg_z", "Hel");
    let question = json!({ "id": "per_1", "permission": "bash", "patterns": ["ls"] });
    fake.emit("permission.asked", question);
    recorder.until(LIMIT, |event| matches!(event, Event::Asked(_))).await;
    conversation.interrupt().await.unwrap();
    assert_eq!(fake.count("POST /session/ses_1/abort"), 1);
    // The order of the real server.
    fake.status("idle");
    tokio::time::sleep(Duration::from_millis(100)).await;
    fake.save_part(json!({ "id": "prt_t", "messageID": "msg_z", "type": "text", "text": "Hell" }));
    let mut info = fake.reply_info("msg_z", &parent, Some("x"));
    info["finish"] = Value::Null;
    info["error"] = json!({ "name": "MessageAbortedError", "data": { "message": "Aborted" } });
    let dismissed = fake.until_asked("POST /permission/per_1/reply");
    fake.save(&info);
    fake.status("idle");
    assert_eq!(ended(&mut recorder).await, Outcome::Interrupted);
    assert_eq!(said(&recorder)[1], "Hell");
    assert!(recorder.seen.iter().any(|event| matches!(event, Event::Withdrawn { .. })));
    dismissed.await;
}

async fn nothing_outlives_a_dropped_conversation() {
    let world = World::new().await;
    let (conversation, mut recorder) = world.start().await;
    conversation.send(prompt("Hi")).await.unwrap();
    world.fake.begin_reply("msg_z", &world.fake.last_prompt());
    recorder.until(LIMIT, |event| matches!(event, Event::PromptSeen { .. })).await;
    let aborted = world.fake.until_asked("POST /session/ses_1/abort");
    drop(conversation);
    aborted.await;
    world.fake.status("idle");
    // The process follows. Its end of the leash is the proof.
    let mut leash = world.fake.state.lock().leash.pop().unwrap();
    let ended = tokio::time::timeout(LIMIT, leash.read(&mut [0; 1])).await;
    assert!(!matches!(ended, Ok(Ok(1..)) | Err(_)), "the server was stopped");
}

async fn a_cancelled_start_leaves_no_session() {
    let world = World::new().await;
    let deleted = world.fake.until_asked("DELETE /session/ses_1");
    let created = world.fake.until_asked("POST /session");
    let (events, _recorder) = Recorder::new();
    let harness = world.harness.clone();
    let launch = world.launch();
    tokio::select! {
        biased;
        () = created => {}
        _ = harness.start(launch, events) => panic!("it finished too early"),
    }
    deleted.await;
}
