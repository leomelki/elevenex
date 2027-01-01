//! Failures and races, against a scripted `agy`.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use harness::{
    AskKind, Body, Decision, Event, Harness, Launch, NoticeKind, OneShot, Outcome, Phase, Saved,
    Selection, SendError, testing::Recorder,
};
use serde_json::{Value, json};
use std::path::Path;
use support::*;

fn outcome(event: &Event) -> &Outcome {
    let Event::TurnEnded { outcome } = event else { panic!("{event:?}") };
    outcome
}
fn names(events: &[Event]) -> String {
    let name = |event: &Event| {
        let text = format!("{event:?}");
        text.split([' ', '(', '{']).next().unwrap_or_default().to_owned()
    };
    events.iter().map(name).collect::<Vec<_>>().join(" ")
}
async fn closed(recorder: &mut Recorder) -> bool {
    let event = recorder.until(SOON, |event| matches!(event, Event::Closed(_))).await;
    matches!(event, Event::Closed(Ok(())))
}
fn call(id: &str, status: &str) -> Value {
    update(json!({ "sessionUpdate": if status == "in_progress" { "tool_call" } else { "tool_call_update" },
                   "toolCallId": id, "name": "run_command", "status": status }))
}
fn run(index: u64, more: Value) -> Value {
    let mut args = json!({ "CommandLine": "serve", "toolSummary": "Serve" });
    args.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    planner(index, json!({ "tool_calls": [{ "name": "run_command", "args": args }] }))
}

#[tokio::test]
async fn a_turn_streams_and_takes_its_final_form_from_the_log() {
    // The driver answers requests in stream order. Wait for its rejection
    // before letting the log catch up, even on a busy machine.
    let barrier = || {
        send(json!({ "jsonrpc": "2.0", "id": "$id", "method": "test/barrier",
                     "params": { "sessionId": ID } }))
    };
    let answered = || wait(json!({ "error": { "code": -32601 } }));
    let fake = Fake::new(|home| {
        let log = |line| logged(home, line);
        vec![script(vec![
            prompted(),
            // The first words overtake the log.
            chunk(1, "Let me "),
            json!({ "pause": 60 }),
            log(user(0, "go")),
            chunk(1, "look."),
            barrier(),
            answered(),
            call("n1", "in_progress"),
            log(planner(1, json!({ "content": "Let me look.", "tool_calls": [
                { "name": "run_command", "args": { "CommandLine": "ls" } }] }))),
            call("n1", "completed"),
            json!({ "pause": 30 }),
            log(tool(2, json!({ "content": "Created At: 1\nCompleted At: 2\nhi", "exit_code": 0 }))),
            chunk(3, "\n\nDone"),
            barrier(),
            answered(),
            end("end_turn"),
            log(planner(3, json!({ "content": "Done" }))),
        ])]
    });
    let (agy, mut events) = fake.open(launch(fake.path())).await;
    agy.send(prompt("p1", "go")).await.unwrap();
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Done);
    let shown = "Bound Settings TurnStarted PromptSeen Item Item Append Item Item Item Item Item \
                 TurnEnded";
    assert_eq!(names(&events.seen), shown);

    let saved = bound(&events.seen, fake.path());
    let timeline = fake.agy.history(saved, None).await.unwrap();
    let read: Vec<_> = timeline.items.iter().map(|item| item.as_ref().clone()).collect();
    assert_eq!(held(&events.seen), read, "saved and streamed are the same");
    let Body::Assistant { text, phase, .. } = &read[1].body else { panic!() };
    assert_eq!((text.as_str(), *phase), ("Let me look.", Some(Phase::Commentary)));
    let Body::Result(result) = &read[3].body else { panic!() };
    assert_eq!((result.text.as_str(), result.failed), ("hi", false));
}

