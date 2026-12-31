//! The installed `agy`. Ignored by default because it has to be there.
//!
//! `offline_*` tests use a local model and a home of their own: no account, no
//! cost. `live_*` tests use the person's own sign-in.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use antigravity::Antigravity;
use base::Life;
use harness::{
    Answer, AskKind, Body, Conversation, Cut, Decision, Event, Fork, Harness, Item, Launch, Mcp,
    OneShot, Outcome, Prompt, PromptImage, Saved, WorkKind, WorkStatus, testing::Recorder,
};
use proc::Environments;
use serde_json::{Value, json};
use std::{path::PathBuf, sync::Arc, time::Duration};
use support::{bound, ended, environment, held, launch, model, prompt, started};
use tokio::io::AsyncWriteExt;

const SOON: Duration = Duration::from_secs(30);

struct Real {
    home: tempfile::TempDir,
    work: tempfile::TempDir,
    agy: Antigravity,
    asked: model::Asked,
}

impl Real {
    async fn new() -> Self {
        let home = testkit::folder().unwrap();
        let (own, asked) = model::serve(home.path()).await;
        let agy = Antigravity::new(environment(home.path(), &own), &Life::new());
        Self { home, work: testkit::folder().unwrap(), agy, asked }
    }
    async fn open(&self, launch: Launch) -> (Arc<dyn Conversation>, Recorder) {
        let (events, recorder) = Recorder::new();
        (self.agy.start(launch, events).await.unwrap(), recorder)
    }
    fn conversations(&self) -> Vec<PathBuf> {
        let folder = self.home.path().join(".gemini/antigravity-cli/conversations");
        std::fs::read_dir(folder).into_iter().flatten().map(|entry| entry.unwrap().path()).collect()
    }
    async fn assert_saved_as_streamed(&self, saved: Saved, events: &Recorder) -> Vec<Item> {
        let timeline = self.agy.history(saved, None).await.unwrap();
        let read: Vec<_> = timeline.items.iter().map(|item| item.as_ref().clone()).collect();
        assert_eq!(held(&events.seen), read);
        read
    }
}

fn say(replies: Value) -> String {
    format!("SAY:{replies}:END")
}
fn outcome(event: &Event) -> &Outcome {
    let Event::TurnEnded { outcome } = event else { panic!("{event:?}") };
    outcome
}
fn asked(event: &Event) -> bool {
    matches!(event, Event::Asked(_))
}
fn shows(text: &'static str) -> impl Fn(&Event) -> bool {
    move |event| match event {
        Event::Item(item) => {
            matches!(&item.body, Body::Assistant { text: shown, .. } if shown.contains(text))
        }
        _ => false,
    }
}
fn run(command: &str, more: Value) -> Value {
    let mut arguments =
        json!({ "CommandLine": command, "WaitMsBeforeAsync": 5000, "toolSummary": "Run" });
    arguments.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    json!({ "call": ["run_command", arguments] })
}
async fn approve(agy: &Arc<dyn Conversation>, events: &mut Recorder) -> Option<Arc<str>> {
    let Event::Asked(ask) = events.until(SOON, asked).await else { panic!() };
    let (id, agent) = (ask.id.clone(), ask.agent_id.clone());
    agy.decide(id, Decision::Approve { always: false }).await.unwrap();
    agent
}

