//! Turns, prompts, requests and what happens when things go wrong.

use super::fake::*;
use base::{Kind, Life};
use harness::{
    AskKind, Body, Decision, Event, Harness, Outcome, Selection, SendError, testing::Recorder,
};
use serde_json::{Value, json};
use std::time::Duration;

fn message(id: &str, text: &str) -> Value {
    json!({ "type": "agentMessage", "id": id, "text": text, "phase": "final_answer" })
}
fn user(id: &str, client: &str, text: &str) -> Value {
    json!({ "type": "userMessage", "id": id, "clientId": client,
        "content": [{ "type": "text", "text": text }] })
}

#[tokio::test]
async fn a_turn_from_prompt_to_answer() {
    let (life, fake) = (Life::new(), Fake::default());
    let codex = fake.codex(&life);
    let selection = Selection { model: Some("x-luna".into()), effort: None, fast: true };
    let mut talk = Talk::start(&codex, harness::Launch { selection, ..launch() }).await;
    let hello = prompt("p1", "/tidy up");
    talk.conversation.send(hello).await.unwrap();

    let sent = fake.wait_for("turn/start").await;
    assert_eq!(sent["clientUserMessageId"], "p1");
    assert_eq!(sent["input"][0]["text"], "$tidy up", "Codex knows skills by this name");
    assert_eq!(sent["input"][1]["path"], "/s/SKILL.md");
    assert_eq!((&sent["model"], &sent["serviceTier"]), (&json!("x-luna"), &json!("fast")));
    assert_eq!(sent["sandboxPolicy"]["type"], "workspaceWrite");
    assert_eq!(sent["collaborationMode"]["mode"], "default");

    fake.item("item/started", "t1", "turn1", user("u", "p1", "$tidy up"));
    fake.item("item/completed", "t1", "turn1", user("u", "p1", "$tidy up"));
    // The final event can lack timestamps. Keep the start of the streamed row.
    let mut started = message("m", "");
    started["startedAtMs"] = 1000.into();
    fake.item("item/started", "t1", "turn1", started);
    for part in ["Hel", "lo"] {
        let delta = json!({ "threadId": "t1", "turnId": "turn1", "itemId": "m", "delta": part });
        fake.say("item/agentMessage/delta", delta);
    }
    fake.item("item/completed", "t1", "turn1", message("m", "Hello"));
    fake.end("t1", "turn1", "completed");
    talk.turn_ends().await;

    assert_eq!(talk.ids(), ["turn1/u", "turn1/m"]);
    let kinds: Vec<_> = talk
        .events
        .seen
        .iter()
        .map(|event| match event {
            Event::Bound { state, .. } => {
                if state.is_some() {
                    "new"
                } else {
                    "saved"
                }
            }
            Event::Settings(_) => "settings",
            Event::TurnStarted { prompt } if prompt.as_deref() == Some("p1") => "started",
            Event::PromptSeen { prompt, item } if &**prompt == "p1" && &**item == "turn1/u" => {
                "seen"
            }
            Event::Item(_) => "item",
            Event::Append { .. } => "append",
            Event::TurnEnded { outcome: Outcome::Done } => "done",
            other => panic!("{other:?}"),
        })
        .collect();
    let wanted = ["new", "settings", "saved", "started", "item", "seen", "item", "append", "done"];
    assert_eq!(kinds, wanted);
    let Body::User(prompt) = &talk.items()[0].body else { panic!() };
    assert!(prompt.editable && !prompt.steered);
}

#[tokio::test]
async fn a_turn_codex_started_itself_is_not_taken_for_ours() {
    let (life, fake) = (Life::new(), Fake::default());
    let mut talk = Talk::start(&fake.codex(&life), launch()).await;
    // Codex starts and finishes a turn of its own just before it gets to ours.
    fake.on("turn/start", |_| {
        let turn = |id: &str| json!({ "id": id, "items": [], "status": "inProgress" });
        let own = json!({ "id": "own", "items": [], "status": "completed" });
        vec![
            Do::Say("turn/started", json!({ "threadId": "t1", "turn": turn("own") })),
            Do::Say("turn/completed", json!({ "threadId": "t1", "turn": own })),
            Do::Say("turn/started", json!({ "threadId": "t1", "turn": turn("ours") })),
            Do::Reply(json!({ "turn": turn("ours") })),
        ]
    });
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    talk.until(|event| matches!(event, Event::TurnStarted { prompt: Some(_) })).await;
    let turns: Vec<_> = talk
        .events
        .seen
        .iter()
        .filter_map(|event| match event {
            Event::TurnStarted { prompt } => Some(prompt.as_deref()),
            Event::TurnEnded { .. } => Some(Some("end")),
            _ => None,
        })
        .collect();
    assert_eq!(turns, [None, Some("end"), Some("p1")]);
}