#[tokio::test]
async fn anonymous_chunks_become_one_logged_reply_and_command_status_survives_reload() {
    let chunk = |kind, text| {
        update(json!({ "sessionUpdate": kind,
        "content": { "type": "text", "text": text } }))
    };
    let fake = Fake::new(|home| {
        let log = |line| logged(home, line);
        let stamp = "Created At: 1\nCompleted At: 2\n";
        let output =
            format!("{stamp}{stamp}Command exited with code 3.\n\nNo output from the command.");
        vec![script(vec![
            prompted(),
            log(user(0, "go")),
            chunk("agent_thought_chunk", "Checking"),
            chunk("agent_message_chunk", "Testing "),
            chunk("agent_message_chunk", "it."),
            call("n1", "in_progress"),
            log(planner(
                1,
                json!({ "thinking": "Checking", "content":"Testing it.", "tool_calls":[
                { "name":"run_command", "args":{ "CommandLine":"exit 3" } }] }),
            )),
            log(tool(2, json!({ "content":output }))),
            call("n1", "completed"),
            chunk("agent_message_chunk", "\n\nThe command failed."),
            end("end_turn"),
            log(planner(3, json!({ "content":"The command failed." }))),
        ])]
    });
    let (agy, mut events) = fake.open(launch(fake.path())).await;
    agy.send(prompt("p1", "go")).await.unwrap();
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Done);
    let shown = held(&events.seen);
    let saved = bound(&events.seen, fake.path());
    let history = fake.agy.history(saved, None).await.unwrap();
    assert_eq!(
        shown.iter().collect::<Vec<_>>(),
        history.items.iter().map(AsRef::as_ref).collect::<Vec<_>>()
    );
    assert_eq!(shown.len(), 6);
    let Body::Result(result) = &shown[4].body else { panic!() };
    assert!(result.failed);
    assert_eq!(result.execution.as_ref().unwrap().exit_code, Some(3));
    assert!(result.text.starts_with("Command exited with code 3."));
}

#[tokio::test]
async fn a_refused_prompt_is_not_an_unknown_one() {
    let fake = Fake::new(|_| {
        vec![script(vec![
            prompted(),
            send(fault(-32000, "Authentication required")),
            prompted(),
            json!({ "exit": 3 }),
        ])]
    });
    let (agy, mut events) = fake.open(launch(fake.path())).await;
    let SendError::Refused(error) = agy.send(prompt("a", "x")).await.unwrap_err() else {
        panic!("the prompt never ran")
    };
    assert!(error.has_code("signed-out"));
    let error = agy.send(prompt("b", "x")).await.unwrap_err();
    assert!(matches!(error, SendError::Unknown(_)), "it may have run: {error:?}");
    assert!(!closed(&mut events).await);
    assert!(!events.seen.iter().any(started), "no turn was ever confirmed");
}

#[tokio::test]
async fn a_failure_is_told_from_what_the_model_says() {
    let quota = "\n⚠ You have exhausted your quota on this model. Resets in 1h.\n";
    let fake = Fake::new(|home| {
        vec![script(vec![
            prompted(),
            logged(home, user(0, "go")),
            chunk(1, quota),
            send(result(json!({ "stopReason": "end_turn" }))),
            prompted(),
            logged(home, user(2, "go")),
            chunk(3, "⚠ Careful!"),
            end("end_turn"),
            logged(home, planner(3, json!({ "content": "⚠ Careful!" }))),
        ])]
    });
    let (agy, mut events) = fake.open(launch(fake.path())).await;
    agy.send(prompt("a", "go")).await.unwrap();
    let Outcome::Failed { message } = outcome(events.until(SOON, ended).await).clone() else {
        panic!()
    };
    assert!(message.starts_with("You have exhausted"), "{message}");
    assert!(matches!(&held(&events.seen).last().unwrap().body, Body::Error { text } if *text == message));
    let quota = |event: &Event| match event {
        Event::ModelQuota(quota) => Some(quota.clone()),
        _ => None,
    };
    let known = events.seen.iter().rev().find_map(quota);
    let known = match known {
        Some(known) => known,
        None => quota(events.until(SOON, |event| quota(event).is_some()).await).unwrap(),
    };
    assert_eq!((known.models[0].model.as_str(), known.models[0].exhausted), ("neon", true));
    assert!(known.models[0].resets_at.is_some());
    agy.send(prompt("b", "go")).await.unwrap();
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Done);
    let freed = |event: &Event| quota(event).is_some_and(|quota| quota.models.is_empty());
    if !events.seen.iter().any(freed) {
        events.until(SOON, freed).await;
    }
}

