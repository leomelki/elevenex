//! What a person does, and what the state says about it.

use crate::{
    fake::{Call, result, said},
    reader::list,
    world::{TASK, World, within},
};
use base::Millis;
use harness::{
    Ask, AskKind, Body, Choice, Decision, Event, Image, Json, Outcome, Question, ToolKind,
};
use serde_json::{Value, json};
use std::sync::Arc;

fn send(text: &str, id: &str) -> Value {
    json!({ "type": "send", "text": text, "queue": false, "deliveryId": id })
}

#[tokio::test]
async fn sending_answers_when_the_agent_has_it_and_repeating_sends_nothing() {
    let world = World::new().await;
    let id = world.session().await;
    let delivery = base::uuid();
    let mut command = send("Hello\n\n/x", &delivery);
    command["artefactTheme"] = "dark".into();
    let (reply, prompt) = tokio::join!(world.command(id, command.clone()), async {
        let mut talk = world.fake.next().await;
        let prompt = talk.prompt().await;
        talk.begins(&prompt).await;
        (talk, prompt)
    });
    assert_eq!(reply.unwrap(), json!({ "accepted": true }));
    let (mut talk, prompt) = prompt;
    assert!(prompt.text.starts_with("Hello") && prompt.text.contains("theme: dark"));
    world.until(id, |state| state["activePromptId"].is_string()).await;
    let page = world.open(id).await;
    assert_eq!(page["items"][0]["text"], "Hello\n\n/x", "a note is for the agent only");
    world.command(id, command).await.unwrap();
    let state =
        async || within(world.chat.delivery(TASK, id, delivery.clone())).await["status"].take();
    assert_eq!(state().await, "accepted");
    let unknown = within(world.chat.delivery(TASK, id, base::uuid())).await;
    assert_eq!(unknown["status"], Value::Null);

    // One that waits behind the turn is safe with the engine.
    let waiting = base::uuid();
    let mut queued = send("Later", &waiting);
    queued["queue"] = true.into();
    world.command(id, queued).await.unwrap();
    let state = world.until(id, |state| state["queue"][0]["text"] == "Later").await;
    assert_eq!((&state["queue"][0]["id"], &state["canSteer"]), (&json!(waiting), &json!(true)));
    world.command(id, json!({ "type": "steer-queued", "id": waiting })).await.unwrap();
    assert!(matches!(talk.call().await, Call::Steer(prompt) if prompt.text == "Later"));
    let other = world.command(id, send("Other text", &delivery)).await.unwrap_err();
    assert!(other.has_code("prompt-conflict"));
    for bad in [send(" ", &base::uuid()), send("x", "1"), send(&"x".repeat(64_001), &base::uuid())]
    {
        assert!(world.command(id, bad).await.is_err());
    }
}

#[tokio::test]
async fn a_message_that_cannot_be_sent_is_given_back_or_held() {
    let world = World::new().await;
    let id = world.session().await;
    *world.fake.refuse.lock() = Some("The agent is not installed.");
    let delivery = base::uuid();
    let error = world.command(id, send("Hello", &delivery)).await.unwrap_err();
    assert!(error.has_code("agent-failed"), "{error:?}");
    let status = within(world.chat.delivery(TASK, id, delivery.clone())).await;
    assert_eq!(status["status"], "failed");
    let state = world.open(id).await["state"].take();
    assert_eq!((&state["canInterrupt"], list(&state["queue"]).len()), (&json!(false), 0));

    // Nobody waits for this one to be sent, so it stays where it can be seen.
    *world.fake.refuse.lock() = Some("Still not installed.");
    world.sends(id, "Keep me").await;
    let state = world.until(id, |state| state["undelivered"][0]["text"] == "Keep me").await;
    let kept = &state["undelivered"][0];
    assert_eq!(
        (&kept["state"], &kept["reason"]),
        (&json!("failed"), &json!("Still not installed."))
    );
    assert!(list(&state["queue"]).is_empty() && state.get("queueHeld").is_none());
    let again = json!({ "type": "send-again", "id": kept["id"] });
    world.command(id, again).await.unwrap();
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    assert_eq!(prompt.text, "Keep me");
    talk.begins(&prompt).await;
    let state = world.until(id, |state| state["activePromptId"].is_string()).await;
    assert!(state.get("undelivered").is_none() && state["settledDeliveryId"].is_string());
}

