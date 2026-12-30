use super::*;
use crate::testing::*;
use harness::{ToolKind as K, UserMessage, WorkStatus};
use serde_json::{Value, json};

fn fold(items: Vec<Arc<Item>>, changes: &TurnChanges) -> Option<Value> {
    let view = view(items);
    let turn = Turn::new(&view, 0..view.len())?;
    let row = turn.row(projector(), changes).unwrap()?;
    let row: Value = serde_json::from_str(row.json.get()).unwrap();
    let activity = turn.activity(projector(), 0).unwrap();
    assert_eq!(activity.total, row["completedTurn"]["total"]);
    assert_eq!(activity.timeline.len(), activity.total);
    Some(row["completedTurn"].clone())
}
fn plain(items: Vec<Arc<Item>>) -> Value {
    fold(items, &TurnChanges::default()).expect("this turn folds")
}
fn replies(turn: &Value) -> Vec<&str> {
    turn["reply"].as_array().unwrap().iter().map(|row| row["id"].as_str().unwrap()).collect()
}

#[test]
fn calls_count_once_and_failures_by_their_result() {
    let turn = plain(vec![
        item("p", 0, user("Go")),
        item("test", 1, call("test", K::Shell, &json!({ "command": "make" }))),
        item("probe", 1, call("probe", K::Shell, &json!({ "command": "rg x" }))),
        item("probe:r", 1, result("probe", "", Some(1))),
        item("orphan", 1, result("gone", "?", None)),
        item("bad", 1, result("gone too", "?", Some(3))),
        item("error", 2, Body::Error { text: "Overloaded".into() }),
        item("hook", 2, notice(NoticeKind::Hook, Tone::Danger, "Hook failed")),
        item("skill", 2, notice(NoticeKind::Skill, Tone::Info, "Loaded")),
        item("a", 3, answer("Done")),
        item("test:r", 4, result("test", "boom", Some(2))),
    ]);
    assert_eq!(turn["counts"], json!({ "run": 2, "tool": 3 }));
    // The command, the result without a call, the error and the hook.
    assert_eq!((&turn["failures"], &turn["events"]), (&json!(4), &json!(2)));
    assert_eq!((&turn["beforeReply"], &turn["total"]), (&json!(8), &json!(9)));
    assert_eq!((&turn["endId"], &turn["duration"]), (&json!("test:r"), &json!(240)));
}

#[test]
fn the_reply_is_everything_said_last_in_one_breath() {
    let turn = plain(vec![
        item("p", 0, user("Go")),
        item("c", 1, call("c", K::Edit, &json!({ "file_path": "a" }))),
        item("a1", 2, answer("First")),
        item("r", 2, result("c", "ok", None)),
        item("a2", 3, answer("Second")),
        item("empty", 3, answer("  ")),
    ]);
    assert_eq!(replies(&turn), ["a1", "a2"]);
    assert_eq!((&turn["beforeReply"], &turn["total"]), (&json!(1), &json!(3)));

    let turn = plain(vec![
        item("p", 0, user("Go")),
        item("say", 1, aside("Looking")),
        item("c", 1, call("c", K::Read, &json!({}))),
        item("a", 2, answer("Found it")),
    ]);
    assert_eq!((replies(&turn), &turn["total"]), (vec!["a"], &json!(2)));

    // Stopped before an answer: what was said on the way stands for it.
    let turn = plain(vec![
        item("p", 0, user("Go")),
        item("say", 1, aside("Looking")),
        item("c", 1, call("c", K::Read, &json!({}))),
        item("stop", 2, notice(NoticeKind::Interruption, Tone::Info, "Stopped")),
        item("later", 3, notice(NoticeKind::Background, Tone::Success, "Task finished")),
    ]);
    assert_eq!((replies(&turn), &turn["interrupted"]), (vec!["say"], &json!(true)));
}

#[test]
fn a_turn_that_hides_nothing_or_says_too_much_stays_open() {
    let words = |n: usize| item(&format!("a{n}"), 1, answer("Words"));
    assert!(fold(vec![item("p", 0, user("Hi")), words(1)], &TurnChanges::default()).is_none());
    let mut long =
        vec![item("p", 0, user("Hi")), item("t", 0, Body::Thinking { text: "x".into() })];
    long.extend((0..REPLIES).map(words));
    assert!(fold(long.clone(), &TurnChanges::default()).is_some());
    long.push(words(REPLIES));
    assert!(fold(long, &TurnChanges::default()).is_none());
}