#[tokio::test]
async fn steering_hands_the_turn_over_and_stop_ends_all_of_it() {
    let cancel = wait(json!({ "method": "session/cancel" }));
    let fake = Fake::new(|home| {
        vec![script(vec![
            prompted(),
            logged(home, user(0, "go")),
            chunk(1, "one"),
            // The first prompt is answered as soon as the second is taken. Its
            // id is the second's here, so answer the first by hand.
            prompted(),
            send(json!({ "jsonrpc": "2.0", "id": 3, "result": { "stopReason": "end_turn" } })),
            logged(home, planner(1, json!({ "content": "one" }))),
            logged(home, user(2, "also")),
            chunk(3, "\n\ntwo"),
            cancel,
            end("cancelled"),
            logged(home, planner(3, json!({ "content": "two", "status": "ERROR",
                                            "error": "context canceled by user" }))),
        ])]
    });
    let (agy, mut events) = fake.open(launch(fake.path())).await;
    assert!(agy.interrupt().await.unwrap_err().has_code("no-turn"));
    agy.send(prompt("a", "go")).await.unwrap();
    events.until(SOON, started).await;
    agy.steer(prompt("b", "also")).await.unwrap();
    events
        .until(SOON, |event| matches!(event, Event::Item(item) if item.id.as_ref() == "s3:text"))
        .await;
    agy.interrupt().await.unwrap();
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Interrupted);
    assert_eq!(events.seen.iter().filter(|event| started(event)).count(), 1, "one turn");
    let seen: Vec<_> = events
        .seen
        .iter()
        .filter_map(|event| match event {
            Event::PromptSeen { prompt, item } => Some((prompt.as_ref(), item.as_ref())),
            _ => None,
        })
        .collect();
    assert_eq!(seen, [("a", "s0"), ("b", "s2")]);
    let last = held(&events.seen).pop().unwrap();
    assert!(matches!(last.body, Body::Notice(notice) if notice.kind == NoticeKind::Interruption));
    let SendError::Refused(error) = agy.steer(prompt("c", "x")).await.unwrap_err() else { panic!() };
    assert!(error.has_code("no-turn"));
}

#[tokio::test]
async fn a_late_answer_to_the_first_prompt_cannot_override_the_last() {
    let fake = Fake::new(|home| {
        vec![script(vec![
            prompted(),
            logged(home, user(0, "go")),
            chunk(1, "one"),
            prompted(),
            logged(home, planner(1, json!({ "content": "one" }))),
            logged(home, user(2, "also")),
            end("cancelled"),
            send(json!({ "jsonrpc": "2.0", "id": 3, "result": { "stopReason": "end_turn" } })),
        ])]
    });
    let (agy, mut events) = fake.open(launch(fake.path())).await;
    agy.send(prompt("a", "go")).await.unwrap();
    events.until(SOON, started).await;
    agy.steer(prompt("b", "also")).await.unwrap();
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Interrupted);
}

