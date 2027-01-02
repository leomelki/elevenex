//! Failures and races, against a scripted `pi`.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use harness::{
    Answer, AskKind, Body, Decision, Event, Harness, NoticeKind, OneShot, Outcome, Phase,
    SendError, testing::Recorder,
};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use support::*;

const AT: i64 = 1_798_359_553_000;

fn event(kind: &str) -> Value {
    send(json!({ "type": kind }))
}
fn message(kind: &str, message: Value) -> Value {
    send(json!({ "type": kind, "message": message }))
}
fn user(at: i64, text: &str) -> Value {
    let content = json!([{ "type": "text", "text": text }]);
    message("message_end", json!({ "role": "user", "content": content, "timestamp": AT + at }))
}
fn assistant(kind: &str, at: i64, stop: &str, content: Value) -> Value {
    let body = json!({ "role": "assistant", "content": content, "timestamp": AT + at,
                       "stopReason": stop });
    message(kind, body)
}
fn delta(kind: &str, index: usize, text: &str) -> Value {
    let event = json!({ "type": kind, "contentIndex": index, "delta": text });
    send(json!({ "type": "message_update", "assistantMessageEvent": event }))
}
fn accept(text: &str) -> [Value; 2] {
    [wait(json!({ "type": "prompt", "message": text })), send(ok(json!(null)))]
}
fn steps(parts: Vec<Vec<Value>>) -> Value {
    parts.into_iter().flatten().collect()
}
fn ended(event: &Event) -> bool {
    matches!(event, Event::TurnEnded { .. })
}
fn started(event: &Event) -> bool {
    matches!(event, Event::TurnStarted { .. })
}
fn asked(event: &Event) -> bool {
    matches!(event, Event::Asked(_))
}
fn outcome(event: &Event) -> &Outcome {
    let Event::TurnEnded { outcome } = event else { panic!("{event:?}") };
    outcome
}
async fn closed(recorder: &mut Recorder) -> bool {
    let event = recorder.until(SOON, |event| matches!(event, Event::Closed(_))).await;
    matches!(event, Event::Closed(Ok(())))
}

#[tokio::test]
async fn a_turn_streams_and_ends_in_its_final_form() {
    let call = json!({ "type": "toolCall", "id": "c1", "name": "bash",
                       "arguments": { "command": "ls" } });
    let output = |text: &str| json!({ "content": [{ "type": "text", "text": text }] });
    let script = script(steps(vec![
        accept("go").into(),
        vec![
            event("agent_start"),
            user(0, "go"),
            assistant("message_start", 1, "pending", json!([])),
            delta("text_delta", 0, "Look"),
            delta("text_delta", 0, "ing"),
            assistant(
                "message_end",
                1,
                "toolUse",
                json!([{ "type": "text", "text": "Looking" }, call]),
            ),
            send(json!({ "type": "tool_execution_update", "toolCallId": "c1", "toolName": "bash",
                         "partialResult": output("one\n") })),
            send(json!({ "type": "tool_execution_end", "toolCallId": "c1", "toolName": "bash",
                         "result": output("one\ntwo\n"), "isError": false })),
            message(
                "message_end",
                json!({ "role": "toolResult", "toolCallId": "c1",
                "toolName": "bash", "content": output("one\ntwo\n")["content"], "isError": false,
                "timestamp": AT + 2 }),
            ),
            assistant("message_end", 3, "stop", json!([{ "type": "text", "text": "Done" }])),
            event("agent_settled"),
        ],
    ]));
    let fake = Fake::new(&[script]);
    let (pi, mut events) = fake.open(launch(fake.path())).await;
    pi.send(prompt("p1", "go")).await.unwrap();
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Done);

    let shown: Vec<_> = names(&events.seen).into_iter().filter(|name| name != "Context").collect();
    let expected = "Bound Settings TurnStarted PromptSeen Item Item Append Item Item Item Item \
                    Item TurnEnded";
    assert_eq!(shown.join(" "), expected);
    let item = |id: &str| {
        let found = events.seen.iter().rev().find_map(|event| match event {
            Event::Item(item) if item.id.as_ref() == id => Some(item.body.clone()),
            _ => None,
        });
        found.unwrap_or_else(|| panic!("no item {id}"))
    };
    let first = AT + 1;
    let Body::Assistant { text, phase, .. } = item(&format!("a{first}:0")) else { panic!() };
    assert_eq!((text.as_str(), phase), ("Looking", Some(Phase::Commentary)));
    let Body::Result(result) = item(&format!("a{first}:1:result")) else { panic!() };
    assert_eq!(result.text, "one\ntwo\n");
    assert_eq!(result.execution.unwrap().exit_code, Some(0));
    let Body::Call(call) = item(&format!("a{first}:1")) else { panic!() };
    assert_eq!(call.call_id, result.call_id);
    assert!(events.seen.iter().any(|event| matches!(event, Event::PromptSeen { prompt, item }
        if prompt.as_ref() == "p1" && item.as_ref() == format!("u{AT}"))));
}

