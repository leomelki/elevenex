use crate::world::{World, session};
use harness::Decision;
use serde_json::{Value, json};
use session::{Envelope, New, SettingsChange};
use std::{sync::Arc, time::Duration};

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn work_goes_out_once_and_its_result_comes_back() {
    let world = World::new().await;
    let work = json!({
        "requestId": "tests", "prompt": "Run the tests", "name": "Tests", "effort": "low", "waitSeconds": 30,
    });
    let made = world.call("create_session", work.clone()).await;
    let child = session(&made["sessionId"]);
    assert_eq!(made["harness"], "fake");
    assert_eq!(made["effort"], "low");
    assert_eq!(made["taskId"], json!(world.task));
    let result = &made["result"];
    assert_eq!(result["status"], "completed", "{made}");
    assert_eq!(result["reply"]["text"], "Done: Run the tests");
    assert_eq!(result["assignmentId"], made["assignmentId"]);

    // The reply was lost, so the agent asks again.
    let again = world.call("create_session", work).await;
    assert_eq!(again["sessionId"], made["sessionId"]);
    let (code, _) =
        world.refused("create_session", json!({ "requestId": "tests", "prompt": "Other" })).await;
    assert_eq!(code, "request-conflict");

    // More work for the same one is an assignment too.
    let more = json!({ "requestId": "more", "sessionId": child, "message": "Again" });
    let sent = world.call("send_session_message", more).await;
    assert!(sent["assignmentId"].is_number() && sent["messageId"].is_string(), "{sent}");
    let done = world.call("await_session_event", json!({ "sessionIds": [child] })).await;
    assert_eq!(done["reply"]["text"], "Done: Again");
    // With its cursor only news count.
    let nothing = json!({ "sessionIds": [child], "cursor": done["cursor"], "waitSeconds": 0 });
    assert_eq!(world.call("await_session_event", nothing).await["event"], "timeout");

    let me = world.call("get_current_session", json!({})).await;
    assert_eq!(me["session"]["sessionId"], json!(world.me));
    assert_eq!(me["delegates"][0]["sessionId"], json!(child));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_child_tells_its_delegator_and_cannot_speak_for_the_person() {
    let world = World::new().await;
    let made = world.call("create_session", json!({ "requestId": "1", "prompt": "hold on" })).await;
    assert_eq!(made["status"], "queued", "nothing is claimed that is not known yet: {made}");
    let child = session(&made["sessionId"]);
    let note = json!({ "requestId": "n", "message": "The port is taken" });
    let sent = world.call_as(child, "send_session_message", note).await.unwrap();
    assert_eq!(sent["sessionId"], json!(world.me));
    assert_eq!(sent["status"], "accepted");
    assert!(sent.get("assignmentId").is_none(), "information is not an assignment");
    world.quiet(world.me).await;
    let read = world.call("read_session", json!({ "sessionId": world.me })).await;
    let expected = format!("Message from session {child}: The port is taken");
    assert!(text(&read["text"]).contains(&expected), "{read}");

    // Nobody but another agent ever wrote to the child.
    let finish = json!({ "taskId": world.task, "userRequested": true });
    let (code, message) = world.call_as(child, "finish_task", finish).await.unwrap_err();
    assert_eq!(code, "needs-user");
    assert!(message.contains("no user has written"), "{message}");
    let stop = json!({ "sessionId": world.me, "userRequested": true });
    assert_eq!(world.call_as(child, "interrupt_session", stop).await.unwrap_err().0, "needs-user");

    // The one that started it may stop it without asking.
    let stopped = world.call("interrupt_session", json!({ "sessionId": child })).await;
    assert_eq!(stopped["cancelled"], 1);
    let status = world.call("session_status", json!({ "sessionId": child })).await;
    assert_eq!(status["lastTurn"]["ended"], "interrupted", "{status}");
}

#[tokio::test(flavor = "multi_thread")]
async fn nobody_acts_on_itself_or_unasked_on_others() {
    let world = World::new().await;
    let me = world.me;
    for (tool, arguments) in [
        ("interrupt_session", json!({ "sessionId": me, "userRequested": true })),
        ("archive_session", json!({ "sessionId": me, "userRequested": true })),
        ("answer_session", json!({ "sessionId": me, "decisionId": "x", "decline": "" })),
        ("await_session_event", json!({ "sessionIds": [me] })),
        ("send_session_message", json!({ "sessionId": me, "message": "x", "requestId": "1" })),
    ] {
        assert_eq!(world.refused(tool, arguments).await.0, "self-target", "{tool}");
    }
    // One that stands alone is not the caller's to direct.
    let alone = json!({ "requestId": "s", "standalone": true, "name": "Notes" });
    let made = world.call("create_session", alone.clone()).await;
    assert_eq!(world.call("create_session", alone).await["sessionId"], made["sessionId"]);
    let id = session(&made["sessionId"]);
    let archive = json!({ "sessionId": id });
    assert_eq!(world.refused("archive_session", archive.clone()).await.0, "needs-user");
    let model = json!({ "sessionId": id, "model": "small" });
    assert_eq!(world.refused("update_session", model).await.0, "not-your-delegate");
    let asked = json!({ "sessionId": id, "userRequested": true });
    assert_eq!(world.call("archive_session", asked).await["status"], "archived");
    let back = json!({ "sessionId": id, "restore": true });
    assert_eq!(world.call("archive_session", back).await["name"], "Notes");
    // Its own name it may change, and nothing else about itself.
    let renamed = world.call("update_session", json!({ "name": "Leading" })).await;
    assert_eq!(renamed["name"], "Leading");
    let effort = world.refused("update_session", json!({ "effort": "high" })).await;
    assert_eq!(effort.0, "not-your-delegate");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_question_can_be_answered_and_a_permission_only_declined() {
    let world = World::new().await;
    let ask = async |request: &str, prompt: &str| {
        let work = json!({ "requestId": request, "prompt": prompt, "waitSeconds": 30 });
        let made = world.call("create_session", work).await;
        assert_eq!(made["result"]["status"], "waiting", "{made}");
        made
    };
    let made = ask("q", "a question please").await;
    let child = made["sessionId"].clone();
    let decision = &made["result"]["decision"];
    assert_eq!(decision["questions"][0]["choices"], json!(["Red", "Blue"]));
    let id = &decision["decisionId"];
    let both = json!({ "sessionId": child, "decisionId": id, "answers": [["Red"], ["Blue"]] });
    let (code, message) = world.refused("answer_session", both).await;
    assert_eq!(code, "invalid-arguments");
    assert!(message.contains("one list for each of the 1 questions"), "{message}");
    let answer = json!({ "sessionId": child, "decisionId": id, "answers": [["Blue"]] });
    world.call("answer_session", answer.clone()).await;
    let done = world.call("await_session_event", json!({ "sessionIds": [child] })).await;
    assert_eq!(done["status"], "completed", "{done}");
    assert_eq!(world.refused("answer_session", answer).await.0, "decision-gone");

    let made = ask("p", "ask permission").await;
    let (child, id) = (&made["sessionId"], &made["result"]["decision"]["decisionId"]);
    let allow = json!({ "sessionId": child, "decisionId": id, "answers": [["yes"]] });
    assert_eq!(world.refused("answer_session", allow).await.0, "needs-user");
    let decline = json!({ "sessionId": child, "decisionId": id, "decline": "Keep the folder" });
    world.call("answer_session", decline).await;
    world.quiet(session(child)).await;
    let decided = world.fake.decided.lock().clone();
    assert!(matches!(&decided[0], Decision::Answers(answers) if answers[0].values == ["Blue"]));
    assert_eq!(decided[1], Decision::Deny { reason: Some("Keep the folder".into()) });
}

#[tokio::test(flavor = "multi_thread")]
async fn waiting_can_stop_while_the_work_goes_on() {
    let world = Arc::new(World::new().await);
    let work = json!({ "requestId": "1", "prompt": "hold this", "waitSeconds": 60 });
    let body = world.body("tools/call", json!({ "name": "create_session", "arguments": work }));
    // The client hangs up in the middle of the call.
    let hung_up = tokio::time::timeout(Duration::from_secs(1), world.ask(world.me, &body)).await;
    assert!(hung_up.is_err());
    let made =
        world.call("create_session", json!({ "requestId": "1", "prompt": "hold this" })).await;
    let child = session(&made["sessionId"]);
    let waiting = {
        let world = world.clone();
        tokio::spawn(async move {
            world.call("await_session_event", json!({ "sessionIds": [child] })).await
        })
    };
    world.until(child, |now| now.turn.phase == session::Phase::Running).await;
    world.fake.release.notify_one();
    let done = tokio::time::timeout(Duration::from_secs(20), waiting).await.unwrap().unwrap();
    assert_eq!(done["reply"]["text"], "Done: hold this");
}

#[tokio::test(flavor = "multi_thread")]
async fn several_that_finish_together_are_all_told() {
    let world = World::new().await;
    let mut ids = Vec::new();
    for (request, prompt) in [("1", "hold a"), ("2", "hold b"), ("3", "break")] {
        let work = json!({ "requestId": request, "prompt": prompt });
        ids.push(session(&world.call("create_session", work).await["sessionId"]));
    }
    for id in &ids[..2] {
        world.until(*id, |now| now.turn.phase == session::Phase::Running).await;
    }
    world.quiet(ids[2]).await;
    let failed = world.call("await_session_event", json!({ "sessionIds": ids })).await;
    assert_eq!((&failed["status"], &failed["sessionId"]), (&json!("failed"), &json!(ids[2])));
    assert_eq!(failed["reply"]["text"], "Out of credit");
    world.fake.release.notify_waiters();
    for id in &ids[..2] {
        world.quiet(*id).await;
    }
    let told = world.call("await_session_event", json!({ "sessionIds": ids[..2] })).await;
    let mut done = vec![told["sessionId"].clone()];
    done.extend(told["also"].as_array().into_iter().flatten().map(|t| t["sessionId"].clone()));
    while done.len() < 2 {
        let left: Vec<_> = ids[..2].iter().filter(|id| !done.contains(&json!(id))).collect();
        let more = world.call("await_session_event", json!({ "sessionIds": left })).await;
        done.push(more["sessionId"].clone());
    }
    done.sort_by_key(Value::as_i64);
    assert_eq!(done, [json!(ids[0]), json!(ids[1])]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_transcript_is_read_in_parts_and_searched() {
    let world = World::new().await;
    for turn in 1..=6 {
        world.person_says(world.me, &format!("Turn {turn} {}", "word ".repeat(60))).await;
    }
    let last = json!({ "sessionId": world.me, "maxChars": 1000 });
    // While it counts as running, the last row is given again: it may still grow.
    let page = loop {
        let page = world.call("read_session", last.clone()).await;
        if page.get("running").is_none() {
            break page;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    };
    assert!(text(&page["text"]).contains("Turn 6") && !text(&page["text"]).contains("Turn 4"));
    assert!(text(&page["text"]).contains("(1 step)"), "{page}");
    // Back to the beginning, without a gap and without anything twice.
    let mut all = vec![text(&page["text"]).to_owned()];
    let mut older = page["older"].clone();
    while !older.is_null() {
        let next = json!({ "sessionId": world.me, "maxChars": 1000, "older": older });
        let page = world.call("read_session", next).await;
        all.push(text(&page["text"]).to_owned());
        older = page["older"].clone();
    }
    all.reverse();
    let all = all.join("\n\n");
    for turn in 1..=6 {
        assert_eq!(all.matches(&format!("User: Turn {turn} ")).count(), 1, "{all}");
        assert_eq!(all.matches(&format!("Agent: Done: Turn {turn} ")).count(), 1);
    }
    assert!(all.starts_with("User: hello"));

    // Later only what is new.
    world.person_says(world.me, "One more thing").await;
    let new = json!({ "sessionId": world.me, "newer": page["newer"], "detail": "steps" });
    let page = world.call("read_session", new).await;
    let expected = "User: One more thing\n\n- Bash: cargo test\n\nAgent: Done: One more thing";
    assert_eq!(page["text"], expected);
    assert_eq!(page["returnedTurns"], 1);

    let search = json!({ "sessionId": world.me, "query": "suite_alpha", "limit": 5 });
    let found = world.call("grep_session", search).await;
    let matches = found["matches"].as_array().unwrap();
    assert_eq!((matches.len(), &matches[0]["in"]), (5, &json!("result")));
    let rest = json!({ "sessionId": world.me, "query": "suite_alpha", "older": found["older"] });
    let rest = world.call("grep_session", rest).await;
    assert_eq!(rest["matches"].as_array().unwrap().len(), 3);
    assert!(rest.get("older").is_none());
    let around = json!({ "sessionId": world.me, "around": matches[4]["id"], "detail": "full" });
    let around = world.call("read_session", around).await;
    assert!(text(&around["text"]).contains("result: 14 tests passed"), "{around}");
    let gone = json!({ "sessionId": world.me, "older": "nothing" });
    assert_eq!(world.refused("read_session", gone).await.0, "stale-cursor");
}

#[tokio::test(flavor = "multi_thread")]
async fn copies_and_mentions_carry_what_was_said() {
    let world = World::new().await;
    world.person_says(world.me, "The key is 42").await;
    let read = world.call("read_session", json!({ "sessionId": world.me, "ids": true })).await;
    let shown = text(&read["text"]);
    let line = shown.lines().find(|line| line.contains("User: The key")).unwrap();
    let id = line[1..].split(']').next().unwrap();
    let copy = json!({ "requestId": "c", "sessionId": world.me, "messageId": id, "cut": "before" });
    let made = world.call("fork_session", copy.clone()).await;
    assert_eq!(world.call("fork_session", copy).await["sessionId"], made["sessionId"]);
    let read = world.call("read_session", json!({ "sessionId": made["sessionId"] })).await;
    assert_eq!(read["text"], "User: hello\n\n(1 step)\n\nAgent: Done: hello");

    let work = json!({
        "requestId": "m", "prompt": "Use it", "mentionSessionIds": [world.me], "waitSeconds": 30,
    });
    let child = world.call("create_session", work).await["sessionId"].clone();
    let files = world.fake.files.lock().clone();
    let told = files.values().flatten().find_map(|item| match &item.body {
        harness::Body::User(message) => {
            let envelope = Envelope::decode(&message.text);
            (envelope.text == "Use it").then_some(envelope)
        }
        _ => None,
    });
    let mention = &told.unwrap().mentions[0];
    assert_eq!(mention.session, world.me);
    assert!(mention.snapshot.contains("The key is 42") && !child.is_null(), "{mention:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn planning_leaves_everything_as_it_is() {
    let world = World::new().await;
    let plan = SettingsChange { plan: Some(true), ..SettingsChange::default() };
    world.sessions.configure(world.me, plan, None).await.unwrap();
    for (tool, arguments) in [
        ("create_session", json!({ "requestId": "1", "prompt": "x" })),
        ("create_task", json!({ "requestId": "1", "name": "x" })),
        ("run_terminal", json!({ "requestId": "1", "command": "echo x" })),
        ("finish_task", json!({ "taskId": world.task, "userRequested": true })),
    ] {
        assert_eq!(world.refused(tool, arguments).await.0, "plan-mode", "{tool}");
    }
    world.call("get_task", json!({})).await;
    let save = json!({ "id": "plan", "title": "Plan", "format": "markdown", "content": "# Plan" });
    assert_eq!(world.call("save_task_artefact", save).await["revision"], 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn agents_and_their_models_are_listed() {
    let world = World::new().await;
    let all = world.call("list_agent_harnesses", json!({})).await;
    assert_eq!(all["harnesses"].as_array().unwrap().len(), 3);
    let one = world.call("list_agent_harnesses", json!({ "harness": "other" })).await;
    assert_eq!(
        one["models"][0],
        json!({ "id": "big", "label": "BIG", "efforts": ["low", "high"] })
    );
    let (_, message) = world.refused("list_agent_harnesses", json!({ "harness": "cursor" })).await;
    assert_eq!(message, "`harness` must be one of fake, other, free.");
    let query = json!({ "harness": "other", "query": "SMA" });
    let found = world.call("list_agent_harnesses", query).await;
    assert_eq!(found["models"].as_array().unwrap().len(), 1);
    let work = json!({ "requestId": "1", "prompt": "x", "model": "huge" });
    assert_eq!(world.refused("create_session", work).await.0, "unknown-model");
}

#[tokio::test(flavor = "multi_thread")]
async fn nobody_gains_freedom_through_another_agent() {
    let world = World::new().await;
    let free = json!({ "requestId": "1", "prompt": "x", "harness": "free" });
    assert_eq!(world.refused("create_session", free).await.0, "needs-user");
    let asked =
        json!({ "requestId": "1", "prompt": "x", "harness": "free", "userRequested": true });
    assert_eq!(world.call("create_session", asked).await["harness"], "free");

    // The person let agents do anything elsewhere, and this one has to ask.
    let anything =
        SettingsChange { permission_mode: Some("bypassPermissions".into()), ..Default::default() };
    for harness in ["fake", "other"] {
        let new = New {
            task: world.task,
            name: None,
            harness: Some(harness.into()),
            selection: None,
            parent: None,
        };
        let trusted = world.sessions.create(new).await.unwrap().id;
        world.sessions.configure(trusted, anything.clone(), None).await.unwrap();
        world.person_says(trusted, "Do as you like").await;
    }
    let mode = async |caller, request: &str, harness: &str, standalone: bool| {
        let work = json!({
            "requestId": request, "prompt": "x", "harness": harness, "standalone": standalone,
        });
        let made = world.call_as(caller, "create_session", work).await.unwrap();
        world.call("session_status", json!({ "sessionId": made["sessionId"] })).await
            ["permissionMode"]
            .clone()
    };
    for (request, harness, standalone) in
        [("2", "fake", false), ("3", "other", false), ("4", "fake", true), ("5", "other", true)]
    {
        let mode = mode(world.me, request, harness, standalone).await;
        assert_ne!(mode, "bypassPermissions", "{harness}, standalone: {standalone}");
    }
    // One that may do anything itself passes that on.
    world.sessions.configure(world.me, anything, None).await.unwrap();
    assert_eq!(mode(world.me, "6", "other", false).await, "bypassPermissions");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lead_chooses_among_agents_without_gaining_freedom() {
    let world = World::new().await;
    let sessions = &world.sessions;
    let text = |text: &str| Some(text.to_owned());
    // One that never asks is not offered to a lead that has to.
    let roster = sessions.roster(world.me).await;
    assert_eq!(
        roster.lines().collect::<Vec<_>>(),
        ["- fake: big (low high), small (low high)", "- other: big (low high), small (low high)"]
    );
    let refused = sessions.choose_agent(world.me, text("free"), None, None).await.unwrap_err();
    assert!(refused.has_code("more-access"), "{refused:?}");
    let refused = sessions.choose_agent(world.me, text("cursor"), None, None).await.unwrap_err();
    assert!(refused.message().ends_with("Choose one of fake, other, free."), "{refused:?}");

    // The person let the other agent do anything. Its workers still ask, like their lead.
    let new = |harness: Option<String>| New {
        task: world.task,
        name: None,
        harness,
        selection: None,
        parent: None,
    };
    let anything =
        SettingsChange { permission_mode: text("bypassPermissions"), ..Default::default() };
    let trusted = sessions.create(new(text("other"))).await.unwrap().id;
    sessions.configure(trusted, anything.clone(), None).await.unwrap();
    world.person_says(trusted, "Do as you like").await;
    let (harness, selection) =
        sessions.choose_agent(world.me, text("other"), text("small"), text("low")).await.unwrap();
    let worker = sessions.create(new(text("fake"))).await.unwrap().id;
    sessions.staff(world.me, worker, &harness, selection).await.unwrap();
    let now = sessions.snapshot(worker).await.unwrap();
    let chosen = &now.settings.selection;
    assert_eq!(
        (&*now.harness, chosen.model.as_deref(), chosen.effort.as_deref()),
        ("other", Some("small"), Some("low"))
    );
    assert_eq!(now.settings.permission_mode, None);
    sessions.check_worker(world.me, worker).await.unwrap();

    // Nobody waits for an agent that does not say what it has.
    world.fake.silent.store(true, std::sync::atomic::Ordering::SeqCst);
    let began = std::time::Instant::now();
    let roster = sessions.roster(world.me).await;
    assert!(began.elapsed() < Duration::from_secs(2), "{:?}", began.elapsed());
    assert!(roster.starts_with("- fake: models not listed yet"), "{roster}");
    assert!(roster.contains("- other: big"), "{roster}");
    world.fake.silent.store(false, std::sync::atomic::Ordering::SeqCst);

    // A lead without limits may use them all.
    sessions.configure(world.me, anything, None).await.unwrap();
    assert!(sessions.roster(world.me).await.contains("- free: "));
    sessions.choose_agent(world.me, text("free"), None, None).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn the_same_request_twice_at_once_is_one() {
    let world = World::new().await;
    let alone = json!({ "requestId": "a", "standalone": true, "prompt": "Look", "name": "One" });
    let task = json!({ "requestId": "a", "name": "Twice" });
    for (tool, id, arguments) in
        [("create_session", "sessionId", alone), ("create_task", "taskId", task)]
    {
        let (one, two, three) = tokio::join!(
            world.call(tool, arguments.clone()),
            world.call(tool, arguments.clone()),
            world.call(tool, arguments),
        );
        assert_eq!(one[id], two[id], "{tool}");
        assert_eq!(two[id], three[id], "{tool}");
    }
    let sessions = world.call("list_sessions", json!({})).await;
    assert_eq!(sessions["sessions"].as_array().unwrap().len(), 2, "{sessions}");
    assert_eq!(world.call("list_tasks", json!({})).await["tasks"].as_array().unwrap().len(), 2);
}