#[tokio::test]
async fn a_daemon_outlives_the_turn_and_wakes_the_agent() {
    let task = format!("{ID}/task-2");
    let running = format!("Tool is running as a background task with task id: {task}\nTask Description: serve\n");
    let finished = format!("Task id \"{task}\" finished with result:\nCommand exited with code 1.\n\nbye");
    let fake = Fake::new(|home| {
        let log = |line| logged(home, line);
        vec![script(vec![
            prompted(),
            log(user(0, "go")),
            log(run(1, json!({ "IsDaemon": true }))),
            call("n1", "in_progress"),
            log(tool(2, json!({ "content": running, "status": "RUNNING" }))),
            chunk(3, "Up."),
            log(planner(3, json!({ "content": "Up." }))),
            end("end_turn"),
            json!({ "pause": 150 }),
            call("n1", "completed"),
            log(system(4, &task, &finished)),
            chunk(5, "\n\nIt ended."),
            json!({ "pause": 80 }),
            log(planner(5, json!({ "content": "It ended." }))),
        ])]
    });
    let (agy, mut events) = fake.open(launch(fake.path())).await;
    agy.send(prompt("a", "go")).await.unwrap();
    events.until(SOON, ended).await;
    let work = |event: &Event| match event {
        Event::Work(work) => Some(work.clone()),
        _ => None,
    };
    let running = events.seen.iter().rev().find_map(work).unwrap();
    assert_eq!((running.len(), running[0].background, running[0].title.as_str()), (1, true, "serve"));
    let from = events.seen.len();
    let next = events.until(SOON, started).await;
    assert!(matches!(next, Event::TurnStarted { prompt: None }), "nobody asked for it");
    assert_eq!(*outcome(events.until(SOON, ended).await), Outcome::Done);
    assert_eq!(events.seen[from..].iter().rev().find_map(work), Some(vec![]));
    let items = held(&events.seen);
    let Body::Result(result) = &items[2].body else { panic!("{items:#?}") };
    assert_eq!(result.execution.as_ref().unwrap().exit_code, Some(1));
    assert!(result.failed && result.text.ends_with("bye"), "completed in place");
    let saved = bound(&events.seen, fake.path());
    let read = fake.agy.history(saved, None).await.unwrap();
    assert_eq!(read.items.iter().map(|i| i.as_ref().clone()).collect::<Vec<_>>(), items);
}

fn permission(id: u64, call: &str) -> Value {
    let options = json!([{ "optionId": "yes", "kind": "allow_once" },
                         { "optionId": "no", "kind": "reject_once" }]);
    let call = json!({ "toolCallId": call, "name": "run_command",
                       "rawInput": { "CommandLine": "rm x" } });
    let params = json!({ "sessionId": ID, "toolCall": call, "options": options });
    send(json!({ "jsonrpc": "2.0", "id": id, "method": "session/request_permission", "params": params }))
}
fn chose(id: u64, option: &str) -> Value {
    wait(json!({ "id": id, "result": { "outcome": { "optionId": option } } }))
}

