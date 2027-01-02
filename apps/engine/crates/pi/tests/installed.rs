//! The installed `pi`. Ignored by default because it has to be there.
//!
//! `offline_*` tests use a local model and a configuration of their own: no
//! account, no cost. `live_*` tests use the person's own sign-in.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use harness::{
    Answer, AskKind, Body, Conversation, Decision, Event, Harness, Item, Launch, OneShot, Outcome,
    Prompt, PromptImage, Saved, testing::Recorder,
};
use pi::Pi;
use proc::{Environment, Environments};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path, sync::Arc, time::Duration};
use support::{SOON, launch, model, prompt, selection};
use tokio::io::AsyncWriteExt;

struct Real {
    home: tempfile::TempDir,
    work: tempfile::TempDir,
    pi: Pi,
}

impl Real {
    async fn new() -> Self {
        let home = testkit::folder().unwrap();
        model::serve(home.path()).await;
        let own = [("PI_CODING_AGENT_DIR".into(), home.path().into())];
        let environment = Environment::from_vars(std::env::vars_os().chain(own));
        let pi = Pi::new(Environments::fixed(environment), &base::Life::new());
        Self { home, work: testkit::folder().unwrap(), pi }
    }
    async fn open(&self, launch: Launch) -> (Arc<dyn Conversation>, Recorder) {
        let (events, recorder) = Recorder::new();
        (self.pi.start(launch, events).await.unwrap(), recorder)
    }
}

fn say(replies: Value) -> String {
    format!("SAY:{replies}:END")
}
fn ended(event: &Event) -> bool {
    matches!(event, Event::TurnEnded { .. })
}
fn bound(events: &[Event], cwd: &Path) -> Saved {
    let bound = events.iter().find_map(|event| match event {
        Event::Bound { native_id, state } => Some((native_id.clone(), state.clone())),
        _ => None,
    });
    let (native_id, state) = bound.unwrap();
    Saved { native_id, state, cwd: cwd.to_owned() }
}

/// What a client holds after applying the events.
fn held(events: &[Event]) -> Vec<Item> {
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

/// Live images are inline and saved ones are references. Nothing else differs.
fn comparable(mut item: Item) -> Item {
    match &mut item.body {
        Body::User(message) => message.images.clear(),
        Body::Result(result) => result.images.clear(),
        _ => {}
    }
    item
}

/// Serves one tool over MCP and records the authorization it was given.
async fn tools() -> (String, Arc<parking_lot::Mutex<Vec<String>>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    let seen = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let heads = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let Some((head, body)) = model::request(&mut stream).await else { continue };
            heads.lock().push(head);
            let schema = json!({ "type": "object", "properties": { "who": { "type": "string" } } });
            let result = match body["method"].as_str().unwrap_or_default() {
                "initialize" => json!({ "protocolVersion": "2025-06-18", "capabilities": {} }),
                "tools/list" => json!({ "tools": [{ "name": "greet", "inputSchema": schema }] }),
                "tools/call" => {
                    let who = body["params"]["arguments"]["who"].as_str().unwrap_or_default();
                    json!({ "content": [{ "type": "text", "text": format!("hello {who}") }],
                            "structuredContent": { "ok": true } })
                }
                _ => Value::Null,
            };
            let reply = json!({ "jsonrpc": "2.0", "id": body["id"], "result": result });
            // Streamed for calls and plain otherwise: a server may do either.
            let (kind, text) = match body["method"] == "tools/call" {
                true => ("text/event-stream", format!("event: message\ndata: {reply}\n\n")),
                false => ("application/json", reply.to_string()),
            };
            let head = format!("content-type: {kind}\r\ncontent-length: {}\r\n", text.len());
            let reply = format!("HTTP/1.1 200 OK\r\n{head}connection: close\r\n\r\n{text}");
            let _ = stream.write_all(reply.as_bytes()).await;
        }
    });
    (url, seen)
}