/// Serves one tool over MCP and records the headers it was given.
async fn tools() -> (Mcp, Arc<parking_lot::Mutex<Vec<String>>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    let seen = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let heads = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let heads = heads.clone();
            tokio::spawn(async move {
                let Some((head, body)) = Box::pin(model::request(&mut stream)).await else {
                    return;
                };
                // Current clients also ask for OAuth discovery metadata on
                // separate URLs. Serve only the authenticated MCP endpoint.
                if !head.starts_with("post /mcp ") {
                    let _ = stream
                        .write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n")
                        .await;
                    return;
                }
                let authenticated = head.contains("authorization: bearer very-secret");
                heads.lock().push(head);
                if !authenticated {
                    let _ = stream
                        .write_all(b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n")
                        .await;
                    return;
                }
                let schema =
                    json!({ "type": "object", "properties": { "who": { "type": "string" } } });
                let version = &body["params"]["protocolVersion"];
                let result = match body["method"].as_str().unwrap_or_default() {
                    "initialize" => {
                        json!({ "protocolVersion": version, "capabilities": { "tools": {} },
                                            "serverInfo": { "name": "e", "version": "1" } })
                    }
                    "tools/list" => json!({ "tools": [{ "name": "greet", "description": "Greets",
                                                        "inputSchema": schema }] }),
                    "tools/call" => json!({ "content": [{ "type": "text", "text": "hello Ann" }] }),
                    _ => Value::Null,
                };
                let status = if body["id"].is_null() { "202 Accepted" } else { "200 OK" };
                let reply =
                    json!({ "jsonrpc": "2.0", "id": body["id"], "result": result }).to_string();
                let reply = if body["id"].is_null() { String::new() } else { reply };
                let head =
                    format!("content-type: application/json\r\ncontent-length: {}", reply.len());
                let reply =
                    format!("HTTP/1.1 {status}\r\n{head}\r\nconnection: close\r\n\r\n{reply}");
                let _ = stream.write_all(reply.as_bytes()).await;
            });
        }
    });
    (Mcp { url, token: "very-secret".into() }, seen)
}

#[tokio::test]
#[ignore = "needs agy"]
async fn offline_saved_items_equal_the_streamed_ones() {
    let real = Real::new().await;
    let cwd = real.work.path();
    let file = cwd.join("a.txt");
    let (mcp, heads) = tools().await;
    let instructions = Some("MARKER-OF-OURS".into());
    let (agy, mut events) =
        real.open(Launch { mcp: Some(mcp), instructions, ..launch(cwd) }).await;
    let write = json!({ "Path": file, "Content": "one\n" });
    let edit = json!({ "Path": file, "Target": "one", "Replacement": "two" });
    let greet = json!({ "ServerName": "elevenex", "ToolName": "greet", "Arguments": { "who": "Ann" } });
    let questions = json!([{ "question": "Which?", "options": ["A", "B"], "is_multi_select": false }]);
    let replies = json!([
        [{ "think": "Hm." }, { "text": "Let me " }, { "text": "write." }, { "call": ["write_file", write] }],
        // Nothing is said before these, so only the log tells their step.
        [{ "call": ["edit_file", edit] }, { "call": ["read_file", { "Path": file }] }],
        [{ "call": ["call_mcp_tool", greet] }],
        [run("exit 3", json!({}))],
        [{ "call": ["ask_question", { "questions": questions }] }],
        [{ "text": "Done." }],
    ]);
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    let image = PromptImage { mime: "image/png".into(), data: png.into() };
    let first = Prompt { id: "p1".into(), text: say(replies), images: vec![image] };
    agy.send(first).await.unwrap();
    // Whatever needs permission here gets it; the question gets an answer.
    loop {
        let event = events.until(SOON, |event| asked(event) || ended(event)).await;
        let Event::Asked(ask) = event else { break };
        let answer = match &ask.kind {
            AskKind::Permission { .. } => Decision::Approve { always: false },
            AskKind::Questions { questions, .. } => {
                assert_eq!(questions[0].choices[1].label, "B");
                let question = questions[0].id.clone();
                Decision::Answers(vec![Answer { question, values: vec!["B".into()] }])
            }
            other => panic!("{other:?}"),
        };
        assert!(ask.call_id.is_some(), "{ask:?}");
        agy.decide(ask.id.clone(), answer).await.unwrap();
    }
    assert_eq!(*outcome(events.seen.last().unwrap()), Outcome::Done);
    let failing = json!([[{ "status": 400, "message": "Not like this" }]]);
    let before = held(&events.seen).len();
    agy.send(prompt("p2", &say(failing))).await.unwrap();
    let Outcome::Failed { message } = outcome(events.until(SOON, ended).await).clone() else {
        panic!()
    };
    assert!(message.contains("Not like this"), "{message}");
    agy.close().await;

    let saved = bound(&events.seen, cwd);
    // The CLI does not log failures, so the last item exists only live.
    let mut live = held(&events.seen);
    assert_eq!(live.len(), before + 2);
    assert!(matches!(live.pop().unwrap().body, Body::Error { .. }));
    let timeline = real.agy.history(saved.clone(), None).await.unwrap();
    let read: Vec<_> = timeline.items.iter().map(|item| item.as_ref().clone()).collect();
    assert_eq!(live, read);
    let results: Vec<_> = read
        .iter()
        .filter_map(|item| match &item.body {
            Body::Result(result) => Some((result.failed, result.text.as_str())),
            _ => None,
        })
        .collect();
    assert_eq!(results.len(), 6, "{results:#?}");
    assert!(results[2].1.contains("two"), "read after the edit");
    assert_eq!(results[3], (false, "hello Ann"));
    assert!(results[4].0, "a failing command");
    assert!(results[5].1.contains('B'));
    assert!(!heads.lock().is_empty());
    assert!(heads.lock().iter().all(|head| head.contains("authorization: bearer very-secret")));
    let prompts = real.asked.lock().iter().map(Value::to_string).collect::<Vec<_>>();
    assert!(prompts.iter().any(|request| request.contains("MARKER-OF-OURS")));
    let image = real.agy.image(saved, read[0].id.clone(), 0).await.unwrap();
    assert!(image.starts_with(b"\x89PNG"));
}