#[tokio::test]
async fn a_refused_prompt_is_not_an_unknown_one() {
    let script = script(json!([
        wait(json!({ "type": "prompt" })),
        send(no("No API key found for anthropic.")),
        wait(json!({ "type": "prompt" })),
        { "complain": "Error: out of memory\nHint: buy more" },
        { "exit": 1 },
    ]));
    let fake = Fake::new(&[script]);
    let (pi, mut events) = fake.open(launch(fake.path())).await;
    let SendError::Refused(error) = pi.send(prompt("a", "x")).await.unwrap_err() else {
        panic!("the prompt never ran")
    };
    assert!(error.has_code("signed-out"));
    let error = pi.send(prompt("b", "x")).await.unwrap_err();
    assert!(matches!(error, SendError::Unknown(_)), "it may have run: {error:?}");
    let last = events.until(SOON, |event| matches!(event, Event::Closed(_))).await;
    let Event::Closed(Err(error)) = last else { panic!("{last:?}") };
    assert_eq!(error.message(), "Pi stopped: out of memory");
    let after = pi.send(prompt("c", "x")).await.unwrap_err();
    assert!(matches!(after, SendError::Refused(_)), "nothing could take it");
}

#[tokio::test]
async fn dying_mid_turn_is_a_loss_and_leaving_idle_is_not() {
    let busy = steps(vec![accept("go").into(), vec![event("agent_start"), json!({ "exit": 0 })]]);
    let fake = Fake::new(&[script(busy), script(json!([{ "pause": 50 }, { "exit": 0 }]))]);
    let (pi, mut events) = fake.open(launch(fake.path())).await;
    pi.send(prompt("a", "go")).await.unwrap();
    assert!(!closed(&mut events).await);
    let (_pi, mut events) = fake.open(launch(fake.path())).await;
    assert!(closed(&mut events).await);
}

#[tokio::test]
async fn idle_exit_with_an_unanswered_stats_request_loses_no_work() {
    let mut script = script(json!([{ "pause": 1500 }, { "exit": 0 }]));
    script["replies"][1]["send"] = json!([]);
    let fake = Fake::new(&[script]);
    let (_pi, mut events) = fake.open(launch(fake.path())).await;
    assert!(closed(&mut events).await);
    assert!(fake.received(1).iter().any(|message| message["type"] == "get_session_stats"));
}