#[tokio::test]
async fn permissions_are_asked_once_or_not_at_all() {
    let fake = Fake::new(|home| {
        let log = |line| logged(home, line);
        let plan = json!({ "method": "session/set_config_option", "params": { "value": "plan" } });
        let steps = vec![
            prompted(),
            log(user(0, "go")),
            log(run(1, json!({}))),
            permission(70, "n1"),
            chose(70, "yes"),
            permission(71, "child-1:n9"),
            wait(json!({ "method": "session/cancel" })),
            wait(json!({ "id": 71, "result": { "outcome": { "outcome": "cancelled" } } })),
            end("cancelled"),
            prompted(),
            permission(72, "n2"),
            chose(72, "yes"),
            wait(plan),
            send(result(json!({ "configOptions": options("plan") }))),
            permission(73, "n3"),
            chose(73, "no"),
            // The second prompt was the fourth request.
            send(json!({ "jsonrpc": "2.0", "id": 4, "result": { "stopReason": "end_turn" } })),
        ];
        vec![script(steps)]
    });
    let (agy, mut events) = fake.open(launch(fake.path())).await;
    let asked = |event: &Event| matches!(event, Event::Asked(_));
    agy.send(prompt("a", "go")).await.unwrap();
    let Event::Asked(ask) = events.until(SOON, asked).await else { panic!() };
    assert_eq!(ask.call_id.as_deref(), Some("s1:0"), "the call it belongs to");
    let AskKind::Permission { input, can_always, .. } = &ask.kind else { panic!() };
    assert_eq!((input.value()["command"].as_str(), *can_always), (Some("rm x"), false));
    let (id, approve) = (ask.id.clone(), Decision::Approve { always: false });
    agy.decide(id.clone(), approve.clone()).await.unwrap();
    let again = agy.decide(id, approve).await.unwrap_err();
    assert_eq!(again.kind(), base::Kind::Conflict);

    let Event::Asked(ask) = events.until(SOON, asked).await else { panic!() };
    assert_eq!(ask.agent_id.as_deref(), Some("child-1"));
    agy.interrupt().await.unwrap();
    events.until(SOON, |event| matches!(event, Event::Withdrawn { .. })).await;
    events.until(SOON, ended).await;

    agy.set_permission_mode("bypassPermissions".into()).await.unwrap();
    let from = events.seen.len();
    agy.send(prompt("b", "go")).await.unwrap();
    // The first is granted without a word. Plan mode asks even so.
    agy.set_plan(true).await.unwrap();
    let Event::Asked(ask) = events.until(SOON, asked).await else { panic!() };
    let id = ask.id.clone();
    assert_eq!(events.seen[from..].iter().filter(|event| asked(event)).count(), 1);
    agy.decide(id, Decision::Deny { reason: None }).await.unwrap();
    events.until(SOON, ended).await;
    let unknown = agy.set_permission_mode("auto".into()).await.unwrap_err();
    assert!(unknown.has_code("unknown-mode"), "this account was not offered it");
}

#[tokio::test]
async fn conversations_share_a_process_and_its_death() {
    let fake = Fake::new(|_| {
        let mut other = opened();
        other["sessionId"] = "22222222-bbbb".into();
        let mut first = reply("session/new", vec![result(opened())]);
        first["times"] = 1.into();
        let replies = vec![first, reply("session/new", vec![result(other)])];
        let steps = vec![prompted(), chunk(0, "x"), prompted(), json!({ "exit": 1 })];
        vec![script_with(replies, steps), script(vec![])]
    });
    let (busy, mut busy_events) = fake.open(launch(fake.path())).await;
    let (_idle, mut idle_events) = fake.open(launch(fake.path())).await;
    assert_eq!(fake.requests(1, "session/new").len(), 2, "one process for both");
    busy.send(prompt("a", "go")).await.unwrap();
    let error = busy.steer(prompt("b", "more")).await;
    assert!(matches!(error, Err(SendError::Unknown(_))), "{error:?}");
    assert!(!closed(&mut busy_events).await, "a turn was lost");
    assert!(closed(&mut idle_events).await, "nothing was");
    // The next one starts a new process.
    let _third = fake.open(launch(fake.path())).await;
    assert_eq!(fake.requests(2, "initialize").len(), 1);
}

#[tokio::test]
async fn missing_outdated_and_signed_out_are_states_of_the_catalog() {
    let fake = Fake::new(|_| {
        let old = json!({ "steps": [{ "complain": "Error: unexpected argument \"acp\"." }, { "exit": 1 }] });
        let locked = reply("session/new", vec![fault(-32000, "Authentication required")]);
        vec![old, script_with(vec![locked], vec![]), script(vec![])]
    });
    let why = async || fake.agy.catalog(false).await.unwrap().unavailable.clone();
    assert!(why().await.unwrap().contains("agy update"));
    assert!(why().await.unwrap().contains("agy acp --login"));
    let catalog = fake.agy.catalog(false).await.unwrap();
    assert_eq!(catalog.unavailable, None, "signing in is noticed without a restart");
    assert_eq!(catalog.default_model.as_deref(), Some("neon"));
    let efforts = ["low", "high"].map(String::from).to_vec();
    assert_eq!(catalog.models[0].efforts, Some(efforts));
    fake.agy.catalog(false).await.unwrap();
    assert_eq!(fake.requests(3, "session/new").len(), 1, "remembered");

    let empty = testkit::folder().unwrap();
    let environment = environment(empty.path(), &[("PATH", empty.path().into())]);
    let agy = antigravity::Antigravity::new(environment, &base::Life::new());
    assert!(agy.catalog(false).await.unwrap().unavailable.as_ref().unwrap().contains("Install"));
}