#[tokio::test]
#[ignore = "needs agy"]
async fn offline_steers_stops_and_resumes() {
    let real = Real::new().await;
    let cwd = real.work.path();
    let (agy, mut events) = real.open(launch(cwd)).await;
    let slow = json!([[{ "text": "first " }, { "pause": 1500 }, { "text": "end" }]]);
    agy.send(prompt("p1", &say(slow))).await.unwrap();
    events.until(SOON, shows("first")).await;
    agy.steer(prompt("p2", "and this")).await.unwrap();
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Done);
    let seen: Vec<_> = events
        .seen
        .iter()
        .filter_map(|event| match event {
            Event::PromptSeen { prompt, .. } => Some(prompt.to_string()),
            _ => None,
        })
        .collect();
    assert_eq!(seen, ["p1", "p2"]);
    assert_eq!(events.seen.iter().filter(|event| started(event)).count(), 1);

    let long = json!([[{ "text": "slowly " }, { "pause": 9000 }, { "text": "never" }]]);
    agy.send(prompt("p3", &say(long))).await.unwrap();
    events.until(SOON, shows("slowly")).await;
    let time = std::time::Instant::now();
    agy.interrupt().await.unwrap();
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Interrupted);
    assert!(time.elapsed() < Duration::from_secs(3));
    agy.close().await;
    let saved = bound(&events.seen, cwd);
    let read = real.assert_saved_as_streamed(saved.clone(), &events).await;

    // In a new process, with what was said before.
    real.agy.shutdown().await;
    let (own, asked) = model::serve(real.home.path()).await;
    let next = Antigravity::new(environment(real.home.path(), &own), &Life::new());
    let (sender, mut events) = Recorder::new();
    let resumed = Launch { saved: Some(saved.clone()), ..launch(cwd) };
    let agy = next.start(resumed, sender).await.unwrap();
    agy.send(prompt("p4", "still there?")).await.unwrap();
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Done);
    let known = asked.lock().iter().any(|request| request.to_string().contains("and this"));
    assert!(known, "the model was told the earlier messages");
    agy.close().await;
    let after = next.history(saved, None).await.unwrap();
    assert!(after.items.len() > read.len());
    assert!(held(&events.seen).iter().all(|item| after.items.iter().any(|i| i.as_ref() == item)));
    next.shutdown().await;
}