#[tokio::test]
async fn only_the_current_turn_can_finish_and_success_needs_confirmation() {
    let (life, fake) = (Life::new(), Fake::default());
    let mut talk = Talk::start(&fake.codex(&life), launch()).await;
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    talk.turn_starts().await;
    fake.end("t1", "previous", "completed");
    fake.item("item/completed", "t1", "turn1", message("m", "Still here"));
    fake.end("t1", "turn1", "failed");
    talk.turn_ends().await;
    assert_eq!(talk.ids(), ["turn1/m", "turn1/error"]);
    assert!(matches!(
        talk.events.seen.last(),
        Some(Event::TurnEnded { outcome: Outcome::Failed { .. } })
    ));

    talk.conversation.send(prompt("p2", "again")).await.unwrap();
    talk.turn_starts().await;
    fake.end("t1", "turn1", "unknown");
    talk.turn_ends().await;
    assert!(matches!(
        talk.events.seen.last(),
        Some(Event::TurnEnded { outcome: Outcome::Failed { .. } })
    ));
}

#[tokio::test]
async fn a_turn_reply_alone_identifies_the_turn_before_a_crash() {
    let (life, fake) = (Life::new(), Fake::default());
    let mut talk = Talk::start(&fake.codex(&life), launch()).await;
    fake.on("turn/start", |_| vec![Do::Reply(json!({ "turn": { "id": "ours" } })), Do::Crash]);
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    talk.until(|event| matches!(event, Event::Closed(_))).await;
    let [.., Event::TurnStarted { prompt }, Event::TurnEnded { outcome }, Event::Closed(closed)] =
        talk.events.seen.as_slice()
    else {
        panic!("{:?}", talk.events.seen)
    };
    assert_eq!(prompt.as_deref(), Some("p1"));
    assert!(matches!(outcome, Outcome::Failed { .. }));
    assert!(closed.is_err());
}

#[tokio::test]
async fn tells_a_refusal_from_an_unknown_outcome() {
    let (life, fake) = (Life::new(), Fake::default());
    let talk = Talk::start(&fake.codex(&life), launch()).await;
    let send = || talk.conversation.send(prompt("p", "hi"));

    fake.on("turn/start", |_| vec![Do::Fail(-32600, "bad input")]);
    assert!(
        matches!(send().await, Err(SendError::Refused(error)) if error.message() == "bad input")
    );
    fake.on("turn/start", |_| vec![Do::Fail(-32603, "disk full")]);
    assert!(matches!(send().await, Err(SendError::Unknown(_))));

    // Overloaded means not looked at. It is asked again, and taken once.
    let mut tries = 0;
    fake.on("turn/start", move |_| {
        tries += 1;
        if tries < 3 {
            return vec![Do::Fail(-32001, "Server overloaded; retry later.")];
        }
        vec![Do::Reply(json!({ "turn": { "id": "turn1" } }))]
    });
    send().await.unwrap();
    assert_eq!(fake.seen("turn/start").len(), 5);

    let late = prompt("p", "more");
    fake.on("turn/steer", |_| vec![Do::Fail(-32600, "no active turn to steer")]);
    let steered = talk.conversation.steer(late).await;
    assert!(matches!(steered, Err(SendError::Refused(error)) if error.has_code("no-turn")));
}