#[tokio::test]
async fn steering_joins_the_turn_and_a_late_one_starts_its_own() {
    let steer = |text: &str| {
        wait(json!({ "type": "prompt", "message": text, "streamingBehavior": "steer" }))
    };
    let queued = json!({ "type": "queue_update", "steering": ["expanded: now"], "followUp": [] });
    let script = script(steps(vec![
        accept("go").into(),
        vec![
            event("agent_start"),
            user(0, "go"),
            steer("now"),
            send(queued),
            send(ok(json!(null))),
            user(5, "expanded: now"),
            steer("late"),
            // The run is over before Pi reads it, so it begins another.
            event("agent_settled"),
            send(ok(json!(null))),
            event("agent_start"),
            user(9, "late"),
            event("agent_settled"),
        ],
    ]));
    let fake = Fake::new(&[script]);
    let (pi, mut events) = fake.open(launch(fake.path())).await;
    pi.send(prompt("a", "go")).await.unwrap();
    events.until(SOON, started).await;
    pi.steer(prompt("b", "now")).await.unwrap();
    let seen = |id: &'static str| move |event: &Event| matches!(event, Event::PromptSeen { prompt, .. } if prompt.as_ref() == id);
    events.until(SOON, seen("b")).await;
    pi.steer(prompt("c", "late")).await.unwrap();
    events.until(SOON, ended).await;
    let next = events.until(SOON, started).await;
    assert!(matches!(next, Event::TurnStarted { prompt: Some(id) } if id.as_ref() == "c"));
    events.until(SOON, seen("c")).await;
    events.until(SOON, ended).await;
    let SendError::Refused(error) = pi.steer(prompt("d", "x")).await.unwrap_err() else {
        panic!("there was nothing to join")
    };
    assert!(error.has_code("no-turn"));
}

#[tokio::test]
async fn stop_holds_even_when_a_steered_message_keeps_pi_going() {
    let script = script(steps(vec![
        accept("go").into(),
        vec![
            event("agent_start"),
            wait(json!({ "type": "abort" })),
            assistant("message_end", 1, "aborted", json!([{ "type": "text", "text": "par" }])),
            event("agent_start"),
            // Without this second request Pi would carry on.
            wait(json!({ "type": "abort" })),
            event("agent_settled"),
        ],
    ]));
    let fake = Fake::new(&[script]);
    let (pi, mut events) = fake.open(launch(fake.path())).await;
    let error = pi.interrupt().await.unwrap_err();
    assert!(error.has_code("no-turn"));
    pi.send(prompt("a", "go")).await.unwrap();
    events.until(SOON, started).await;
    pi.interrupt().await.unwrap();
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Interrupted);
    assert!(events.seen.iter().any(|event| matches!(event, Event::Item(item)
        if matches!(&item.body, Body::Notice(notice) if notice.kind == NoticeKind::Interruption))));
}

#[tokio::test]
async fn a_stop_that_is_ignored_is_forced_and_the_conversation_goes_on() {
    let deaf = steps(vec![accept("go").into(), vec![event("agent_start")]]);
    let next =
        steps(vec![accept("again").into(), vec![event("agent_start"), event("agent_settled")]]);
    let fake = Fake::new(&[script(deaf), script(next)]);
    let (pi, mut events) = fake.open(launch(fake.path())).await;
    pi.send(prompt("a", "go")).await.unwrap();
    events.until(SOON, started).await;
    pi.interrupt().await.unwrap();
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Interrupted);
    pi.send(prompt("b", "again")).await.unwrap();
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Done);
}

#[tokio::test]
async fn questions_are_answered_once_and_withdrawn_when_moot() {
    let form = json!({ "callId": "c1", "questions": [{ "question": "Which?",
                       "options": [{ "label": "A" }, { "label": "B" }] }] });
    let ask = |id: &str| {
        send(json!({ "type": "extension_ui_request", "id": id, "method": "input",
                     "title": "elevenex:questions", "placeholder": form.to_string() }))
    };
    let confirm = send(json!({ "type": "extension_ui_request", "id": "q3", "method": "confirm",
                               "title": "Sure?", "message": "", "timeout": 100 }));
    let script = script(steps(vec![
        accept("go").into(),
        vec![
            event("agent_start"),
            ask("q1"),
            wait(json!({ "type": "extension_ui_response", "id": "q1", "value": "Which?\nB" })),
            confirm,
            wait(json!({ "type": "extension_ui_response", "id": "q3", "cancelled": true })),
            ask("q2"),
            wait(json!({ "type": "extension_ui_response", "id": "q2", "cancelled": true })),
            wait(json!({ "type": "abort" })),
            event("agent_settled"),
        ],
    ]));
    let fake = Fake::new(&[script]);
    let (pi, mut events) = fake.open(launch(fake.path())).await;
    pi.send(prompt("a", "go")).await.unwrap();
    let Event::Asked(ask) = events.until(SOON, asked).await else { panic!() };
    assert!(matches!(&ask.kind, AskKind::Questions { questions, .. } if questions.len() == 1));
    let answer = Decision::Answers(vec![Answer { question: "0".into(), values: vec!["B".into()] }]);
    let wrong = pi.decide("q1".into(), Decision::Approve { always: false }).await.unwrap_err();
    assert!(wrong.has_code("wrong-answer"), "and the question stays open");
    pi.decide("q1".into(), answer.clone()).await.unwrap();
    let again = pi.decide("q1".into(), answer).await.unwrap_err();
    assert_eq!(again.kind(), base::Kind::Conflict);
    // Pi answers this one by itself after its timeout.
    let gone = |id: &'static str| move |event: &Event| matches!(event, Event::Withdrawn { id: gone } if gone.as_ref() == id);
    events.until(SOON, gone("q3")).await;
    events.until(SOON, asked).await;
    pi.interrupt().await.unwrap();
    events.until(SOON, gone("q2")).await;
    events.until(SOON, ended).await;
}

