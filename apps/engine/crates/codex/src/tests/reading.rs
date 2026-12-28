//! Saved history, forks, pictures and one-off answers.

use super::fake::*;
use base::Life;
use harness::{Body, Cut, Fork, Harness, OneShot, Timeline, WorkStatus};
use serde_json::{Value, json};
use std::{path::Path, sync::Arc, time::Duration};

/// A turn that ran from second `at` to second `at + 5`.
fn turn(id: &str, at: i64, items: Value) -> Value {
    json!({ "id": id, "status": "completed", "startedAt": at, "completedAt": at + 5,
        "items": items })
}
fn user(id: &str, at: i64) -> Value {
    json!({ "type": "userMessage", "id": id, "content": [{ "type": "text", "text": id }],
        "startedAtMs": at, "completedAtMs": at })
}
fn command(id: &str, from: i64, to: i64) -> Value {
    json!({ "type": "commandExecution", "id": id, "command": id, "status": "completed",
        "exitCode": 0, "startedAtMs": from, "completedAtMs": to })
}
fn ids(timeline: &Timeline) -> Vec<&str> {
    timeline.items.iter().map(|item| &*item.id).collect()
}
/// Serve these turns the way Codex does: newest first, in pages.
fn serve(fake: &Fake, turns: Vec<Value>) {
    fake.on("thread/turns/list", move |params| {
        let skip: usize = params["cursor"].as_str().map_or(0, |cursor| cursor.parse().unwrap());
        let limit = params["limit"].as_u64().unwrap() as usize;
        let data: Vec<_> = turns.iter().rev().skip(skip).take(limit).cloned().collect();
        let next = skip + data.len();
        let next = (next < turns.len()).then(|| next.to_string());
        vec![Do::Reply(json!({ "data": data, "nextCursor": next }))]
    });
}
/// Have Codex name this file as the conversation's own.
fn stored_in(fake: &Fake, path: &Path) {
    let path = path.to_owned();
    fake.on("thread/read", move |params| {
        let mut thread = about(params["threadId"].as_str().unwrap());
        thread["path"] = path.to_str().into();
        vec![Do::Reply(json!({ "thread": thread }))]
    });
}
/// Change a file in a way that lies safely in the past.
fn write(path: &Path, text: &str) {
    std::fs::write(path, text).unwrap();
    let file = std::fs::File::options().write(true).open(path).unwrap();
    let then = std::time::SystemTime::now() - Duration::from_secs(60 - text.len() as u64);
    file.set_modified(then).unwrap();
}

#[tokio::test]
async fn reads_only_what_is_new_and_nothing_when_nothing_is() {
    let (life, fake) = (Life::new(), Fake::default());
    let codex = fake.codex_with_idle(&life, Duration::from_millis(10));
    let dir = testkit::folder().unwrap();
    let file = dir.path().join("rollout.jsonl");
    write(&file, "1");
    stored_in(&fake, &file);
    let mut turns: Vec<Value> =
        (0..50).map(|n| turn(&format!("t{n}"), n * 10, json!([user("u", n * 10_000)]))).collect();
    serve(&fake, turns.clone());
    let first = codex.history(saved("s"), None).await.unwrap();
    assert_eq!((first.items.len(), &*first.items[0].id), (50, "t0/u"));

    // The process has left by now, and is not started for this.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let again = codex.history(saved("s"), Some(first.clone())).await.unwrap();
    assert!(Arc::ptr_eq(&first, &again));
    assert_eq!(fake.starts(), 1);

    fake.forget();
    write(&file, "12");
    turns.push(turn("t50", 500, json!([user("u", 500_000)])));
    serve(&fake, turns.clone());
    let grown = codex.history(saved("s"), Some(first.clone())).await.unwrap();
    assert_eq!((grown.items.len(), grown.epoch), (51, first.epoch));
    assert!(grown.revision > first.revision);
    assert!(Arc::ptr_eq(&grown.items[3], &first.items[3]), "older turns are not read again");
    let pages = fake.seen("thread/turns/list");
    assert_eq!((pages.len(), &pages[0]["limit"]), (1, &json!(2)));

    // Someone edited an earlier message elsewhere.
    write(&file, "123");
    turns.truncate(20);
    turns.push(turn("new", 600, json!([user("u", 600_000)])));
    serve(&fake, turns);
    let edited = codex.history(saved("s"), Some(grown.clone())).await.unwrap();
    assert_eq!((edited.items.len(), &*edited.items[20].id), (21, "new/u"));
    assert_ne!(edited.epoch, grown.epoch, "earlier positions are not valid any more");

    // Another thread that shares turn ids is still read as its own.
    serve(&fake, vec![turn("t0", 0, json!([user("other", 0)]))]);
    let fork = codex.history(saved("fork"), Some(edited.clone())).await.unwrap();
    assert_eq!(ids(&fork), ["t0/other"]);
    assert_ne!((fork.epoch, fork.revision), (edited.epoch, edited.revision));
}