#[tokio::test]
async fn a_crash_reaches_every_conversation_and_the_next_use_starts_again() {
    let (life, fake) = (Life::new(), Fake::default());
    let codex = fake.codex(&life);
    let mut busy = Talk::start(&codex, launch()).await;
    let mut idle = Talk::start(&codex, launch()).await;
    assert_eq!(fake.starts(), 1, "they share one process");
    busy.conversation.send(prompt("p1", "hi")).await.unwrap();
    busy.turn_starts().await;
    fake.on("turn/start", |_| vec![Do::Crash]);
    let sent = idle.conversation.send(prompt("p2", "hi")).await;
    assert!(matches!(sent, Err(SendError::Unknown(_))), "nobody knows whether it ran");

    busy.until(|event| matches!(event, Event::Closed(_))).await;
    let [.., ended, closed] = busy.events.seen.as_slice() else { panic!() };
    assert!(matches!(ended, Event::TurnEnded { outcome: Outcome::Failed { .. } }));
    assert!(matches!(closed, Event::Closed(Err(error)) if error.has_code("codex-stopped")));
    let closed = idle.until(|event| matches!(event, Event::Closed(_))).await;
    assert!(matches!(closed, Event::Closed(Ok(()))), "it had nothing to lose");
    let after = busy.conversation.send(prompt("p3", "hi")).await;
    assert!(matches!(after, Err(SendError::Refused(_))));

    let resumed = harness::Launch { saved: Some(saved("t1")), ..launch() };
    Talk::start(&codex, resumed).await;
    assert_eq!(fake.starts(), 2);
}

#[tokio::test]
async fn approvals_are_answered_once_and_can_be_withdrawn() {
    let (life, fake) = (Life::new(), Fake::default());
    let mut talk = Talk::start(&fake.codex(&life), launch()).await;
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    talk.turn_starts().await;
    let request = |item: &str| {
        json!({ "threadId": "t1", "turnId": "turn1", "itemId": item, "startedAtMs": 5,
            "changes": null, "reason": "why" })
    };
    let change = json!({ "type": "fileChange", "id": "f", "status": "inProgress",
        "changes": [{ "path": "/a", "kind": { "type": "add" }, "diff": "x" }] });
    fake.item("item/started", "t1", "turn1", change);
    fake.ask(7, "item/fileChange/requestApproval", request("f"));
    let asked = talk.until(|event| matches!(event, Event::Asked(_))).await;
    let Event::Asked(ask) = asked else { panic!() };
    assert_eq!((ask.call_id.as_deref(), &ask.agent_id), (Some("turn1/f"), &None));
    let AskKind::Permission { input, .. } = &ask.kind else { panic!() };
    assert_eq!(input.value()["changes"][0]["path"], "/a", "one sees what one allows");
    let id = ask.id.clone();

    let reason = Some("Use /b instead".to_owned());
    talk.conversation.decide(id.clone(), Decision::Deny { reason }).await.unwrap();
    let answer = fake.wait_for("answer 7").await;
    assert_eq!(answer["result"]["decision"], "decline");
    let order = fake.log();
    let at = |name: &str| order.iter().position(|one| one == name);
    assert!(at("turn/steer") < at("answer 7"), "the reason is there when Codex goes on");
    let again = talk.conversation.decide(id, Decision::Approve { always: false }).await;
    assert_eq!(again.unwrap_err().kind(), Kind::Conflict);

    fake.ask(8, "item/fileChange/requestApproval", request("g"));
    talk.until(|event| matches!(event, Event::Asked(_))).await;
    fake.say("serverRequest/resolved", json!({ "threadId": "t1", "requestId": 7 }));
    fake.say("serverRequest/resolved", json!({ "threadId": "t1", "requestId": 8 }));
    let withdrawn = talk.until(|event| matches!(event, Event::Withdrawn { .. })).await;
    assert!(matches!(withdrawn, Event::Withdrawn { id } if id.ends_with("-8")));

    fake.ask(9, "attestation/generate", json!({ "threadId": "t1" }));
    assert_eq!(fake.wait_for("answer 9").await["error"]["code"], -32601, "never left waiting");
}