#[tokio::test]
#[ignore = "needs agy"]
async fn offline_edits_an_earlier_prompt() {
    let real = Real::new().await;
    let cwd = real.work.path();
    let (agy, mut events) = real.open(launch(cwd)).await;
    for text in ["ALPHA", "BRAVO", "CHARLIE"] {
        agy.send(prompt(text, text)).await.unwrap();
        events.until(SOON, ended).await;
    }
    agy.close().await;
    let from = bound(&events.seen, cwd);
    let timeline = real.agy.history(from.clone(), None).await.unwrap();
    let texts = |timeline: &harness::Timeline| -> Vec<String> {
        let text = |item: &Arc<Item>| match &item.body {
            Body::User(message) => Some(message.text.clone()),
            _ => None,
        };
        timeline.items.iter().filter_map(text).collect()
    };
    let user = |timeline: &harness::Timeline, index: usize| {
        let users = timeline.items.iter().filter(|item| item.starts_turn());
        users.map(|item| item.id.clone()).nth(index).unwrap()
    };
    let edit = async |from: Saved, cut: Cut, text: &str| {
        let copy = real.agy.fork(Fork { from, cut, cwd: cwd.to_owned() }).await.unwrap();
        let (agy, mut events) =
            real.open(Launch { saved: Some(copy.clone()), ..launch(cwd) }).await;
        agy.send(prompt("p", text)).await.unwrap();
        assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Done);
        agy.close().await;
        let told = real.asked.lock().iter().rev().map(Value::to_string)
            .find(|request| request.contains(text) && !request.contains("<message>")).unwrap();
        (copy, told)
    };
    let (copy, told) = edit(from.clone(), Cut::Before(user(&timeline, 1)), "DELTA").await;
    assert!(told.contains("ALPHA") && !told.contains("BRAVO") && !told.contains("CHARLIE"));
    let copied = real.agy.history(copy.clone(), None).await.unwrap();
    assert_eq!(texts(&copied), ["ALPHA", "DELTA"]);
    assert_eq!(copied.items[..2], timeline.items[..2], "the same items");
    // A copy of the copy, cut inside what it inherited and after it.
    let (again, told) = edit(copy.clone(), Cut::Before(user(&copied, 1)), "ECHO").await;
    assert!(told.contains("ALPHA") && !told.contains("DELTA"));
    assert_eq!(texts(&real.agy.history(again, None).await.unwrap()), ["ALPHA", "ECHO"]);
    let (whole, told) = edit(copy, Cut::End, "FOXTROT").await;
    assert!(told.contains("DELTA"));
    assert_eq!(texts(&real.agy.history(whole, None).await.unwrap()), ["ALPHA", "DELTA", "FOXTROT"]);
    let (first, told) = edit(from.clone(), Cut::Before(user(&timeline, 0)), "GOLF").await;
    assert!(!told.contains("ALPHA"));
    assert_eq!(texts(&real.agy.history(first, None).await.unwrap()), ["GOLF"]);
    assert_eq!(texts(&real.agy.history(from, None).await.unwrap()), ["ALPHA", "BRAVO", "CHARLIE"]);
    real.agy.shutdown().await;
}