#[tokio::test]
async fn shows_items_in_the_order_people_saw_them() {
    let (life, fake) = (Life::new(), Fake::default());
    // Saved by completion: the quick command first, the server last of all,
    // although it started first and outlived its turn.
    let items = json!([
        user("u", 1000),
        command("quick", 2000, 3000),
        command("slow", 1500, 4000),
        command("server", 1200, 25_000),
    ]);
    let old = json!([
        { "type": "agentMessage", "id": "a", "text": "A" },
        { "type": "agentMessage", "id": "b", "text": "B" },
    ]);
    let mut stopped = turn("t2", 20, json!([user("u", 20_000), user("v", 26_000)]));
    stopped["status"] = "interrupted".into();
    stopped["completedAt"] = 30.into();
    serve(&fake, vec![turn("t0", 0, old), turn("t1", 1, items), stopped]);
    let history = fake.codex(&life).history(saved("s"), None).await.unwrap();
    assert_eq!(
        ids(&history),
        [
            "t0/a", // no times: as saved
            "t0/b",
            "t1/u",
            "t1/server",
            "t1/slow",
            "t1/quick",
            "t1/quick/result",
            "t1/slow/result",
            "t2/u",
            "t1/server/result",
            "t2/v",
            "t2/stopped",
        ]
    );
    let editable: Vec<bool> = history
        .items
        .iter()
        .filter_map(|item| match &item.body {
            Body::User(message) => Some(message.editable && !message.steered),
            _ => None,
        })
        .collect();
    assert_eq!(editable, [true, true, false]);
}

#[tokio::test]
async fn an_unindexed_conversation_is_indexed_and_never_shown_as_empty() {
    let (life, fake) = (Life::new(), Fake::default());
    let codex = fake.codex(&life);
    fake.on("thread/read", |_| {
        let mut thread = about("s");
        thread["preview"] = "Hello".into();
        vec![Do::Reply(json!({ "thread": thread }))]
    });
    let resumed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let indexed = resumed.clone();
    fake.on("thread/turns/list", move |_| {
        let known = indexed.load(std::sync::atomic::Ordering::SeqCst);
        let data = if known { vec![turn("t", 1, json!([user("u", 1000)]))] } else { vec![] };
        vec![Do::Reply(json!({ "data": data, "nextCursor": null }))]
    });
    fake.on("thread/resume", |_| vec![Do::Fail(-32603, "disk")]);
    let failed = codex.history(saved("s"), None).await.unwrap_err();
    assert!(failed.has_code("history-unindexed"));
    fake.on("thread/resume", move |_| {
        resumed.store(true, std::sync::atomic::Ordering::SeqCst);
        vec![Do::Reply(opened("s"))]
    });
    assert_eq!(codex.history(saved("s"), None).await.unwrap().items.len(), 1);

    fake.on("thread/read", |_| vec![Do::Fail(-32600, "no rollout found for thread id s")]);
    assert!(codex.history(saved("s"), None).await.unwrap_err().has_code("missing-history"));
}