#[tokio::test]
async fn questions_stay_in_the_conversation() {
    let (life, fake) = (Life::new(), Fake::default());
    let codex = fake.codex(&life);
    let mut talk = Talk::start(&codex, launch()).await;
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    talk.turn_starts().await;
    let question = json!({ "threadId": "t1", "turnId": "turn1", "itemId": "q", "isBlocking": true,
        "questions": [{ "id": "a", "question": "Which?", "options": null }] });
    fake.ask(1, "item/tool/requestUserInput", question);
    let Event::Asked(ask) = talk.until(|event| matches!(event, Event::Asked(_))).await else {
        panic!()
    };
    let answer = harness::Answer { question: "a".into(), values: vec!["This".into()] };
    let id = ask.id.clone();
    talk.conversation.decide(id, Decision::Answers(vec![answer])).await.unwrap();
    assert_eq!(
        fake.wait_for("answer 1").await["result"]["answers"]["a"]["answers"],
        json!(["This"])
    );
    fake.end("t1", "turn1", "completed");
    talk.turn_ends().await;
    assert_eq!(talk.ids(), ["turn1/q", "turn1/q/result"]);
    let state = talk.events.seen.iter().rev().find_map(|event| match event {
        Event::Bound { state, .. } => Some(state.clone()),
        _ => None,
    });

    // Codex does not save it. We do, and it comes back with the same ids.
    fake.on("thread/turns/list", |_| {
        let turn = json!({ "id": "turn1", "status": "completed", "startedAt": 10,
            "completedAt": 20, "items": [user("u", "p1", "hi")] });
        vec![Do::Reply(json!({ "data": [turn], "nextCursor": null }))]
    });
    let saved = harness::Saved { state: state.unwrap(), ..saved("t1") };
    let history = codex.history(saved, None).await.unwrap();
    let ids: Vec<_> = history.items.iter().map(|item| &*item.id).collect();
    assert_eq!(ids, ["turn1/u", "turn1/q", "turn1/q/result"]);
}

#[tokio::test]
async fn retries_show_while_they_last_and_failures_stay() {
    let (life, fake) = (Life::new(), Fake::default());
    let mut talk = Talk::start(&fake.codex(&life), launch()).await;
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    talk.turn_starts().await;
    let retry = |message: &str| {
        json!({ "threadId": "t1", "turnId": "turn1", "willRetry": true,
            "error": { "message": message, "additionalDetails": null } })
    };
    fake.say("error", retry("Reconnecting... 2/5"));
    let shown = talk.until(|event| matches!(event, Event::Item(_))).await;
    assert!(matches!(shown, Event::Item(item)
        if matches!(&item.body, Body::Notice(notice) if notice.detail == "Attempt 2 of 5.")));
    let begin = |id: &str, text: &str| {
        fake.item("item/started", "t1", "turn1", message(id, ""));
        let delta = json!({ "threadId": "t1", "turnId": "turn1", "itemId": id, "delta": text });
        fake.say("item/agentMessage/delta", delta);
    };
    // The answer starts, is lost, starts again and is cut short for good.
    begin("m1", "One tw");
    fake.say("error", retry("Reconnecting... 3/5"));
    begin("m2", "One two");
    fake.end("t1", "turn1", "failed");
    talk.turn_ends().await;
    assert_eq!(talk.ids(), ["turn1/m2", "turn1/error"]);
    let last = talk.events.seen.last();
    assert!(matches!(last, Some(Event::TurnEnded { outcome: Outcome::Failed { message } })
        if message == "Boom"));
}

#[tokio::test]
async fn automatic_review_and_full_access_reach_the_thread_and_its_turns() {
    let (life, fake) = (Life::new(), Fake::default());
    let launch = harness::Launch { permission_mode: Some("auto".into()), ..launch() };
    let mut talk = Talk::start(&fake.codex(&life), launch).await;
    let start = fake.wait_for("thread/start").await;
    assert_eq!(start["approvalsReviewer"], "auto_review");
    assert_eq!(start["approvalPolicy"], "on-request");
    assert_eq!(start["sandbox"], "workspace-write");
    talk.conversation.set_permission_mode(harness::UNRESTRICTED.into()).await.unwrap();
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    talk.turn_starts().await;
    for method in ["thread/settings/update", "turn/start"] {
        let settings = fake.wait_for(method).await;
        assert_eq!(settings["approvalPolicy"], "never");
        assert_eq!(settings["sandboxPolicy"]["type"], "dangerFullAccess");
    }
    talk.conversation.set_permission_mode("auto".into()).await.unwrap();
    assert!(talk.conversation.turn_keeps_full_access());
    assert!(fake.seen("turn/interrupt").is_empty());
    assert!(fake.seen("turn/settings/update").is_empty());
    assert_eq!(fake.seen("turn/start").len(), 1, "the prompt is never replayed");
    let settings = fake.wait_for("thread/settings/update").await;
    assert_eq!(settings["approvalsReviewer"], "auto_review");
    assert_eq!(settings["sandboxPolicy"]["type"], "workspaceWrite");
    fake.end("t1", "turn1", "completed");
    talk.turn_ends().await;
    assert!(!talk.conversation.turn_keeps_full_access());
    talk.conversation.send(prompt("p2", "again")).await.unwrap();
    assert_eq!(fake.wait_for("turn/start").await["sandboxPolicy"]["type"], "workspaceWrite");
}

