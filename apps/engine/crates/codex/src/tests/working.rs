//! Subagents and commands that run beside the conversation.

use super::fake::*;
use base::Life;
use harness::{Body, Decision, Event, Harness, Work, WorkKind, WorkStatus};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::sync::Arc;

fn command(id: &str, process: &str, status: &str) -> Value {
    let ended = status != "inProgress";
    json!({ "type": "commandExecution", "id": id, "command": "npm run dev", "cwd": "/w",
        "processId": process, "status": status, "startedAtMs": 12_000,
        "completedAtMs": ended.then_some(30_000), "exitCode": ended.then_some(1),
        "aggregatedOutput": ended.then_some("bye") })
}
/// Codex's own list of terminals, for the test to change.
fn terminals(fake: &Fake) -> Arc<Mutex<Vec<(&'static str, &'static str)>>> {
    let list = Arc::new(Mutex::new(Vec::new()));
    let shared = list.clone();
    fake.on("thread/backgroundTerminals/list", move |_| {
        let data: Vec<Value> = shared
            .lock()
            .iter()
            .map(|(item, process)| {
                json!({ "itemId": item, "processId": process, "command": "npm run dev" })
            })
            .collect();
        vec![Do::Reply(json!({ "data": data, "nextCursor": null }))]
    });
    let shared = list.clone();
    fake.on("thread/backgroundTerminals/terminate", move |params| {
        shared.lock().retain(|(_, process)| *process != params["processId"]);
        vec![Do::Reply(json!({ "terminated": true }))]
    });
    list
}
async fn work(talk: &mut Talk, wanted: impl Fn(&[Work]) -> bool) -> Vec<Work> {
    match talk.until(|event| matches!(event, Event::Work(work) if wanted(work))).await {
        Event::Work(work) => work.clone(),
        _ => unreachable!(),
    }
}

#[tokio::test]
async fn a_command_that_outlives_its_turn_is_listed_until_it_ends() {
    let (life, fake) = (Life::new(), Fake::default());
    let codex = fake.codex(&life);
    let list = terminals(&fake);
    let mut talk = Talk::start(&codex, launch()).await;
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    talk.turn_starts().await;
    fake.item("item/started", "t1", "turn1", command("c", "77", "inProgress"));

    list.lock().push(("c", "77"));
    fake.end("t1", "turn1", "completed");
    talk.turn_ends().await;
    let running = work(&mut talk, |work| work.len() == 1).await;
    assert_eq!(
        (&*running[0].title, running[0].call_id.as_deref()),
        ("npm run dev", Some("turn1/c"))
    );

    // Codex saves a command once it ends. Until then we say that it runs.
    let turn = |items: Value| {
        json!({ "id": "turn1", "status": "completed", "startedAt": 10, "completedAt": 20,
            "items": items })
    };
    let before = turn(json!([]));
    fake.on("thread/turns/list", move |_| {
        vec![Do::Reply(json!({ "data": [before], "nextCursor": null }))]
    });
    let first = codex.history(saved("t1"), None).await.unwrap();
    assert_eq!(first.items.iter().map(|item| &*item.id).collect::<Vec<_>>(), ["turn1/c"]);

    let id = running[0].id.clone();
    talk.conversation.stop_work(id.clone()).await.unwrap();
    work(&mut talk, <[Work]>::is_empty).await;
    assert!(talk.conversation.stop_work(id).await.is_err(), "it is gone");
    fake.item("item/completed", "t1", "turn1", command("c", "77", "failed"));
    talk.until(|event| {
        matches!(event, Event::Item(item) if matches!(&item.body,
        Body::Result(result) if result.text == "bye"))
    })
    .await;
    let after = turn(json!([command("c", "77", "failed")]));
    fake.on("thread/turns/list", move |_| {
        vec![Do::Reply(json!({ "data": [after], "nextCursor": null }))]
    });
    let second = codex.history(saved("t1"), Some(first.clone())).await.unwrap();
    let ids: Vec<_> = second.items.iter().map(|item| &*item.id).collect();
    assert_eq!(ids, ["turn1/c", "turn1/c/result"]);
    assert_eq!(second.epoch, first.epoch, "added at the end, nothing moved");
}