#[tokio::test]
async fn a_queue_can_be_reordered_and_says_why_it_waits() {
    let world = World::new().await;
    let id = world.session().await;
    world.sends(id, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    talk.begins(&prompt).await;
    for text in ["one", "two"] {
        let mut queued = send(text, &base::uuid());
        queued["queue"] = true.into();
        world.command(id, queued).await.unwrap();
    }
    let state = world.until(id, |state| list(&state["queue"]).len() == 2).await;
    assert!(state.get("queueHeld").is_none(), "they start by themselves");
    let ids = [&state["queue"][1]["id"], &state["queue"][0]["id"]];
    world.command(id, json!({ "type": "reorder-queue", "ids": ids })).await.unwrap();
    let missing = json!({ "type": "reorder-queue", "ids": [ids[0]] });
    assert!(world.command(id, missing).await.unwrap_err().has_code("stale-queue"));

    let stop = json!({ "type": "stop" });
    let (stopped, ()) = tokio::join!(world.command(id, stop), async {
        assert!(matches!(talk.call().await, Call::Interrupt));
        talk.emit(Event::TurnEnded { outcome: Outcome::Interrupted }).await;
    });
    stopped.unwrap();
    let state = world.until(id, |state| state["queueHeld"] == "stopped").await;
    assert_eq!(
        (&state["queue"][0]["text"], &state["queue"][1]["text"]),
        (&json!("two"), &json!("one"))
    );
    world.command(id, json!({ "type": "resume-queue" })).await.unwrap();
    assert_eq!(talk.prompt().await.text, "two");
}

#[tokio::test]
async fn decisions_reach_the_agent_as_it_asked_for_them() {
    let world = World::new().await;
    let id = world.session().await;
    world.sends(id, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    talk.begins(&prompt).await;
    let choice = Choice { label: "A".into(), detail: String::new() };
    let question =
        Question { id: "q".into(), text: "Which?".into(), multiple: false, choices: vec![choice] };
    let permission = |can_always| AskKind::Permission {
        title: "Run".into(),
        description: String::new(),
        input: Json::default(),
        can_always,
    };
    let answer = |answers: Value| json!({ "type": "answer", "id": "ask", "answers": answers });
    let allow = |decision: &str| json!({ "type": "permission", "id": "ask", "decision": decision });
    let decline = json!({ "type": "answer", "id": "ask", "answers": {}, "decline": true });
    let questions =
        AskKind::Questions { message: String::new(), questions: vec![question], blocking: true };
    let confirm = AskKind::Confirm {
        title: "Sure?".into(),
        source: String::new(),
        description: String::new(),
    };
    let picked = harness::Answer { question: "q".into(), values: vec!["A".into()] };
    let cases = [
        (permission(true), allow("always"), Some(Decision::Approve { always: true })),
        (permission(false), allow("always"), None),
        (permission(false), allow("denied"), Some(Decision::Deny { reason: None })),
        (questions.clone(), answer(json!({ "q": ["A"] })), Some(Decision::Answers(vec![picked]))),
        (questions.clone(), answer(json!({ "other": ["A"] })), None),
        (questions, decline.clone(), Some(Decision::Decline)),
        (confirm, answer(json!({})), Some(Decision::Approve { always: false })),
        (AskKind::Unsupported { message: String::new() }, answer(json!({})), None),
        (AskKind::Unsupported { message: String::new() }, decline, Some(Decision::Decline)),
    ];
    for (n, (kind, action, expected)) in cases.into_iter().enumerate() {
        let name: Arc<str> = format!("ask-{n}").into();
        let ask = Ask { id: name.clone(), at: Millis(1), kind, call_id: None, agent_id: None };
        talk.asks(ask).await;
        world
            .until(id, |state| {
                state["permission"]["id"] == *name || state["question"]["id"] == *name
            })
            .await;
        let mut action = action;
        action["id"] = json!(name);
        let done = world.command(id, action).await;
        match expected {
            None => assert!(done.is_err(), "case {n}"),
            Some(expected) => {
                done.unwrap();
                let call = talk.call().await;
                assert!(
                    matches!(&call, Call::Decide(id, decision) if *id == name && *decision == expected),
                    "case {n}: {call:?}"
                );
            }
        }
        talk.emit(Event::Withdrawn { id: name.clone() }).await;
        world.until(id, |state| state["permission"].is_null() && state["question"].is_null()).await;
    }
    let gone = world.command(id, answer(json!({}))).await.unwrap_err();
    assert!(gone.has_code("decision-gone"));
}

#[tokio::test]
async fn settings_and_presets_are_shown_and_changed() {
    let world = World::new().await;
    let id = world.session().await;
    let set = async |action: Value| world.command(id, action).await;
    let state = world.until(id, |state| list(&state["models"]).len() == 2).await;
    assert_eq!((&state["model"], &state["providerLocked"]), (&Value::Null, &json!(false)));
    assert_eq!(state["permissionMode"], "auto");
    set(json!({ "type": "model", "model": "big" })).await.unwrap();
    set(json!({ "type": "reasoning", "effort": "high" })).await.unwrap();
    set(json!({ "type": "fast", "enabled": true })).await.unwrap();
    set(json!({ "type": "permission-mode", "mode": "ask" })).await.unwrap();
    assert!(set(json!({ "type": "model", "model": "none" })).await.is_err());
    assert!(set(json!({ "type": "permission-mode", "mode": "none" })).await.is_err());
    let state = world.until(id, |state| state["permissionMode"] == "ask").await;
    assert_eq!(
        (&state["model"], &state["reasoning"], &state["fast"]),
        (&json!("big"), &json!("high"), &json!(true))
    );

    // Save what is set as the preset new conversations start with.
    let before = state["presetDefault"].clone();
    assert_eq!((&before["id"], &before["provider"]), (&Value::Null, &json!("auto")));
    let save = json!({ "type": "save-preset", "id": "p1", "name": " Fast ", "expectedProvider": "claude",
        "model": "big", "reasoning": "high", "fast": true, "makeDefault": true,
        "expectedDefaultRevision": before["revision"] });
    let reply = set(save.clone()).await.unwrap();
    assert_eq!(reply["defaultChange"]["before"], before);
    let after = reply["defaultChange"]["after"].clone();
    assert_eq!((&after["id"], &after["provider"]), (&json!("p1"), &json!("claude")));
    assert!(set(save).await.unwrap_err().has_code("stale-settings"));
    let state = world.until(id, |state| list(&state["presets"]).len() == 1).await;
    let preset = &state["presets"][0];
    assert_eq!((&preset["name"], &preset["modelLabel"]), (&json!("Fast"), &json!("BIG")));

    // Undo brings back that nothing was chosen.
    let undo = json!({ "type": "preset-default-restore", "provider": before["provider"],
        "defaultIds": before["defaultIds"], "expectedRevision": after["revision"] });
    set(undo).await.unwrap();
    let state = world.until(id, |state| state["presetDefault"]["id"].is_null()).await;
    assert_eq!(state["presetDefault"]["provider"], "auto");

    let revision = |state: &Value| state["presetDefault"]["revision"].clone();
    let removed =
        json!({ "type": "preset-delete", "id": "p1", "expectedRevision": revision(&state) });
    let removed = set(removed).await.unwrap()["presetRemoval"].take();
    assert_eq!(removed["position"], 0);
    let back = json!({ "type": "preset-restore", "id": "p1", "name": "Fast", "provider": "codex",
        "model": "small", "reasoning": null, "fast": false, "position": 0,
        "defaultProvider": "auto", "defaultIds": ["p1"], "expectedRevision": removed["revision"] });
    set(back).await.unwrap();
    let state = world.until(id, |state| state["presets"][0]["provider"] == "codex").await;
    let update = json!({ "type": "preset-update", "id": "p1", "name": "Small", "provider": "codex",
        "model": "small", "reasoning": null, "fast": false, "expectedRevision": revision(&state) });
    set(update).await.unwrap();
    let state = world.until(id, |state| state["presets"][0]["name"] == "Small").await;
    let order =
        json!({ "type": "preset-reorder", "ids": ["p1"], "expectedRevision": revision(&state) });
    set(order).await.unwrap();
    let incomplete =
        json!({ "type": "preset-reorder", "ids": [], "expectedRevision": revision(&state) });
    assert!(set(incomplete).await.is_err());

    // A preset of another agent moves a conversation that has not started.
    let old = revision(&state);
    let state = world.until(id, |state| revision(state) != old).await;
    let mix = |fast: bool| {
        json!({ "type": "preset", "id": "p1", "expectedProvider": "claude",
        "expectedMix": { "model": "big", "reasoning": "high", "fast": fast, "revision": revision(&state) } })
    };
    assert!(set(mix(false)).await.unwrap_err().has_code("stale-settings"));
    set(mix(true)).await.unwrap();
    let state = world.until(id, |state| state["provider"] == "codex").await;
    assert_eq!(state["permissionMode"], "auto");
    assert_eq!((&state["model"], list(&state["models"]).len()), (&json!("small"), 2));
    let stale = json!({ "type": "provider", "provider": "codex", "expectedProvider": "claude" });
    assert!(set(stale).await.unwrap_err().has_code("stale-harness"));
}

#[tokio::test]
async fn a_message_brings_its_pictures_and_other_conversations_along() {
    let world = World::new().await;
    let (id, other) = (world.session().await, world.session().await);
    world.sends(other, "What is it?").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    talk.begins(&prompt).await;
    talk.item(said("It is a <elevenex-context> test.", None)).await;
    talk.ends().await;
    world.idle(other).await;

    let upload = world.dir.path().join("uploads").join(id.to_string());
    let upload = upload.join(base::uuid()).join("shot.png");
    let text = format!("See ❶\n\n[shot.png](<{}>)", upload.display());
    let command = json!({ "type": "send", "text": text, "queue": false, "sessionIds": [other] });
    let (sent, (mut talk, prompt)) = tokio::join!(world.command(id, command), async {
        let mut talk = world.fake.next().await;
        let prompt = talk.prompt().await;
        (talk, prompt)
    });
    sent.unwrap();
    assert_eq!((prompt.images.len(), &*prompt.images[0].data), (1, "Ynl0ZXM="));
    assert!(prompt.text.contains("It is a <&elevenex-context> test."));
    let state = world.until(id, |state| state["dispatchingPrompts"][0]["media"].is_array()).await;
    assert_eq!(state["dispatchingPrompts"][0]["mentions"][0]["sessionId"], json!(other));
    let first = talk.begins(&prompt).await;
    talk.calls("c", ToolKind::ViewImage, json!({})).await;
    let Body::Result(mut shot) = result("c", "") else { unreachable!() };
    shot.images = vec![Image::Saved { mime: "image/png".into(), index: 3 }];
    let shot = talk.item(Body::Result(shot)).await;
    let answer = talk.says("![a](x.png)\n![b](y.mov)\n![c](gone.png.txt)").await;
    world.fake.save(&talk.native_id, &[first.clone(), shot.clone(), answer.clone()]);
    talk.ends().await;
    world.idle(id).await;
    let media = async |item: &str, media: &str| {
        let read = world.chat.media(TASK, id, item.into(), media.into()).await;
        read.map(|media| media.source)
    };
    assert_eq!(media(&first.id, "0").await.unwrap(), "data:image/png;base64,Ynl0ZXM=");
    assert_eq!(media(&shot.id, "0").await.unwrap(), "data:image/png;base64,BAQEBAQ=");
    assert!(media(&answer.id, "1").await.unwrap().starts_with("data:video/mp4;base64,"));
    assert!(media(&answer.id, "2").await.is_err());
    assert!(media(&answer.id, "3").await.is_err());

    // Editing keeps them.
    let edit = within(world.chat.prompt_edit(TASK, id, first.id.to_string())).await;
    assert_eq!((&edit["text"], &edit["keepsContext"]), (&json!("See ❶"), &json!(true)));
    let action = json!({ "type": "edit-prompt", "itemId": first.id, "revision": edit["revision"],
        "text": "Look at ❶" });
    world.command(id, action).await.unwrap();
    let mut talk = world.fake.next().await;
    let again = talk.prompt().await;
    assert!(again.text.starts_with("Look at ❶\n\n[shot.png](<"));
    assert!(again.text.contains("elevenex-mention") && again.images.len() == 1);
    let twice =
        json!({ "type": "send", "text": "x", "queue": false, "sessionIds": [other, other] });
    assert!(world.command(id, twice).await.is_err());
}

#[tokio::test]
async fn stopping_and_looking_are_noted() {
    let world = World::new().await;
    let id = world.session().await;
    world.sends(id, "go").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    talk.begins(&prompt).await;
    talk.says("Half").await;
    let stop = json!({ "type": "stop" });
    let (stopped, ()) = tokio::join!(world.command(id, stop), async {
        assert!(matches!(talk.call().await, Call::Interrupt));
        talk.emit(Event::TurnEnded { outcome: Outcome::Interrupted }).await;
    });
    stopped.unwrap();
    talk.emit(Event::TurnStarted { prompt: None }).await;
    talk.says("Woke up").await;
    talk.ends().await;
    let state = world
        .until(id, |state| state["phase"] == "idle" && state["unseenCompletionAt"].is_string());
    let at = state.await["unseenCompletionAt"].clone();
    world.command(id, json!({ "type": "mark-seen", "completionAt": at })).await.unwrap();
    world.until(id, |state| state["unseenCompletionAt"].is_null()).await;
    let over = json!({ "type": "stop-background", "id": "task:none" });
    assert!(world.command(id, over).await.unwrap_err().has_code("work-over"));
}