#[tokio::test]
async fn review_changes_apply_to_the_running_turn_and_to_the_next_one() {
    let (life, fake) = (Life::new(), Fake::default());
    let launch = harness::Launch { permission_mode: Some("auto".into()), ..launch() };
    let mut talk = Talk::start(&fake.codex(&life), launch).await;
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    talk.turn_starts().await;
    for (mode, reviewer) in [
        ("default", "user"),
        ("auto", "auto_review"),
        (harness::UNRESTRICTED, "user"),
        ("auto", "auto_review"),
    ] {
        talk.conversation.set_permission_mode(mode.into()).await.unwrap();
        assert!(!talk.conversation.turn_keeps_full_access());
        let next = fake.wait_for("thread/settings/update").await;
        assert_eq!(next["approvalsReviewer"], reviewer);
        let live = fake.wait_for("turn/settings/update").await;
        assert_eq!(live, json!({"threadId":"t1","turnId":"turn1","approvalsReviewer":reviewer}));
    }
    assert_eq!(fake.seen("turn/settings/update").len(), 4);
    assert!(fake.seen("turn/interrupt").is_empty(), "the original sandbox still applies");
    assert_eq!(fake.seen("turn/start").len(), 1);
    fake.end("t1", "turn1", "completed");
    talk.turn_ends().await;
    talk.conversation.set_permission_mode("default".into()).await.unwrap();
    assert_eq!(fake.seen("turn/settings/update").len(), 4, "no active turn");
    talk.conversation.send(prompt("p2", "again")).await.unwrap();
    assert_eq!(fake.wait_for("turn/start").await["approvalsReviewer"], "user");
}

#[tokio::test]
async fn a_refused_live_reviewer_restores_the_thread_and_an_ended_target_is_not_retried() {
    let (life, fake) = (Life::new(), Fake::default());
    let mut talk = Talk::start(&fake.codex(&life), launch()).await;
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    talk.turn_starts().await;
    fake.on("turn/settings/update", |_| vec![Do::Fail(-32601, "unsupported")]);
    let error = talk.conversation.set_permission_mode("auto".into()).await.unwrap_err();
    assert!(error.has_code("codex-refused"));
    let restored = fake.wait_for("thread/settings/update").await;
    assert_eq!(restored["approvalsReviewer"], "user");
    fake.on("turn/settings/update", |_| {
        vec![
            Do::Say(
                "turn/completed",
                json!({"threadId":"t1","turn":{"id":"turn1","status":"completed"}}),
            ),
            Do::Reply(json!({"status":"targetUnavailable"})),
        ]
    });
    talk.conversation.set_permission_mode("auto".into()).await.unwrap();
    talk.turn_ends().await;
    assert_eq!(fake.seen("turn/settings/update").len(), 2);
    talk.conversation.send(prompt("p2", "again")).await.unwrap();
    assert_eq!(fake.wait_for("turn/start").await["approvalsReviewer"], "auto_review");
}