#[tokio::test]
async fn a_prompt_an_extension_handles_still_has_a_turn() {
    let mut script = script(steps(vec![accept("/mine").into()]));
    // The first answer is for the start, where Pi is idle too.
    script["replies"][0]["send"][0]["data"]["isStreaming"] = false.into();
    let fake = Fake::new(&[script]);
    let (pi, mut events) = fake.open(launch(fake.path())).await;
    pi.send(prompt("a", "/mine")).await.unwrap();
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Done);
}

#[tokio::test]
async fn a_failed_request_that_is_retried_is_not_shown_as_an_error() {
    let failed = |at| {
        let body = json!({ "role": "assistant", "content": [], "timestamp": AT + at,
            "stopReason": "error", "errorMessage": "529: {\"error\":{\"message\":\"Overloaded\"}}" });
        message("message_end", body)
    };
    let script = script(steps(vec![
        accept("go").into(),
        vec![
            event("agent_start"),
            failed(1),
            event("auto_retry_start"),
            event("agent_start"),
            failed(2),
            event("agent_settled"),
        ],
    ]));
    let fake = Fake::new(&[script]);
    let (pi, mut events) = fake.open(launch(fake.path())).await;
    pi.send(prompt("a", "go")).await.unwrap();
    let end = outcome(events.until(SOON, ended).await).clone();
    assert_eq!(end, Outcome::Failed { message: "529: Overloaded".into() });
    let last = |id: String| {
        let mut items = events.seen.iter().filter_map(|event| match event {
            Event::Item(item) if item.id.as_ref() == id => Some(&item.body),
            _ => None,
        });
        items.next_back().unwrap()
    };
    let first = last(format!("a{}:error", AT + 1));
    assert!(matches!(first, Body::Notice(notice) if notice.kind == NoticeKind::Retry));
    assert!(matches!(last(format!("a{}:error", AT + 2)), Body::Error { .. }));
}

#[tokio::test]
async fn compacting_on_request_is_a_turn_of_its_own() {
    let script = script(json!([
        wait(json!({ "type": "compact", "customInstructions": "the API" })),
        send(json!({ "type": "compaction_start", "reason": "manual" })),
        send(json!({ "type": "compaction_end", "aborted": false,
                     "result": { "summary": "All of it", "tokensBefore": 900 } })),
        send(ok(json!({}))),
        wait(json!({ "type": "compact" })),
        send(no("Nothing to compact (session too small)")),
    ]));
    let fake = Fake::new(&[script]);
    let (pi, mut events) = fake.open(launch(fake.path())).await;
    pi.send(prompt("a", "/compact the API")).await.unwrap();
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Done);
    assert!(events.seen.iter().any(|event| matches!(event, Event::Item(item)
        if matches!(&item.body, Body::Notice(n) if n.kind == NoticeKind::Compaction && n.detail == "900 tokens before"))));
    let error = pi.send(prompt("b", "/compact")).await.unwrap_err();
    assert!(matches!(error, SendError::Refused(_)));
}