#[tokio::test]
async fn a_fork_is_checked_before_it_is_used() {
    let (life, fake) = (Life::new(), Fake::default());
    let codex = fake.codex(&life);
    let dir = testkit::folder().unwrap();
    let file = dir.path().join("copy.jsonl");
    write(&file, "1");
    let copy = move || {
        let mut thread = about("copy");
        thread["path"] = file.to_str().into();
        vec![Do::Reply(json!({ "thread": thread }))]
    };
    let forked = copy.clone();
    fake.on("thread/fork", move |_| forked());
    fake.on("thread/items/list", |params| {
        let entry = |item: Value| json!({ "turnId": params["turnId"], "item": item });
        let data = [
            entry(json!({ "type": "contextCompaction", "id": "z" })),
            entry(user("first", 1)),
            entry(user("steered", 2)),
        ];
        vec![Do::Reply(json!({ "data": data, "nextCursor": null }))]
    });
    // The original has three turns, the copy as many as it is asked to have.
    let keeps = Arc::new(std::sync::atomic::AtomicUsize::new(1));
    let kept = keeps.clone();
    fake.on("thread/turns/list", move |params| {
        let count = match params["threadId"].as_str() {
            Some("copy") => kept.load(std::sync::atomic::Ordering::SeqCst),
            _ => 3,
        };
        let limit = params["limit"].as_u64().unwrap() as usize;
        let turns = (0..count).rev().take(limit);
        let data: Vec<_> = turns.map(|n| turn(&format!("t{n}"), 1, json!([]))).collect();
        vec![Do::Reply(json!({ "data": data, "nextCursor": null }))]
    });
    let fork = |cut: Cut| codex.fork(Fork { from: saved("s"), cut, cwd: std::env::temp_dir() });
    let edited = fork(Cut::Before("t1/first".into())).await.unwrap();
    assert_eq!(edited.native_id, "copy");
    assert_eq!(fake.wait_for("thread/fork").await["beforeTurnId"], "t1");
    assert_eq!(fake.wait_for("thread/unsubscribe").await["threadId"], "copy");
    let joined = fork(Cut::Before("t1/steered".into())).await.unwrap_err();
    assert!(joined.has_code("not-editable"));

    let wrong = fork(Cut::After("t1/x".into())).await.unwrap_err();
    assert!(wrong.has_code("fork-incomplete"), "one turn is not two");
    assert_eq!(fake.wait_for("thread/delete").await["threadId"], "copy");
    keeps.store(2, std::sync::atomic::Ordering::SeqCst);
    fork(Cut::After("t1/x".into())).await.unwrap();
    assert_eq!(fake.wait_for("thread/fork").await["lastTurnId"], "t1");
}

#[tokio::test]
async fn an_agents_transcript_is_only_for_its_own_conversation() {
    let (life, fake) = (Life::new(), Fake::default());
    let codex = fake.codex(&life);
    // `fork` was forked from `root`, which started `kid`, which started `grandkid`.
    fake.on("thread/read", |params| {
        let id = params["threadId"].as_str().unwrap();
        let mut thread = about(id);
        thread["parentThreadId"] = match id {
            "kid" => "root".into(),
            "grandkid" => "kid".into(),
            _ => Value::Null,
        };
        thread["forkedFromId"] = if id == "fork" { "root".into() } else { Value::Null };
        thread["source"] =
            json!({ "subAgent": { "thread_spawn": { "agent_path": "/root/find_bugs" } } });
        vec![Do::Reply(json!({ "thread": thread }))]
    });
    fake.on("thread/items/list", |params| {
        let older = params["cursor"] == "2";
        let item = json!({ "type": "agentMessage", "id": if older { "old" } else { "new" },
            "text": "x" });
        let next = (!older).then_some("2");
        let data = [json!({ "turnId": "t", "item": item })];
        vec![Do::Reply(json!({ "data": data, "nextCursor": next }))]
    });
    fake.on("thread/turns/list", |_| {
        let mut turn = turn("t", 1, json!([]));
        turn["status"] = "interrupted".into();
        vec![Do::Reply(json!({ "data": [turn], "nextCursor": null }))]
    });
    let read = |of: &str, agent: &str, before: Option<&str>| {
        codex.agent(saved(of), agent.into(), before.map(str::to_owned))
    };
    let page = read("root", "grandkid", None).await.unwrap();
    assert_eq!((&*page.title, page.status), ("Find bugs", WorkStatus::Interrupted));
    let shown: Vec<_> = page.items.iter().map(|item| &*item.id).collect();
    assert_eq!(shown, ["t/new", "t/stopped"]);
    let older = read("root", "grandkid", page.before.as_deref()).await.unwrap();
    assert_eq!((older.items.len(), older.before), (1, None));
    read("fork", "kid", None).await.unwrap();
    assert!(read("stranger", "kid", None).await.is_err());
}