#[test]
fn waiting_for_another_agent_is_not_work() {
    let from = session::Sender {
        session: base::SessionId::from_row(7),
        task: None,
        title: None,
        harness: "codex".into(),
        model: None,
        effort: None,
        purpose: session::Purpose::Message,
        id: "x".into(),
    };
    let envelope =
        session::Envelope { text: "Ready".into(), from: Some(from), ..Default::default() };
    let text = envelope.encode(&session::Guidance::default());
    let message = Body::User(UserMessage { text, steered: true, ..UserMessage::default() });
    let turn = |settled: Body| {
        plain(vec![
            item("p", 0, user("Go")),
            item("c", 1, call("c", K::Read, &json!({}))),
            item("a", 3, settled),
            item("m", 23, message.clone()),
            item("b", 25, answer("Applied")),
        ])
    };
    let waited = turn(answer("Delegated"));
    assert_eq!((&waited["duration"], &waited["events"]), (&json!(300), &json!(1)));
    assert_eq!(turn(aside("Working"))["duration"], 25 * 60);
}

#[test]
fn what_the_checkout_shows_wins_over_what_tools_say() {
    let items = vec![
        item("p", 0, user("Go")),
        item("e", 1, call("e", K::Edit, &json!({ "file_path": "said.rs" }))),
        item("e:r", 1, result("e", "ok", None)),
        item("f", 1, call("f", K::Edit, &json!({ "file_path": "failed.rs" }))),
        item("f:r", 1, result("f", "no", Some(1))),
        item("a", 2, answer("Done")),
    ];
    let files = |turn: Value| turn["changes"]["files"].clone();
    let said = files(plain(items.clone()));
    assert_eq!((said.as_array().unwrap().len(), &said[0]["path"]), (1, &json!("said.rs")));
    let net = files(fold(items, &on_record("p", "net.rs")).unwrap());
    assert_eq!(net[0]["path"], "net.rs");
}

#[test]
fn every_agent_that_was_started_is_named_with_its_latest_state() {
    let mut items = vec![item("p", 0, user("Fan out"))];
    for n in 0..40 {
        let id = format!("send-{n}");
        items.push(item(&id, 1, native(&id, "send_input", &format!("a{n}"), None)));
    }
    for n in 0..6 {
        let id = format!("start-{n}");
        items.push(item(&id, 2, native(&id, "task", &format!("a{n}"), Some(WorkStatus::Running))));
    }
    let inbound = harness::Inbound {
        name: None,
        agent_id: Some("a2".into()),
        delivery: harness::Delivery::Completed,
        withheld: false,
    };
    let Body::Notice(report) = notice(NoticeKind::Agent, Tone::Success, "Report") else {
        unreachable!()
    };
    let report = harness::Notice { detail: "Found it".into(), inbound: Some(inbound), ..report };
    items.push(item("report", 3, Body::Notice(report)));
    for n in 0..40 {
        let id = format!("again-{n}");
        items.push(item(&id, 4, native(&id, "send_input", &format!("a{n}"), None)));
    }
    items.push(item("a", 5, answer("Done")));
    let turn = plain(items);
    let agents = turn["agents"].as_array().unwrap();
    let started: Vec<_> =
        agents.iter().filter(|entry| entry["operation"]["type"] == "native").collect();
    assert_eq!((agents.len(), started.len()), (16, 6));
    let second = &started[2]["result"];
    assert_eq!((&second["status"], &second["detail"]), (&json!("completed"), &json!("Found it")));
}

#[test]
fn activity_too_large_for_one_reply_comes_in_parts_without_gaps() {
    let mut items = vec![item("p", 0, user("Go"))];
    for n in 0..200 {
        items.push(item(&format!("t{n}"), 1, Body::Thinking { text: "z".repeat(30_000) }));
    }
    items.push(item("a", 2, answer("Done")));
    let view = view(items);
    let turn = Turn::new(&view, 0..view.len()).unwrap();
    let (mut offset, mut seen, mut parts) = (0, Vec::new(), 0);
    loop {
        let part = turn.activity(projector(), offset).unwrap();
        let bytes: usize = part.timeline.iter().map(|row| row.get().len()).sum();
        assert!(bytes < 1 << 20);
        for row in &part.timeline {
            let row: Value = serde_json::from_str(row.get()).unwrap();
            seen.push(row["id"].as_str().unwrap().to_owned());
        }
        parts += 1;
        match part.next_offset {
            Some(next) => offset = next,
            None => break,
        }
    }
    let expected: Vec<String> = (0..200).map(|n| format!("t{n}")).collect();
    assert!(parts > 1 && seen == expected);
}

#[test]
fn the_revision_names_the_content_and_not_the_moment() {
    let turn = |text: &str, minute| {
        plain(vec![
            item("p", 0, user("Go")),
            item("t", minute, Body::Thinking { text: text.into() }),
            item("a", 9, answer("Done")),
        ])["revision"]
            .clone()
    };
    assert_eq!(turn("same", 1), turn("same", 2));
    assert_ne!(turn("same", 1), turn("sane", 1));
}