#[tokio::test]
async fn another_model_continues_in_a_new_process() {
    let turn = |text: &str| {
        steps(vec![accept(text).into(), vec![event("agent_start"), event("agent_settled")]])
    };
    let fake = Fake::new(&[
        script(turn("one")),
        script_using("fake/large", turn("two")),
        script_using("fake/other", json!([])),
    ]);
    let (pi, mut events) = fake.open(launch(fake.path())).await;
    pi.send(prompt("a", "one")).await.unwrap();
    events.until(SOON, ended).await;
    pi.select(selection("fake/large", Some("low"))).await.unwrap();
    pi.send(prompt("b", "two")).await.unwrap();
    events.until(SOON, ended).await;
    let args = fake.args(2);
    assert!(args.contains(r#""--model","fake/large","--thinking","low""#), "{args}");
    let id = |run| {
        fake.received(run)[0]["args"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .cloned()
            .collect::<Vec<_>>()
            .windows(2)
            .find(|w| w[1] == "--session-id")
            .map(|w| w[0].clone())
    };
    assert!(id(1).is_some() && id(1) == id(2), "the same conversation");
    // Pi settles for something else when it does not know a name. We do not.
    pi.select(selection("fake/gone", None)).await.unwrap();
    let SendError::Refused(error) = pi.send(prompt("c", "x")).await.unwrap_err() else { panic!() };
    assert!(error.has_code("unknown-model"));
}

#[tokio::test]
async fn the_token_stays_off_the_command_line_and_the_extension_is_removed() {
    let fake = Fake::new(&[script(json!([]))]);
    let mut launch = launch(fake.path());
    launch.mcp = Some(mcp("http://127.0.0.1:1/mcp".into()));
    launch.instructions = Some("Be brief.".into());
    let (pi, mut events) = fake.open(launch).await;
    let args = fake.received(1)[0]["args"].clone();
    assert!(!args.to_string().contains("very-secret"));
    let args: Vec<&str> = args.as_array().unwrap().iter().filter_map(Value::as_str).collect();
    let extension = args[args.iter().position(|arg| *arg == "--extension").unwrap() + 1];
    assert!(!std::path::Path::new(extension).parent().unwrap().exists());
    pi.close().await;
    assert!(closed(&mut events).await);
}

#[tokio::test]
async fn missing_and_signed_out_are_states_of_the_catalog() {
    let empty = json!({ "replies": [
        { "when": { "type": "get_available_models" }, "send": [ok(json!({ "models": [] }))] },
        { "when": { "type": "get_state" }, "send": [ok(json!({ "model": null }))] },
    ]});
    let model = json!({ "provider": "p", "id": "m", "name": "M", "reasoning": true });
    let mut signed_in = empty.clone();
    signed_in["replies"][0]["send"][0]["data"]["models"] = json!([model]);
    signed_in["replies"][1]["send"][0]["data"]["model"] = model;
    let fake = Fake::new(&[empty, signed_in]);
    let pi = fake.pi();
    let catalog = pi.catalog(false).await.unwrap();
    assert!(catalog.unavailable.as_ref().unwrap().contains("/login"));
    let (first, second) = tokio::join!(pi.catalog(false), pi.catalog(false));
    let (first, second) = (first.unwrap(), second.unwrap());
    assert_eq!(first.default_model.as_deref(), Some("p/m"));
    assert!(std::sync::Arc::ptr_eq(&first, &second), "one process served both");
    assert_eq!(pi.catalog(false).await.unwrap(), first, "and it is remembered");
    let offline = |run| fake.args(run).contains("--offline");
    assert!(!offline(1) && offline(2), "one at a time stays to fetch newer lists");

    std::fs::remove_file(fake.path().join(format!("pi{}", std::env::consts::EXE_SUFFIX))).unwrap();
    let pi = fake.pi();
    assert!(pi.catalog(false).await.unwrap().unavailable.as_ref().unwrap().contains("Install"));
    let error = pi.start(launch(fake.path()), unused()).await.err().unwrap();
    assert!(error.has_code("missing-program"));
}

#[tokio::test]
async fn dropping_the_handle_ends_the_process() {
    let mut script = script(json!([]));
    script["stubborn"] = true.into();
    let fake = Fake::new(&[script]);
    let (pi, _events) = fake.open(launch(fake.path())).await;
    drop(pi);
    // It ignores the end of its input, so it has to be killed.
    assert!(fake.ended(1, SOON).await);
}

const LOCK: &str = "models-store.json.lock";

/// Lists one model, and holds a lock from a moment after that on.
fn lists_models(hold: u64) -> Value {
    let model = json!({ "provider": "fake", "id": "small" });
    json!({
        "replies": [{ "when": { "type": "get_available_models" },
                      "send": [ok(json!({ "models": [model] }))] }],
        "steps": [wait(json!({ "type": "get_state" })), send(ok(json!({ "model": model }))),
                  { "lock": LOCK }, { "pause": hold }, { "unlock": LOCK }],
    })
}

#[tokio::test]
async fn a_conversation_never_finds_the_lock_of_an_ended_probe() {
    let mut conversation = script(json!([]));
    conversation["starting"] = json!([{ "pause": 100 }, { "lock": LOCK }, { "unlock": LOCK }]);
    let fake = Fake::new(&[lists_models(1500), conversation]);
    let pi = fake.pi();
    let began = Instant::now();
    assert_eq!(pi.catalog(false).await.unwrap().models.len(), 1);
    assert!(began.elapsed() < Duration::from_millis(1500), "the answer waits for nothing");
    let (events, _recorder) = Recorder::new();
    let _conversation = pi.start(launch(fake.path()), events).await.unwrap();
    assert!(began.elapsed() < Duration::from_secs(10), "{:?}", began.elapsed());
    assert!(!fake.path().join(LOCK).exists());
}

#[tokio::test]
async fn a_probe_nobody_waits_for_leaves_in_order() {
    let starting = json!([{ "lock": LOCK }, { "pause": 1000 }, { "unlock": LOCK }]);
    let fake = Fake::new(&[json!({ "starting": starting })]);
    let pi = fake.pi();
    let asked = pi.commands(fake.path().to_owned());
    let lock = fake.path().join(LOCK);
    let locked = async {
        while !lock.exists() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::select! {
        _ = asked => panic!("it never answers"),
        () = locked => {}
    }
    assert!(fake.ended(1, SOON).await);
    assert!(!lock.exists());
}

#[tokio::test]
async fn closing_ends_a_probe_that_stays_for_newer_lists() {
    let mut deaf = lists_models(0);
    deaf["stubborn"] = true.into();
    let closed = async |script: Value| {
        let fake = Fake::new(&[script]);
        let pi = fake.pi();
        pi.catalog(false).await.unwrap();
        assert!(!fake.ended(1, Duration::from_millis(300)).await, "it stays");
        let began = Instant::now();
        pi.shutdown().await;
        assert!(fake.ended(1, Duration::from_millis(500)).await);
        began.elapsed()
    };
    let (willing, deaf) = tokio::join!(closed(lists_models(0)), closed(deaf));
    assert!(willing < Duration::from_secs(3), "{willing:?}");
    assert!(deaf < Duration::from_secs(9), "{deaf:?}");
}

#[tokio::test]
async fn one_answer_comes_from_a_pi_that_does_nothing_else() {
    let reply = assistant("message_end", 1, "stop", json!([{ "type": "text", "text": " Yes " }]));
    let steps = steps(vec![accept("Well?").into(), vec![reply, event("agent_settled")]]);
    let fake = Fake::new(&[json!({ "steps": steps })]);
    let request = OneShot {
        prompt: "Well?".into(),
        cwd: fake.path().to_owned(),
        model: Some("fake/small".into()),
        limit: SOON,
    };
    assert_eq!(fake.pi().complete(request).await.unwrap(), "Yes");
    assert!(fake.args(1).contains("--offline"));
    assert!(fake.ended(1, SOON).await);
}