#[tokio::test]
async fn pictures_come_from_the_item_that_has_them() {
    let (life, fake) = (Life::new(), Fake::default());
    fake.on("thread/items/read", |params| {
        assert_eq!((&params["turnId"], &params["itemIds"][0]), (&json!("t"), &json!("m")));
        let result = json!({ "content": [
            { "type": "text", "text": "x" },
            { "type": "image", "data": "aGk=", "mimeType": "image/png" },
        ] });
        let item = json!({ "type": "mcpToolCall", "id": "m", "result": result });
        vec![Do::Reply(json!({ "data": [{ "turnId": "t", "item": item }] }))]
    });
    let codex = fake.codex(&life);
    let read = |index| codex.image(saved("s"), "t/m/result".into(), index);
    assert_eq!(read(0).await.unwrap(), b"hi");
    assert!(read(1).await.is_err());
}

#[tokio::test]
async fn one_off_answers_are_quick_quiet_and_bounded() {
    let (life, fake) = (Life::new(), Fake::default());
    let codex = fake.codex(&life);
    let ask = |limit| {
        codex.complete(OneShot {
            prompt: "Name this".into(),
            cwd: std::env::temp_dir(),
            model: None,
            limit,
        })
    };
    let late = ask(Duration::from_millis(300)).await.unwrap_err();
    assert_eq!(late.kind(), base::Kind::Timeout);
    let start = fake.wait_for("thread/start").await;
    assert_eq!((&start["model"], &start["ephemeral"]), (&json!("x-luna"), &json!(true)));
    assert_eq!(start["environments"], json!([]), "no environment, no commands");
    fake.wait_for("turn/interrupt").await;
    fake.wait_for("thread/unsubscribe").await;

    fake.on("turn/start", |params| {
        let thread = &params["threadId"];
        let item = json!({ "type": "agentMessage", "id": "m", "text": "A name" });
        vec![
            Do::Reply(json!({ "turn": { "id": "x" } })),
            Do::Say("item/completed", json!({ "threadId": thread, "turnId": "x", "item": item })),
            Do::Say(
                "turn/completed",
                json!({ "threadId": thread, "turn": turn("x", 1, json!([])) }),
            ),
        ]
    });
    assert_eq!(ask(SOON).await.unwrap(), "A name");
}

#[tokio::test]
async fn a_catalog_says_why_it_is_empty() {
    let (life, fake) = (Life::new(), Fake::default());
    let codex = fake.codex(&life);
    fake.on("account/read", |_| {
        vec![Do::Reply(json!({ "account": null, "requiresOpenaiAuth": true }))]
    });
    let signed_out = codex.catalog(false).await.unwrap();
    assert!(signed_out.unavailable.as_ref().unwrap().contains("codex login"));
    fake.on("account/read", |_| {
        vec![Do::Reply(json!({ "account": {}, "requiresOpenaiAuth": true }))]
    });
    let ready = codex.catalog(false).await.unwrap();
    assert_eq!(fake.starts(), 2, "a new process sees the new sign-in");
    assert_eq!(ready.default_model.as_deref(), Some("big"));
    assert_eq!(
        (ready.models[1].fast, &ready.models[1].efforts),
        (Some(true), &Some(vec!["low".into()]))
    );
    fake.forget();
    codex.catalog(false).await.unwrap();
    assert!(fake.log().is_empty(), "kept");
    fake.say("account/updated", json!({ "reason": null }));
    tokio::time::sleep(Duration::from_millis(50)).await;
    codex.catalog(false).await.unwrap();
    assert!(!fake.log().is_empty(), "another account can have other models");
}