#[tokio::test]
async fn a_lost_conversation_and_a_missing_choice_are_named() {
    let fake = Fake::new(|_| {
        let unreadable = fault(-32603, "Failed to read session x; retry");
        vec![script_with(vec![reply("session/resume", vec![unreadable])], vec![])]
    });
    let saved = Saved { native_id: "x".into(), state: None, cwd: fake.path().into() };
    let (events, _recorder) = Recorder::new();
    let gone = Launch { saved: Some(saved), ..launch(fake.path()) };
    let error = fake.agy.start(gone, events).await.err().unwrap();
    assert!(error.has_code("no-history"));
    let (agy, _events) = fake.open(launch(fake.path())).await;
    agy.select(Selection { model: Some("gone".into()), ..Selection::default() }).await.unwrap();
    let SendError::Refused(error) = agy.send(prompt("a", "x")).await.unwrap_err() else { panic!() };
    assert!(error.has_code("unknown-model"));
    assert!(fake.requests(1, "session/prompt").is_empty());
}

#[tokio::test]
async fn one_answer_leaves_nothing_behind() {
    let fake = Fake::new(|_| {
        let set = json!({ "configOptions": options("default") });
        let replies = vec![reply("session/set_config_option", vec![result(set)])];
        let asks = permission(5, "n");
        let steps = vec![
            prompted(),
            asks,
            wait(json!({ "id": 5, "result": { "outcome": { "outcome": "cancelled" } } })),
            chunk(1, "Thinking"),
            chunk(2, "\n\nA ti"),
            chunk(2, "tle"),
            end("end_turn"),
        ];
        // The second start deletes what the first left behind.
        vec![script_with(replies, steps), json!({ "steps": [{ "exit": 0 }] })]
    });
    let shot = OneShot {
        prompt: "Name it".into(),
        cwd: fake.path().into(),
        model: None,
        limit: SOON,
    };
    assert_eq!(fake.agy.complete(shot).await.unwrap(), "A title");
    let set: Vec<_> = fake.requests(1, "session/set_config_option").iter()
        .map(|request| request["params"]["value"].clone()).collect();
    assert_eq!(set, ["flash", "low"], "the quick model with little effort");
    let cwd = fake.requests(1, "session/new").pop().unwrap()["params"]["cwd"].clone();
    assert!(!Path::new(cwd.as_str().unwrap()).exists());
    fake.agy.shutdown().await;
    let args = fake.received(2)[0]["args"].clone();
    // One session was for the catalog, one for the answer.
    assert_eq!(args, json!(["conversations", "clean", "--yes", ID, ID]));
}

#[tokio::test]
async fn commands_come_from_an_announcement() {
    let fake = Fake::new(|_| {
        let list = json!([{ "name": "compact", "description": "Shorten", "input": { "hint": "" } }]);
        let announce = json!({ "sessionUpdate": "available_commands_update", "availableCommands": list });
        let params = json!({ "sessionId": ID, "update": announce });
        let note = json!({ "jsonrpc": "2.0", "method": "session/update", "params": params });
        vec![script_with(vec![reply("session/new", vec![result(opened()), note])], vec![])]
    });
    let commands = fake.agy.commands(fake.path().into()).await.unwrap();
    assert_eq!((commands.len(), commands[0].name.as_str()), (1, "compact"));
    assert_eq!(commands[0].argument_hint, None);
    fake.agy.commands(fake.path().into()).await.unwrap();
    assert_eq!(fake.requests(1, "session/new").len(), 1, "known while the process runs");
}