#[tokio::test]
async fn settings_apply_at_once_or_not_at_all() {
    let (life, fake) = (Life::new(), Fake::default());
    let mut talk = Talk::start(&fake.codex(&life), launch()).await;
    talk.conversation.set_plan(true).await.unwrap();
    let plan = fake.wait_for("thread/settings/update").await;
    assert_eq!(plan["sandboxPolicy"]["type"], "readOnly");
    assert_eq!(
        (&plan["approvalPolicy"], &plan["approvalsReviewer"]),
        (&json!("never"), &json!("user"))
    );
    assert_eq!(plan["collaborationMode"]["mode"], "plan");
    assert_eq!(plan["collaborationMode"]["settings"]["developer_instructions"], Value::Null);

    // News of the first choice can arrive after the second was made.
    let used = |model: &str| {
        let mode = json!({ "mode": "plan" });
        let settings = json!({ "model": model, "effort": "low", "serviceTier": "default",
            "collaborationMode": mode });
        fake.say(
            "thread/settings/updated",
            json!({ "threadId": "t1", "threadSettings": settings }),
        );
    };
    let reported = |model: &'static str| {
        move |event: &Event| {
            matches!(event, Event::Settings(settings)
            if settings.model == Some(Some(model.to_owned())) && settings.plan == Some(true))
        }
    };
    used("other");
    talk.until(reported("other")).await;
    used("big");
    talk.until(reported("big")).await;

    fake.on("thread/settings/update", |_| vec![Do::Fail(-32600, "no")]);
    talk.conversation.set_permission_mode("bypassPermissions".into()).await.unwrap_err();
    talk.conversation.set_permission_mode("yolo".into()).await.unwrap_err();
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    let turn = fake.wait_for("turn/start").await;
    assert_eq!(turn["sandboxPolicy"]["type"], "readOnly", "a refused change changes nothing");
}

#[tokio::test]
async fn resumes_what_exists_and_restarts_only_what_never_began() {
    let (life, fake) = (Life::new(), Fake::default());
    let codex = fake.codex(&life);
    let mcp = harness::Mcp { url: "http://127.0.0.1:1/mcp".into(), token: "secret".into() };
    let resume = |state: Option<Value>| {
        let state = state.map(|value| harness::Json::from_value(&value));
        let saved = Some(harness::Saved { state, ..saved("old") });
        harness::Launch { saved, mcp: Some(mcp.clone()), ..launch() }
    };
    let talk = Talk::start(&codex, resume(None)).await;
    let asked = fake.wait_for("thread/resume").await;
    let server = &asked["config"]["mcp_servers.elevenex"];
    assert_eq!(server["http_headers"]["Authorization"], "Bearer secret");
    let (events, _recorder) = Recorder::new();
    let twice = codex.start(resume(None), events).await.err().unwrap();
    assert!(twice.has_code("already-open"));
    talk.conversation.close().await;

    fake.on("thread/resume", |_| vec![Do::Fail(-32600, "no rollout found for thread id old")]);
    let (events, _recorder) = Recorder::new();
    let lost = codex.start(resume(None), events).await.err().unwrap();
    assert!(lost.has_code("missing-history"), "never replaced by an empty one: {lost:?}");
    let mut fresh = Talk::start(&codex, resume(Some(json!({ "fresh": true })))).await;
    let bound = fresh.until(|event| matches!(event, Event::Bound { .. })).await;
    assert!(matches!(bound, Event::Bound { native_id, .. } if native_id == "t1"));
}

#[tokio::test]
async fn resuming_while_the_fork_is_closing_waits_for_the_old_instance() {
    let (life, fake) = (Life::new(), Fake::default());
    let codex = fake.codex(&life);
    let mut closing = true;
    fake.on("thread/resume", move |_| {
        if std::mem::take(&mut closing) {
            vec![
                Do::Fail(
                    -32600,
                    "thread t1 is closing; retry thread/resume after the thread is closed",
                ),
                Do::Say("thread/closed", json!({ "threadId": "t1" })),
            ]
        } else {
            vec![Do::Reply(opened("t1"))]
        }
    });
    let launch = harness::Launch { saved: Some(saved("t1")), ..launch() };
    let mut talk = Talk::start(&codex, launch).await;
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    talk.turn_starts().await;
    assert_eq!(fake.seen("thread/resume").len(), 2);
    assert_eq!(fake.seen("turn/start").len(), 1);
}