#[tokio::test]
#[ignore = "needs agy"]
async fn offline_subagents_and_background_commands() {
    let real = Real::new().await;
    let cwd = real.work.path();
    let (agy, mut events) = real.open(launch(cwd)).await;
    let kid = json!({ "TypeName": "self", "Role": "Helper", "Prompt": "KID" });
    let replies = json!([[{ "call": ["invoke_subagent", kid] }], [{ "text": "Launched." }]]);
    agy.send(prompt("p1", &say(replies))).await.unwrap();
    let agent = approve(&agy, &mut events).await;
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Done);
    let work: Vec<_> = events
        .seen
        .iter()
        .filter_map(|event| match event {
            Event::Work(work) => Some(work.clone()),
            _ => None,
        })
        .collect();
    let WorkKind::Agent { agent_id, name, .. } = &work[0][0].kind else { panic!("{work:?}") };
    assert_eq!((name.as_deref(), Some(agent_id)), (Some("Helper"), agent.as_ref()));
    assert_eq!(work.last(), Some(&vec![]));
    let saved = bound(&events.seen, cwd);
    let page = real.agy.agent(saved.clone(), agent_id.clone(), None).await.unwrap();
    assert_eq!((page.prompt.as_str(), page.status), ("KID", WorkStatus::Completed));
    assert!(page.items.len() >= 4, "{:#?}", page.items);

    // A server keeps running, and its end wakes the agent.
    let wait = if cfg!(windows) { "ping -n 4 127.0.0.1" } else { "sleep 3" };
    let more = json!({ "IsDaemon": true, "WaitMsBeforeAsync": 200 });
    let replies = json!([[run(wait, more)], [{ "text": "It is up." }]]);
    agy.send(prompt("p2", &say(replies))).await.unwrap();
    approve(&agy, &mut events).await;
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Done);
    let running = events.seen.iter().rev().find_map(|event| match event {
        Event::Work(work) => Some(work.clone()),
        _ => None,
    });
    assert!(running.is_some_and(|work| work.len() == 1 && work[0].background));
    let woken = events.until(SOON, started).await;
    assert!(matches!(woken, Event::TurnStarted { prompt: None }));
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Done);
    agy.close().await;
    real.assert_saved_as_streamed(saved, &events).await;
    real.agy.shutdown().await;
}

#[tokio::test]
#[ignore = "needs agy"]
async fn offline_catalog_commands_and_one_answer_leave_nothing() {
    let real = Real::new().await;
    let catalog = real.agy.catalog(false).await.unwrap();
    println!("{:#?}", catalog);
    assert_eq!(catalog.unavailable, None);
    let default = catalog.default_model.clone().unwrap();
    let chosen = catalog.models.iter().find(|model| model.id == default).unwrap();
    assert!(chosen.efforts.as_ref().unwrap().contains(catalog.default_effort.as_ref().unwrap()));
    let commands = real.agy.commands(real.work.path().to_owned()).await.unwrap();
    assert!(commands.iter().any(|command| command.name == "compact"));
    let shot = OneShot {
        prompt: "Say OK".into(),
        cwd: real.work.path().to_owned(),
        model: None,
        limit: SOON,
    };
    assert_eq!(real.agy.complete(shot).await.unwrap(), "OK");
    assert!(!real.conversations().is_empty());
    real.agy.shutdown().await;
    assert_eq!(real.conversations(), Vec::<PathBuf>::new());
}

/// At most one short prompt, in a throwaway folder.
#[tokio::test]
#[ignore = "uses the subscription"]
async fn live_a_conversation() {
    let work = testkit::folder().unwrap();
    let agy = Antigravity::new(Environments::new(), &Life::new());
    let catalog = agy.catalog(false).await.unwrap();
    let ids: Vec<_> = catalog.models.iter().map(|model| model.id.as_str()).collect();
    println!("{ids:?}, {:?}", catalog.unavailable);
    if catalog.unavailable.is_some() {
        return;
    }
    let (sender, mut events) = Recorder::new();
    let conversation = agy.start(launch(work.path()), sender).await.unwrap();
    let sent = conversation.send(prompt("p1", "Reply with exactly: OK")).await;
    println!("sent: {sent:?}");
    if sent.is_ok() {
        let end = events.until(Duration::from_secs(120), ended).await;
        println!("turn: {end:?}");
    }
    conversation.close().await;
    let saved = bound(&events.seen, work.path());
    println!("conversation {}", saved.native_id);
    let timeline = agy.history(saved, None).await.unwrap();
    println!("{} saved items, {} live", timeline.items.len(), held(&events.seen).len());
    agy.shutdown().await;
}