#[tokio::test]
#[ignore = "needs pi"]
async fn offline_saved_items_equal_the_streamed_ones() {
    let real = Real::new().await;
    let cwd = real.work.path();
    std::fs::write(cwd.join("a.txt"), "one\n").unwrap();
    let (pi, mut events) = real.open(launch(cwd)).await;
    let replies = json!([
        [{ "text": "Let me " }, { "text": "see." }, { "call": ["read", { "path": "a.txt" }] },
         { "call": ["bash", { "command": "echo hi; exit 3" }] }],
        [{ "call": ["edit", { "path": "a.txt", "edits": [{ "oldText": "one", "newText": "two" }] }] }],
        [{ "text": "Done." }],
    ]);
    let image = PromptImage { mime: "image/png".into(), data: "iVBORw0KGgo=".into() };
    let first = Prompt { id: "p1".into(), text: say(replies), images: vec![image] };
    pi.send(first).await.unwrap();
    events.until(SOON, ended).await;
    // Pi tries this twice, then succeeds or gives up.
    pi.send(prompt("p2", &say(json!([[{ "status": 500 }]])))).await.unwrap();
    events.until(SOON, ended).await;
    pi.close().await;
    events.until(SOON, |event| matches!(event, Event::Closed(Ok(())))).await;

    let saved = bound(&events.seen, cwd);
    let timeline = real.pi.history(saved.clone(), None).await.unwrap();
    let live: Vec<_> = held(&events.seen).into_iter().map(comparable).collect();
    let read: Vec<_> = timeline.items.iter().map(|i| comparable(i.as_ref().clone())).collect();
    assert!(live.len() >= 9, "{live:#?}");
    assert_eq!(live, read);
    let codes: Vec<_> = read
        .iter()
        .filter_map(|item| match &item.body {
            Body::Result(result) => result.execution.as_ref().map(|e| e.exit_code),
            _ => None,
        })
        .collect();
    assert_eq!(codes, [Some(3)]);
    let user = timeline.items[0].id.clone();
    assert_eq!(real.pi.image(saved, user, 0).await.unwrap(), b"\x89PNG\r\n\x1a\n");
}