#[tokio::test]
async fn closing_and_giving_up_leave_nothing_open() {
    let (life, fake) = (Life::new(), Fake::default());
    let codex = fake.codex(&life);
    let mut talk = Talk::start(&codex, launch()).await;
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    talk.turn_starts().await;
    talk.conversation.close().await;
    talk.until(|event| matches!(event, Event::Closed(Ok(())))).await;
    assert!(fake.log().contains(&"turn/interrupt".to_owned()));
    assert_eq!(fake.wait_for("thread/unsubscribe").await["threadId"], "t1");

    // The caller goes away while Codex still opens the thread.
    fake.forget();
    fake.on("thread/start", |_| vec![Do::Late(Duration::from_millis(100), opened("t9"))]);
    let (events, _recorder) = Recorder::new();
    let starting = codex.start(launch(), events);
    assert!(tokio::time::timeout(Duration::from_millis(50), starting).await.is_err());
    assert_eq!(fake.wait_for("thread/unsubscribe").await["threadId"], "t9");
}

#[tokio::test]
async fn the_process_leaves_when_nobody_needs_it() {
    let (life, fake) = (Life::new(), Fake::default());
    let codex = fake.codex_with_idle(&life, Duration::from_millis(100));
    let talk = Talk::start(&codex, launch()).await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    codex.catalog(true).await.unwrap();
    assert_eq!(fake.starts(), 1, "an open conversation keeps it");
    drop(talk);
    fake.wait_for("thread/unsubscribe").await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    codex.catalog(true).await.unwrap();
    assert_eq!(fake.starts(), 2);
    // An update is picked up between uses, not under a running conversation.
    fake.replace();
    codex.catalog(true).await.unwrap();
    assert_eq!(fake.starts(), 3);
}

#[tokio::test]
async fn a_reader_that_falls_behind_blocks_nobody() {
    let (life, fake) = (Life::new(), Fake::default());
    let codex = fake.codex(&life);
    let mut slow = Talk::start(&codex, launch()).await;
    let mut other = Talk::start(&codex, launch()).await;
    slow.conversation.send(prompt("p1", "hi")).await.unwrap();
    fake.item("item/started", "t1", "turn1", message("m", ""));
    for _ in 0..5000 {
        let delta = json!({ "threadId": "t1", "turnId": "turn1", "itemId": "m", "delta": "x" });
        fake.say("item/agentMessage/delta", delta);
    }
    // Nobody reads the events of `slow` meanwhile. Requests still work.
    other.conversation.send(prompt("p2", "hi")).await.unwrap();
    other.turn_starts().await;
    slow.conversation.steer(prompt("p3", "more")).await.unwrap();
    fake.item("item/completed", "t1", "turn1", message("m", "done"));
    fake.end("t1", "turn1", "completed");
    slow.turn_ends().await;
    assert_eq!(slow.items().len(), 1);
}

#[tokio::test]
async fn a_conversation_can_be_opened_while_codex_creates_its_file() {
    let (life, fake) = (Life::new(), Fake::default());
    let codex = fake.codex(&life);
    let mut talk = Talk::start(&codex, launch()).await;
    talk.conversation.send(prompt("p1", "hi")).await.unwrap();
    talk.turn_starts().await;
    const EMPTY: &str = "failed to read thread: thread-store internal error: failed to read \
        session metadata /s/r.jsonl: rollout at /s/r.jsonl is empty";
    fake.on("thread/read", |_| vec![Do::Fail(-32603, EMPTY)]);
    assert!(codex.history(saved("t1"), None).await.unwrap().items.is_empty());
    // Of a conversation nobody has open it means that its history is gone.
    let lost = codex.history(saved("other"), None).await.unwrap_err();
    assert!(lost.has_code("missing-history"), "{lost:?}");
    fake.on("thread/read", |_| vec![Do::Fail(-32603, "disk")]);
    assert!(codex.history(saved("t1"), None).await.unwrap_err().has_code("codex-failed"));

    // A little later it knows the conversation and still refuses its turns.
    fake.on("thread/read", |params| {
        let thread = about(params["threadId"].as_str().unwrap());
        vec![Do::Reply(json!({ "thread": thread }))]
    });
    fake.on("thread/turns/list", |_| vec![Do::Fail(-32600, "list_turns is not supported yet")]);
    assert!(codex.history(saved("t1"), None).await.unwrap().items.is_empty());
    let refused = codex.history(saved("other"), None).await.unwrap_err();
    assert!(refused.has_code("codex-refused"), "{refused:?}");
}