#[tokio::test]
async fn stopping_ends_what_the_turn_waits_for_and_nothing_else() {
    let (life, fake) = (Life::new(), Fake::default());
    let list = terminals(&fake);
    let mut talk = Talk::start(&fake.codex(&life), launch()).await;
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    talk.turn_starts().await;
    fake.item("item/started", "t1", "turn1", command("server", "1", "inProgress"));
    list.lock().push(("server", "1"));
    // The model answered while it ran: it was left running on purpose.
    let usage = json!({ "total": { "totalTokens": 9 }, "last": { "totalTokens": 5 },
        "modelContextWindow": 100 });
    let usage = json!({ "threadId": "t1", "turnId": "turn1", "tokenUsage": usage });
    fake.say("thread/tokenUsage/updated", usage);
    work(&mut talk, |work| work.len() == 1).await;
    fake.item("item/started", "t1", "turn1", command("build", "2", "inProgress"));
    list.lock().push(("build", "2"));
    talk.until(|event| matches!(event, Event::Item(item) if &*item.id == "turn1/build")).await;

    talk.conversation.interrupt().await.unwrap();
    let ended: Vec<_> = fake.seen("thread/backgroundTerminals/terminate");
    assert_eq!(ended.len(), 1);
    assert_eq!(ended[0]["processId"], "2");
    talk.turn_ends().await;
    talk.conversation.interrupt().await.unwrap();
    assert_eq!(fake.seen("turn/interrupt").len(), 1, "there is nothing left to stop");
}

#[tokio::test]
async fn subagents_work_ask_and_stop() {
    let (life, fake) = (Life::new(), Fake::default());
    fake.on("thread/read", |params| {
        let mut thread = about(params["threadId"].as_str().unwrap());
        thread["agentNickname"] = "Ada".into();
        thread["agentRole"] = "tester".into();
        vec![Do::Reply(json!({ "thread": thread }))]
    });
    let mut talk = Talk::start(&fake.codex(&life), launch()).await;
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    talk.turn_starts().await;
    let news = |id: &str, kind: &str, agent: &str| {
        json!({ "type": "subAgentActivity", "id": id, "kind": kind, "model": "m",
            "agentThreadId": agent, "agentPath": format!("/root/{agent}") })
    };
    let begin = |thread: &str, turn: &str| {
        let turn = json!({ "id": turn, "items": [], "status": "inProgress" });
        fake.say("turn/started", json!({ "threadId": thread, "turn": turn }));
    };
    for event in ["item/started", "item/completed"] {
        fake.item(event, "t1", "turn1", news("s1", "started", "run_tests"));
    }
    begin("run_tests", "c1");
    // An agent can have agents. Its parent's conversation shows them all.
    fake.item("item/started", "run_tests", "c1", news("s2", "started", "helper"));
    begin("helper", "h1");
    let named = |one: &Work| {
        matches!(&one.kind,
        WorkKind::Agent { name: Some(name), .. } if name == "Ada")
    };
    let busy = work(&mut talk, |work| {
        work.len() == 2 && work.iter().all(|one| named(one) && one.status == WorkStatus::Running)
    });
    assert_eq!(busy.await[0].title, "Run tests");

    let request = json!({ "threadId": "helper", "turnId": "h1", "itemId": "x", "command": "ls" });
    fake.ask(3, "item/commandExecution/requestApproval", request);
    let Event::Asked(ask) = talk.until(|event| matches!(event, Event::Asked(_))).await else {
        panic!()
    };
    assert_eq!(ask.agent_id.as_deref(), Some("helper"));
    let id = ask.id.clone();
    let reason = Some("no".to_owned());
    talk.conversation.decide(id, Decision::Deny { reason }).await.unwrap();
    assert!(fake.seen("turn/steer").is_empty(), "the main agent did not ask");

    talk.conversation.stop_work("agent:run_tests".into()).await.unwrap();
    let stopped: Vec<_> =
        fake.seen("turn/interrupt").iter().map(|params| params["turnId"].clone()).collect();
    assert_eq!(stopped, ["c1", "h1"], "with everything it started");
    work(&mut talk, <[Work]>::is_empty).await;
    assert!(talk.ids().iter().all(|id| id.starts_with("turn1/s1")), "{:?}", talk.ids());

    for event in ["item/started", "item/completed"] {
        fake.item(event, "t1", "turn1", news("s3", "completed", "run_tests"));
    }
    talk.until(|event| matches!(event, Event::Item(item) if &*item.id == "turn1/s3")).await;
    let call = talk.until(|event| matches!(event, Event::Item(_))).await;
    assert!(matches!(call, Event::Item(item) if matches!(&item.body, Body::Call(call)
        if call.agent.as_ref().unwrap().status == Some(WorkStatus::Completed))));
}

#[tokio::test]
async fn losing_background_work_is_not_a_clean_end() {
    let (life, fake) = (Life::new(), Fake::default());
    let list = terminals(&fake);
    let mut talk = Talk::start(&fake.codex(&life), launch()).await;
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    talk.turn_starts().await;
    fake.item("item/started", "t1", "turn1", command("c", "77", "inProgress"));
    list.lock().push(("c", "77"));
    fake.end("t1", "turn1", "completed");
    work(&mut talk, |work| work.len() == 1).await;
    fake.on("skills/list", |_| vec![Do::Crash]);
    let _ = talk.conversation.send(prompt("p2", "/x")).await;
    let closed = talk.until(|event| matches!(event, Event::Closed(_))).await;
    assert!(matches!(closed, Event::Closed(Err(_))));
}