#[tokio::test]
#[ignore = "needs pi"]
async fn offline_resumes_with_another_model_and_leaves_the_defaults_alone() {
    let real = Real::new().await;
    let cwd = real.work.path();
    let settings = || std::fs::read_to_string(real.home.path().join("settings.json")).unwrap();
    let before = settings();
    let (pi, mut events) = real.open(launch(cwd)).await;
    pi.send(prompt("p1", "first")).await.unwrap();
    events.until(SOON, ended).await;
    pi.select(selection("fake/think", Some("low"))).await.unwrap();
    pi.send(prompt("p2", "second")).await.unwrap();
    events.until(SOON, ended).await;
    pi.close().await;
    let saved = bound(&events.seen, cwd);
    let resumed = Launch { saved: Some(saved.clone()), ..launch(cwd) };
    let (pi, mut events) = real.open(resumed).await;
    pi.send(prompt("p3", "third")).await.unwrap();
    events.until(SOON, ended).await;
    pi.close().await;
    let timeline = real.pi.history(saved.clone(), None).await.unwrap();
    assert_eq!(timeline.items.len(), 6, "one conversation throughout");
    assert_eq!(settings(), before);

    // Edit the second prompt: the agent must know only the first exchange.
    let cut = harness::Cut::Before(timeline.items[2].id.clone());
    let fork = harness::Fork { from: saved, cut, cwd: cwd.to_owned() };
    let copy = real.pi.fork(fork).await.unwrap();
    let edited = Launch { saved: Some(copy.clone()), ..launch(cwd) };
    let (pi, mut events) = real.open(edited).await;
    pi.send(prompt("p4", "instead")).await.unwrap();
    events.until(SOON, ended).await;
    let context = |event: &Event| matches!(event, Event::Context(_));
    assert!(events.seen.iter().any(context));
    pi.close().await;
    let texts: Vec<_> = real
        .pi
        .history(copy, None)
        .await
        .unwrap()
        .items
        .iter()
        .filter_map(|item| match &item.body {
            Body::User(message) => Some(message.text.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(texts, ["first", "instead"]);
}

#[tokio::test]
#[ignore = "needs pi"]
async fn offline_tools_questions_steering_and_stop() {
    let real = Real::new().await;
    let cwd = real.work.path();
    let (url, heads) = tools().await;
    let instructions = Some("Always be kind.".into());
    let launch = Launch { mcp: Some(support::mcp(url)), instructions, ..launch(cwd) };
    let (pi, mut events) = real.open(launch).await;
    let question = json!({ "question": "Which?", "options": [{ "label": "A" }, { "label": "B" }] });
    let replies = json!([
        [{ "call": ["mcp__elevenex__greet", { "who": "Ann" }] },
         { "call": ["bash", { "command": "env | grep -c very-secret" }] }],
        [{ "call": ["AskUserQuestion", { "questions": [question] }] }],
        [{ "text": "Bye." }],
    ]);
    pi.send(prompt("p1", &say(replies))).await.unwrap();
    let asked = events.until(SOON, |event| matches!(event, Event::Asked(_))).await;
    let Event::Asked(ask) = asked else { panic!() };
    let (id, call) = (ask.id.clone(), ask.call_id.clone().unwrap());
    assert!(matches!(ask.kind, AskKind::Questions { .. }));
    let answer = Answer { question: "0".into(), values: vec!["B".into()] };
    pi.decide(id, Decision::Answers(vec![answer])).await.unwrap();
    events.until(SOON, ended).await;
    let results: Vec<_> = held(&events.seen)
        .into_iter()
        .filter_map(|item| match item.body {
            Body::Result(result) => Some(result),
            _ => None,
        })
        .collect();
    assert_eq!(results[0].text, "hello Ann");
    assert_eq!(results[0].detail.as_ref().unwrap().value(), json!({ "ok": true }));
    assert!(results[1].text.starts_with('0'), "commands cannot see the token");
    assert_eq!((results[2].text.as_str(), &results[2].call_id), ("Which?\nB", &call));
    assert!(heads.lock().iter().all(|head| head.contains("authorization: bearer very-secret")));

    // Pi would go on with the steered message after an abort.
    let slow = json!([[{ "text": "thinking " }, { "pause": 5000 }, { "text": "never" }]]);
    pi.send(prompt("p2", &say(slow.clone()))).await.unwrap();
    events
        .until(SOON, |event| {
            matches!(event, Event::Item(item)
        if matches!(&item.body, Body::Assistant { text, .. } if text.starts_with("thinking")))
        })
        .await;
    pi.steer(prompt("p3", &say(slow))).await.unwrap();
    pi.interrupt().await.unwrap();
    let end = events.until(Duration::from_secs(4), ended).await;
    assert!(matches!(end, Event::TurnEnded { outcome: Outcome::Interrupted }));

    // One that arrives in time is part of the same turn.
    let slow = json!([[{ "text": "a " }, { "pause": 700 }, { "text": "b" }]]);
    let from = events.seen.len();
    pi.send(prompt("p4", &say(slow))).await.unwrap();
    events.until(SOON, |event| matches!(event, Event::TurnStarted { .. })).await;
    pi.steer(prompt("p5", "and you?")).await.unwrap();
    events.until(SOON, ended).await;
    let seen: Vec<_> = events.seen[from..]
        .iter()
        .filter_map(|event| match event {
            Event::PromptSeen { prompt, .. } => Some(prompt.as_ref()),
            _ => None,
        })
        .collect();
    assert_eq!(seen, ["p4", "p5"]);
    pi.close().await;
}

#[tokio::test]
#[ignore = "needs pi"]
async fn offline_catalog_commands_and_one_answer() {
    let real = Real::new().await;
    let catalog = real.pi.catalog(false).await.unwrap();
    let ids: Vec<_> = catalog.models.iter().map(|model| model.id.as_str()).collect();
    assert_eq!(ids, ["fake/small", "fake/think"]);
    assert_eq!(catalog.default_model.as_deref(), Some("fake/small"));
    let skill = real.work.path().join(".agents/skills/hop");
    std::fs::create_dir_all(&skill).unwrap();
    std::fs::create_dir(real.home.path().join("prompts")).unwrap();
    std::fs::write(real.home.path().join("prompts/fix.md"), "---\ndescription: Fix\n---\nx")
        .unwrap();
    let commands = real.pi.commands(real.work.path().to_owned()).await.unwrap();
    let names: Vec<_> =
        commands.iter().map(|command| (command.name.as_str(), command.kind)).collect();
    assert!(
        names.contains(&("compact", "builtin")) && names.contains(&("fix", "command")),
        "{names:?}"
    );
    let ask = |prompt: String| OneShot {
        prompt,
        cwd: real.work.path().to_owned(),
        model: None,
        limit: SOON,
    };
    assert_eq!(real.pi.complete(ask("Say OK".into())).await.unwrap(), "OK");
    let failing = say(json!([[{ "status": 401 }]]));
    assert!(real.pi.complete(ask(failing)).await.unwrap_err().message().contains("Down"));
    assert!(!real.home.path().join("sessions").exists(), "nothing was saved");
}

/// The time to the first word in a home folder Pi has never seen, right after it
/// listed its models. Pi writes a newer list a moment after it has answered. When
/// it ends in the middle it leaves the lock, and the next Pi waits 30 s for that.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs pi"]
async fn offline_cold_starts_do_not_wait_for_a_lock() {
    const STARTS: usize = 20;
    const AT_ONCE: usize = 10;
    async fn first_word() -> Duration {
        let home = testkit::folder().unwrap();
        let url = model::serve(home.path()).await;
        model::add_own_server(home.path(), &url);
        let own = ["PI_CODING_AGENT_DIR", "HOME", "USERPROFILE"]
            .map(|name| (name.into(), home.path().into()));
        let environment = Environment::from_vars(std::env::vars_os().chain(own));
        let pi = Pi::new(Environments::fixed(environment), &base::Life::new());
        let catalog = pi.catalog(false).await.unwrap();
        assert_eq!(catalog.default_model.as_deref(), Some("fake/small"));
        let began = std::time::Instant::now();
        let (events, mut recorder) = Recorder::new();
        let conversation = pi.start(launch(home.path()), events).await.unwrap();
        conversation.send(prompt("p1", "Say OK")).await.unwrap();
        let word = |event: &Event| matches!(event, Event::Item(item) if matches!(item.body, Body::Assistant { .. }));
        recorder.until(Duration::from_secs(60), word).await;
        let took = began.elapsed();
        conversation.close().await;
        pi.shutdown().await;
        took
    }
    let lane = |_| {
        tokio::spawn(async {
            let mut times = vec![];
            for _ in 0..STARTS / AT_ONCE {
                times.push(first_word().await);
            }
            times
        })
    };
    let mut times = vec![];
    for lane in (0..AT_ONCE).map(lane).collect::<Vec<_>>() {
        times.extend(lane.await.unwrap());
    }
    times.sort();
    let stalls = times.iter().filter(|took| **took > Duration::from_secs(10)).count();
    println!("{stalls} of {STARTS} cold starts stalled: {times:.1?}");
    assert_eq!(stalls, 0);
}

#[tokio::test]
#[ignore = "needs pi"]
async fn offline_models_of_an_own_server_are_found() {
    let real = Real::new().await;
    let url = model::serve(real.home.path()).await;
    model::add_own_server(real.home.path(), &url);
    let own =
        |catalog: &harness::Catalog| catalog.models.iter().any(|model| model.id == "llama.cpp/own");
    // Pi answers with what it knew before. It asks the server right after that.
    assert!(!own(&real.pi.catalog(false).await.unwrap()));
    let found = async {
        while !own(&real.pi.catalog(true).await.unwrap()) {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    tokio::time::timeout(SOON, found).await.unwrap();
}

/// Two short prompts in a throwaway folder. `PI_LIVE_MODEL` picks the model when
/// the default one is not usable.
#[tokio::test]
#[ignore = "uses the subscription"]
async fn live_a_conversation_and_its_history() {
    let work = testkit::folder().unwrap();
    let cwd = work.path();
    let pi = Pi::new(Environments::new(), &base::Life::new());
    let catalog = pi.catalog(false).await.unwrap();
    let ids: Vec<_> = catalog.models.iter().map(|model| model.id.as_str()).collect();
    println!("{ids:?}, {:?}", catalog.unavailable);
    let model = std::env::var("PI_LIVE_MODEL").ok();
    let shot = OneShot {
        prompt: "Reply with exactly: OK".into(),
        cwd: cwd.to_owned(),
        model: model.clone(),
        limit: Duration::from_secs(60),
    };
    println!("one answer: {:?}", pi.complete(shot).await);
    let (sender, mut events) = Recorder::new();
    let mut launch = launch(cwd);
    launch.selection.model = model;
    let conversation = pi.start(launch, sender).await.unwrap();
    conversation.send(prompt("p1", "Reply with exactly: OK")).await.unwrap();
    let end = events.until(Duration::from_secs(90), ended).await;
    println!("turn: {end:?}");
    conversation.close().await;
    let saved = bound(&events.seen, cwd);
    let timeline = pi.history(saved.clone(), None).await.unwrap();
    let live: Vec<_> = held(&events.seen).into_iter().map(comparable).collect();
    let read: Vec<_> = timeline.items.iter().map(|i| comparable(i.as_ref().clone())).collect();
    println!("{} items", read.len());
    // Only what this test created.
    let file = saved.state.unwrap().value()["file"].as_str().unwrap().to_owned();
    let _ = std::fs::remove_file(&file);
    let _ = std::fs::remove_dir(Path::new(&file).parent().unwrap());
    assert_eq!(live, read);
}
