//! What the real program does too rarely, too quickly or not on request:
//! dying at the wrong moment, crossing messages, refusing, staying silent.

// A test that cannot go on should stop there.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use base::Millis;
use common::{
    SOON,
    fake::{
        Fake, assistant, done, lifecycle, permission, prompted, say, steps, stream, system, turn,
        wait, writing,
    },
    launch, prompt, shown, texts,
};
use harness::{
    Conversation, Decision, Event, Events, Harness, Launch, Mcp, Outcome, PromptImage, QuotaStatus,
    Saved, Selection, SendError, Settings, WorkStatus, testing::Recorder,
};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};

struct Talk {
    conversation: Arc<dyn Conversation>,
    events: Recorder,
}
impl Talk {
    async fn new(fake: &Fake) -> Self {
        Self::launched(fake, launch(fake.folder.path())).await
    }
    async fn launched(fake: &Fake, launch: Launch) -> Self {
        let (events, recorder) = Recorder::new();
        let conversation = fake.claude.start(launch, events).await.unwrap();
        Self { conversation, events: recorder }
    }
    async fn until(&mut self, wanted: impl Fn(&Event) -> bool) -> &Event {
        self.events.until(SOON, wanted).await
    }
    async fn outcome(&mut self) -> Outcome {
        match self.until(|event| matches!(event, Event::TurnEnded { .. })).await {
            Event::TurnEnded { outcome } => outcome.clone(),
            _ => unreachable!(),
        }
    }
    async fn settings(&mut self) -> Settings {
        match self.until(|event| matches!(event, Event::Settings(_))).await {
            Event::Settings(settings) => settings.clone(),
            _ => unreachable!(),
        }
    }
    async fn closed(&mut self) -> Result<(), base::Error> {
        self.until(|event| matches!(event, Event::Closed(_))).await;
        match self.events.seen.pop() {
            Some(Event::Closed(result)) => result,
            _ => unreachable!(),
        }
    }
}

fn text(text: &str) -> Value {
    json!({ "type": "text", "text": text })
}
fn started(task: &str, background: bool) -> Value {
    system(
        "task_started",
        json!({ "task_id": task, "tool_use_id": "t1", "description": "Watch",
                                   "task_type": "local_bash", "is_backgrounded": background }),
    )
}
fn background(tasks: &[&str]) -> Value {
    let task =
        |id: &&str| json!({ "task_id": id, "task_type": "local_bash", "description": "Watch" });
    let tasks: Vec<_> = tasks.iter().map(task).collect();
    system("background_tasks_changed", json!({ "tasks": tasks }))
}

// Starting

#[tokio::test]
async fn says_why_it_could_not_start() {
    let gone = json!({ "silent": ["initialize"], "steps": [
        say(json!({ "type": "result", "is_error": true,
                    "errors": ["No conversation found with session ID: x"] })),
        { "exit": 1, "stderr": "No conversation found" },
    ] });
    let crash =
        json!({ "silent": ["initialize"], "steps": [{ "exit": 3, "stderr": "bad config" }] });
    let account = |account: Value, version: &str| json!({ "answers": { "initialize": { "account": account, "claude_code_version": version } } });
    let signed_out =
        account(json!({ "apiProvider": "firstParty", "tokenSource": "none" }), "2.1.356");
    let cloud = account(json!({ "apiProvider": "bedrock", "tokenSource": "none" }), "2.1.356");
    let outdated = account(json!({ "subscriptionType": "max" }), "2.0.1");
    for (script, code, words) in [
        (gone, Some("conversation-missing"), "could not be found"),
        (crash, Some("agent-start"), "bad config"),
        (signed_out, Some("agent-signed-out"), "claude auth login"),
        (outdated, Some("agent-outdated"), "claude update"),
        (cloud, None, ""),
    ] {
        let fake = Fake::new(script);
        let (events, _recorder) = Recorder::new();
        let result = fake.claude.start(launch(fake.folder.path()), events).await;
        match (result, code) {
            (Ok(_), None) => {}
            (Err(error), Some(code)) => {
                assert_eq!(error.code_str(), Some(code), "{error:?}");
                assert!(error.message().contains(words), "{error:?}");
            }
            (result, _) => panic!("{:?} {code:?}", result.err()),
        }
    }
}

#[tokio::test]
async fn giving_up_on_a_start_ends_the_process() {
    let fake = Fake::new(json!({ "silent": ["initialize"], "beat": true, "linger": true }));
    let start = fake.claude.start(launch(fake.folder.path()), Events::channel().0);
    assert!(tokio::time::timeout(Duration::from_secs(2), start).await.is_err());
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!fake.is_alive().await);
}

#[tokio::test]
async fn hands_over_everything_and_keeps_the_token_to_the_pipe() {
    let fake = Fake::new(json!({}));
    let mut launch = launch(fake.folder.path());
    launch.selection =
        Selection { model: Some("haiku".into()), effort: Some("low".into()), fast: true };
    launch.permission_mode = Some("acceptEdits".into());
    launch.plan = true;
    launch.instructions = Some("Be\nbrief.".into());
    launch.extra_dirs = vec![fake.folder.path().join("more files")];
    launch.mcp = Some(Mcp { url: "http://127.0.0.1:1/mcp".into(), token: "secret".into() });
    let state = json!({ "config": fake.folder.path().join("config") });
    launch.saved = Some(Saved {
        native_id: "abc".into(),
        state: Some(harness::Json::from_value(&state)),
        cwd: launch.cwd.clone(),
    });
    let _talk = Talk::launched(&fake, launch).await;
    let arguments = fake.arguments();
    for wanted in ["--resume=abc", "--model=haiku", "--effort=low", "--permission-mode=acceptEdits"]
    {
        assert!(arguments.iter().any(|argument| argument == wanted), "{arguments:?}");
    }
    assert!(arguments.iter().any(|argument| argument.ends_with("more files")));
    assert!(!arguments.concat().contains("secret"));
    assert_eq!(fake.requests("initialize")[0]["appendSystemPrompt"], "Be\nbrief.");
    assert_eq!(fake.requests("set_permission_mode")[0]["mode"], "plan");
    assert_eq!(fake.requests("apply_flag_settings")[0]["settings"]["fastMode"], true);
    let server = &fake.requests("mcp_set_servers")[0]["servers"]["elevenex"];
    assert_eq!(server["headers"]["Authorization"], "Bearer secret");
}

#[tokio::test]
async fn a_conversation_from_another_config_folder_is_not_started_empty() {
    let fake = Fake::new(json!({}));
    let mut launch = launch(fake.folder.path());
    launch.saved = Some(Saved { native_id: "abc".into(), state: None, cwd: launch.cwd.clone() });
    let result = fake.claude.start(launch, Events::channel().0).await;
    assert!(result.err().unwrap().has_code("config-folder-changed"));
}

#[tokio::test]
async fn unreachable_tools_are_mentioned_but_do_not_prevent_the_conversation() {
    let fake = Fake::new(json!({ "answers": {
        "mcp_set_servers": { "added": ["elevenex"], "errors": { "elevenex": "ECONNREFUSED" } } } }));
    let mut launch = launch(fake.folder.path());
    launch.mcp = Some(Mcp { url: "http://127.0.0.1:1/mcp".into(), token: "secret".into() });
    let mut talk = Talk::launched(&fake, launch).await;
    talk.until(|event| matches!(event, Event::Item(_))).await;
    let shown = shown(&talk.events.seen);
    assert_eq!(texts(&shown), ["* Elevenex's tools are not available in this conversation"]);
}

// Prompts

#[tokio::test]
async fn a_prompt_lost_with_the_process_is_unknown_and_later_ones_are_refused() {
    let fake =
        Fake::new(steps([vec![prompted(), json!({ "exit": 1, "stderr": "out of memory" })]]));
    let mut talk = Talk::new(&fake).await;
    let lost = talk.conversation.send(prompt("Hi.")).await.unwrap_err();
    assert!(matches!(lost, SendError::Unknown(_)), "{lost:?}");
    let error = talk.closed().await.unwrap_err();
    assert!(error.message().contains("out of memory"), "{error:?}");
    let refused = talk.conversation.send(prompt("Hi.")).await.unwrap_err();
    assert!(matches!(refused, SendError::Refused(_)), "{refused:?}");
}

#[tokio::test]
async fn a_prompt_is_taken_once_it_is_queued() {
    let fake = Fake::new(steps([
        vec![prompted(), lifecycle("$prompt1", "queued"), json!({ "sleep": 300 })],
        vec![lifecycle("$prompt1", "cancelled")],
        vec![prompted(), lifecycle("$prompt2", "cancelled")],
    ]));
    let mut talk = Talk::new(&fake).await;
    let first = prompt("Hi.");
    talk.conversation.send(first.clone()).await.unwrap();
    // Whoever sent it waits for a turn, so it gets one that ends at once.
    let start = talk.until(|event| matches!(event, Event::TurnStarted { .. })).await;
    assert!(matches!(start, Event::TurnStarted { prompt: Some(id) } if *id == first.id));
    assert_eq!(talk.outcome().await, Outcome::Interrupted);

    let refused = talk.conversation.send(prompt("Hi.")).await.unwrap_err();
    assert!(matches!(refused, SendError::Refused(_)), "{refused:?}");
}

#[tokio::test]
async fn images_go_along_with_the_text() {
    let fake = Fake::new(steps([turn("$prompt1").to_vec()]));
    let mut talk = Talk::new(&fake).await;
    let mut prompt = prompt("");
    prompt.images = vec![PromptImage { mime: "image/png".into(), data: "AAAA".into() }];
    talk.conversation.send(prompt.clone()).await.unwrap();
    talk.until(|event| matches!(event, Event::PromptSeen { .. })).await;
    let message = fake.log().into_iter().find(|line| line["type"] == "user").unwrap();
    assert_eq!(message["uuid"], &*prompt.id);
    let image = json!([{ "type": "image", "source":
        { "type": "base64", "media_type": "image/png", "data": "AAAA" } }]);
    assert_eq!(message["message"]["content"], image);
}

#[tokio::test]
async fn stopping_also_withdraws_what_an_older_version_leaves_queued() {
    let mut script = steps([
        turn("$prompt1").to_vec(),
        vec![prompted(), lifecycle("$prompt2", "queued")],
        vec![wait(json!({ "request": { "subtype": "interrupt" } }))],
        vec![say(json!({ "type": "control_response", "response": { "subtype": "success",
            "request_id": "$request",
            "response": { "still_queued": ["$prompt2", "somebody-elses"] } } }))],
        vec![say(json!({ "type": "result", "is_error": true,
                         "terminal_reason": "aborted_streaming", "errors": ["[internal]"] }))],
    ]);
    script["silent"] = json!(["interrupt"]);
    let fake = Fake::new(script);
    let mut talk = Talk::new(&fake).await;
    talk.conversation.send(prompt("Work.")).await.unwrap();
    talk.until(|event| matches!(event, Event::TurnStarted { .. })).await;
    let second = prompt("And this.");
    talk.conversation.steer(second.clone()).await.unwrap();
    talk.conversation.interrupt().await.unwrap();
    assert_eq!(talk.outcome().await, Outcome::Interrupted);
    let withdrawn = fake.requests("cancel_async_message");
    assert_eq!(withdrawn.len(), 1);
    assert_eq!(withdrawn[0]["message_uuid"], &*second.id);
}

// The end

#[tokio::test]
async fn dying_in_a_turn_closes_everything_that_was_open() {
    let fake = Fake::new(steps([
        turn("$prompt1").to_vec(),
        vec![started("b1", true), background(&["b1"])],
        vec![assistant("u1", "m0", text("Finished block."))],
        writing("m1", "Half a sen").to_vec(),
        vec![permission("r1", None), json!({ "sleep": 200 })],
        vec![json!({ "exit": 1, "stderr": "\u{1b}[31mpanic" })],
    ]));
    let mut talk = Talk::new(&fake).await;
    talk.conversation.send(prompt("Hi.")).await.unwrap();
    let Outcome::Failed { message } = talk.outcome().await else { panic!("not failed") };
    assert!(message.contains("panic"), "{message}");
    let seen = &talk.events.seen;
    assert!(seen.iter().any(|event| matches!(event, Event::Withdrawn { id } if &**id == "r1")));
    assert_eq!(texts(&shown(seen)), ["> Hi.", "Finished block."]);
    let work = seen.iter().rev().find(|event| matches!(event, Event::Work(_)));
    assert!(matches!(work, Some(Event::Work(work)) if work.is_empty()));
    assert!(talk.closed().await.unwrap_err().has_code("agent-stopped"));
}

#[tokio::test]
async fn leaving_while_idle_is_not_an_error_unless_work_is_lost() {
    let leave = vec![json!({ "sleep": 200 }), json!({ "exit": 0 })];
    let fake = Fake::new(steps([turn("$prompt1").to_vec(), vec![done()], leave.clone()]));
    let mut talk = Talk::new(&fake).await;
    talk.conversation.send(prompt("Hi.")).await.unwrap();
    talk.closed().await.unwrap();

    let fake = Fake::new(steps([vec![background(&["b1"])], leave]));
    assert!(Talk::new(&fake).await.closed().await.is_err());
}

#[tokio::test]
async fn closing_stops_background_work_first() {
    let stopped = |task: &str| {
        let status = json!({ "task_id": task, "patch": { "status": "killed" } });
        vec![
            wait(json!({ "request": { "subtype": "stop_task", "task_id": task } })),
            system("task_updated", status),
        ]
    };
    let fake = Fake::new(steps([vec![background(&["b1", "b2"])], stopped("b1"), stopped("b2")]));
    let mut talk = Talk::new(&fake).await;
    talk.until(|event| matches!(event, Event::Work(work) if work.len() == 2)).await;
    talk.conversation.close().await;
    talk.closed().await.unwrap();
}

#[tokio::test]
async fn a_process_that_will_not_leave_is_ended() {
    let fake = Fake::new(json!({ "linger": true, "beat": true }));
    let mut talk = Talk::new(&fake).await;
    talk.conversation.close().await;
    talk.closed().await.unwrap();
    assert!(!fake.is_alive().await);
}

#[tokio::test]
async fn nobody_listening_ends_the_process() {
    for drop_conversation in [true, false] {
        let fake = Fake::new(json!({ "linger": true, "beat": true, "steps": [
            wait(json!({ "request": { "subtype": "get_context_usage" } })), { "sleep": 300 },
            background(&["b1"]),
        ] }));
        let talk = Talk::new(&fake).await;
        let (mut conversation, mut events) = (Some(talk.conversation), Some(talk.events));
        if drop_conversation {
            conversation.take();
        } else {
            events.take();
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(!fake.is_alive().await, "{drop_conversation}");
        drop((conversation, events));
    }
}

#[tokio::test]
async fn shutting_down_ends_every_process() {
    let fake = Fake::new(json!({ "beat": true }));
    let mut talk = Talk::new(&fake).await;
    fake.claude.shutdown().await;
    assert!(!fake.is_alive().await);
    talk.closed().await.unwrap();
}

// Turns and messages

#[tokio::test]
async fn skips_what_it_does_not_understand() {
    let fake = Fake::new(steps([
        vec![json!({ "say": "Warning: not JSON" }), say(json!({ "type": "from_the_future" }))],
        turn("$prompt1").to_vec(),
        vec![system("from_the_future", json!({ "status": { "a": [1] } }))],
        vec![say(json!({ "type": "assistant" })), say(json!({ "type": "user", "message": 7 }))],
        vec![stream(json!({ "type": "new_event", "index": "three" }))],
        vec![say(json!({ "type": "control_request", "request_id": "x",
                         "request": { "subtype": "new_question" } }))],
        vec![assistant("u1", "m1", json!({ "type": "hologram", "text": null }))],
        vec![assistant("u2", "m1", text("Fine."))],
        vec![done()],
    ]));
    let mut talk = Talk::new(&fake).await;
    talk.conversation.send(prompt("Hi.")).await.unwrap();
    assert_eq!(talk.outcome().await, Outcome::Done);
    assert_eq!(texts(&shown(&talk.events.seen)), ["> Hi.", "Fine."]);
}

#[tokio::test]
async fn a_turn_without_a_result_ends_when_claude_code_is_idle() {
    let idle = system("session_state_changed", json!({ "state": "idle" }));
    let fake = Fake::new(steps([turn("$prompt1").to_vec(), vec![idle]]));
    let mut talk = Talk::new(&fake).await;
    talk.conversation.send(prompt("Hi.")).await.unwrap();
    assert_eq!(talk.outcome().await, Outcome::Done);
}

#[tokio::test]
async fn an_error_result_without_the_optional_flag_is_still_a_failure() {
    let result = say(json!({ "type": "result", "subtype": "error_during_execution",
                            "errors": ["Session expired."] }));
    let fake = Fake::new(steps([turn("$prompt1").to_vec(), vec![result]]));
    let mut talk = Talk::new(&fake).await;
    talk.conversation.send(prompt("Hi.")).await.unwrap();
    assert_eq!(talk.outcome().await, Outcome::Failed { message: "Session expired.".into() });
}

#[tokio::test]
async fn failures_are_told_in_the_words_of_the_report() {
    let failed = |fields: Value| {
        let mut result = json!({ "type": "result", "is_error": true });
        result.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        say(result)
    };
    let fake = Fake::new(steps([
        turn("$prompt1").to_vec(),
        vec![failed(json!({ "result": "API Error: overloaded" }))],
        turn("$prompt2").to_vec(),
        vec![failed(json!({ "result": "x", "errors": ["No budget", "left"] }))],
        turn("$prompt3").to_vec(),
        vec![failed(json!({}))],
    ]));
    let mut talk = Talk::new(&fake).await;
    for wanted in ["API Error: overloaded", "No budget\nleft", "Claude Code could not finish."] {
        talk.conversation.send(prompt("Hi.")).await.unwrap();
        assert_eq!(talk.outcome().await, Outcome::Failed { message: wanted.into() });
    }
}

#[tokio::test]
async fn replaced_messages_disappear() {
    let refusal = json!({ "retracted_message_uuids": ["u2"], "fallback_model": "claude-other",
                          "original_model": "claude-haiku", "content": "Declined.", "uuid": "n1" });
    let fake = Fake::new(steps([
        turn("$prompt1").to_vec(),
        vec![system("init", json!({ "model": "claude-haiku", "session_id": "s1" }))],
        vec![assistant("u1", "m1", text("First try."))],
        vec![say(json!({ "type": "assistant", "uuid": "u2", "supersedes": ["u1", "unknown"],
                         "message": { "id": "m2", "content": [text("Second try.")] } }))],
        vec![system("model_refusal_fallback", refusal)],
        vec![assistant("u3", "m3", text("Third try.")), done()],
    ]));
    let mut talk = Talk::new(&fake).await;
    talk.conversation.send(prompt("Hi.")).await.unwrap();
    assert_eq!(talk.settings().await.model, Some(Some("claude-other".into())));
    talk.outcome().await;
    let shown = shown(&talk.events.seen);
    assert_eq!(texts(&shown), ["> Hi.", "* Switched to claude-other", "Third try."]);
}

#[tokio::test]
async fn a_new_conversation_id_is_announced_before_anything_in_it() {
    let init = |id: &str| system("init", json!({ "model": "claude-haiku", "session_id": id }));
    let fake = Fake::new(steps([
        turn("$prompt1").to_vec(),
        vec![init("s1"), init("s2"), assistant("u1", "m1", text("New."))],
        vec![say(json!({ "type": "result", "session_id": "s2" }))],
    ]));
    let mut talk = Talk::new(&fake).await;
    talk.conversation.send(prompt("/clear")).await.unwrap();
    talk.outcome().await;
    let kinds: Vec<String> = talk
        .events
        .seen
        .iter()
        .filter_map(|event| match event {
            Event::Bound { native_id, .. } => Some(native_id.clone()),
            Event::TurnStarted { .. } => Some("turn".into()),
            Event::Item(item) => Some(texts([&**item]).remove(0)),
            _ => None,
        })
        .collect();
    assert_eq!(kinds, ["s1", "turn", "> /clear", "s2", "New."]);
}

// Decisions

#[tokio::test]
async fn a_withdrawn_question_cannot_be_answered() {
    let cancel = say(json!({ "type": "control_cancel_request", "request_id": "r1" }));
    let fake = Fake::new(steps([turn("$prompt1").to_vec(), vec![permission("r1", None), cancel]]));
    let mut talk = Talk::new(&fake).await;
    talk.conversation.send(prompt("Hi.")).await.unwrap();
    talk.until(|event| matches!(event, Event::Withdrawn { id } if &**id == "r1")).await;
    let late = talk.conversation.decide("r1".into(), Decision::Approve { always: false }).await;
    assert!(late.unwrap_err().has_code("ask-settled"));
    assert!(!fake.log().iter().any(|line| line["type"] == "control_response"));
}

#[tokio::test]
async fn an_answer_that_does_not_fit_leaves_the_question_open() {
    let answered = json!({ "type": "control_response", "response": { "request_id": "r1" } });
    let fake = Fake::new(steps([
        turn("$prompt1").to_vec(),
        vec![permission("r1", None), wait(answered), done()],
    ]));
    let mut talk = Talk::new(&fake).await;
    talk.conversation.send(prompt("Hi.")).await.unwrap();
    talk.until(|event| matches!(event, Event::Asked(_))).await;
    let wrong = talk.conversation.decide("r1".into(), Decision::Answers(vec![])).await;
    assert_eq!(wrong.unwrap_err().kind(), base::Kind::Invalid);
    talk.conversation.decide("r1".into(), Decision::Approve { always: false }).await.unwrap();
    assert_eq!(talk.outcome().await, Outcome::Done);
    let log = fake.log();
    let answer = log.iter().find(|line| line["type"] == "control_response").unwrap();
    let allowed = json!({ "behavior": "allow", "updatedInput": { "command": "ls" } });
    assert_eq!(answer["response"]["response"], allowed);
}

#[tokio::test]
async fn an_agent_in_the_background_can_ask_without_a_turn() {
    let agent = json!({ "task_id": "a1", "task_type": "local_agent", "description": "Look" });
    let fake = Fake::new(steps([vec![
        system("background_tasks_changed", json!({ "tasks": [agent] })),
        permission("r1", Some("a1")),
    ]]));
    let mut talk = Talk::new(&fake).await;
    let waiting = |status: WorkStatus| move |event: &Event| matches!(event, Event::Work(work) if work[0].status == status);
    talk.until(waiting(WorkStatus::Waiting)).await;
    assert!(!talk.events.seen.iter().any(|event| matches!(event, Event::TurnStarted { .. })));
    talk.conversation.decide("r1".into(), Decision::Deny { reason: None }).await.unwrap();
    talk.until(waiting(WorkStatus::Running)).await;
}

// Settings

#[tokio::test]
async fn choices_apply_at_once_and_are_corrected_by_what_is_really_used() {
    let fake = Fake::new(json!({}));
    let mut talk = Talk::new(&fake).await;
    let choice = Selection { model: Some("opus".into()), effort: Some("max".into()), fast: false };
    talk.conversation.select(choice.clone()).await.unwrap();
    assert_eq!(fake.requests("set_model")[0]["model"], "opus");
    let applied = &fake.requests("apply_flag_settings")[0]["settings"];
    assert_eq!(*applied, json!({ "effortLevel": "max", "fastMode": false }));
    // The model has no such level.
    assert_eq!(talk.settings().await.effort, Some(Some("high".into())));

    // Without a choice it is the person's own default.
    talk.conversation.select(Selection::default()).await.unwrap();
    assert_eq!(fake.requests("set_model")[1]["model"], "haiku");
    talk.conversation.select(Selection::default()).await.unwrap();
    assert_eq!(fake.requests("set_model").len(), 2, "nothing changed");
}

#[tokio::test]
async fn a_refused_choice_changes_nothing() {
    let fake = Fake::new(json!({ "refuse": { "set_model": "Model 'x' not found",
                                             "set_permission_mode": "Not allowed" } }));
    let talk = Talk::new(&fake).await;
    let choice = Selection { model: Some("x".into()), ..Selection::default() };
    for _ in 0..2 {
        let error = talk.conversation.select(choice.clone()).await.unwrap_err();
        assert_eq!(error.message(), "Model 'x' not found");
        talk.conversation.set_permission_mode("auto".into()).await.unwrap_err();
        talk.conversation.set_plan(true).await.unwrap_err();
    }
    assert_eq!(fake.requests("set_model").len(), 2);
    assert_eq!(fake.requests("set_permission_mode").len(), 4);
}

#[tokio::test]
async fn automatic_review_and_full_access_change_on_the_same_process() {
    let mode =
        |value: &str| wait(json!({"request":{"subtype":"set_permission_mode","mode":value}}));
    let fake = Fake::new(steps([
        turn("$prompt1").to_vec(),
        vec![mode(harness::UNRESTRICTED), mode("auto"), done()],
    ]));
    let mut launch = launch(fake.folder.path());
    launch.permission_mode = Some("auto".into());
    let mut talk = Talk::launched(&fake, launch).await;
    assert!(fake.arguments().iter().any(|arg| arg == "--permission-mode=auto"));
    talk.conversation.send(prompt("Hi")).await.unwrap();
    talk.until(|event| matches!(event, Event::TurnStarted { .. })).await;
    talk.conversation.set_permission_mode(harness::UNRESTRICTED.into()).await.unwrap();
    talk.conversation.set_permission_mode("auto".into()).await.unwrap();
    assert_eq!(talk.outcome().await, Outcome::Done);
    let sent = fake.requests("set_permission_mode");
    assert_eq!(sent[0]["mode"], harness::UNRESTRICTED);
    assert_eq!(sent[1]["mode"], "auto");
}

#[tokio::test]
async fn reports_modes_it_changed_by_itself_only() {
    let mode = |mode: &str| system("status", json!({ "status": null, "permissionMode": mode }));
    let changed = wait(json!({ "request": { "subtype": "set_permission_mode" } }));
    let fake = Fake::new(steps([vec![changed, mode("auto"), mode("plan"), mode("acceptEdits")]]));
    let mut talk = Talk::new(&fake).await;
    talk.conversation.set_permission_mode("auto".into()).await.unwrap();
    assert_eq!(talk.settings().await, Settings { plan: Some(true), ..Settings::default() });
    let left = Settings {
        plan: Some(false),
        permission_mode: Some("acceptEdits".into()),
        ..Settings::default()
    };
    assert_eq!(talk.settings().await, left);
}

// Work and usage

#[tokio::test]
async fn the_list_decides_what_runs_whatever_events_were_missed() {
    let fake = Fake::new(steps([
        vec![started("b1", true), background(&["b1", "b2"]), background(&["b2"])],
        turn("$prompt1").to_vec(),
        vec![started("f1", false), done()],
    ]));
    let mut talk = Talk::new(&fake).await;
    talk.conversation.send(prompt("Hi.")).await.unwrap();
    talk.outcome().await;
    let lists: Vec<Vec<String>> = talk
        .events
        .seen
        .iter()
        .filter_map(|event| match event {
            Event::Work(work) => Some(work.iter().map(|work| work.id.to_string()).collect()),
            _ => None,
        })
        .collect();
    assert_eq!(lists, [vec!["b1"], vec!["b1", "b2"], vec!["b2"], vec!["b2", "f1"], vec!["b2"]]);
}

#[tokio::test]
async fn stopping_work_is_confirmed_or_said_to_be_unconfirmed() {
    let fake = Fake::new(steps([vec![background(&["b1"])]]));
    let mut talk = Talk::new(&fake).await;
    talk.until(|event| matches!(event, Event::Work(_))).await;
    let error = talk.conversation.stop_work("b1".into()).await.unwrap_err();
    assert!(error.has_code("still-stopping"), "{error:?}");
    let error = talk.conversation.stop_work("other".into()).await.unwrap_err();
    assert!(error.has_code("work-finished"), "{error:?}");
}

#[tokio::test]
async fn reports_usage_without_being_asked() {
    let limit = json!({ "status": "allowed_warning", "rateLimitType": "five_hour",
                        "utilization": 0.9, "resetsAt": 1_769_851_800 });
    let usage = json!({ "input_tokens": 1, "cache_read_input_tokens": 1998, "output_tokens": 1 });
    let fake = Fake::new(steps([
        vec![wait(json!({ "request": { "subtype": "get_context_usage" } }))],
        turn("$prompt1").to_vec(),
        writing("m1", "Hi").to_vec(),
        vec![stream(json!({ "type": "message_delta", "delta": { "stop_reason": "end_turn" },
                            "usage": usage }))],
        vec![say(json!({ "type": "rate_limit_event", "rate_limit_info": limit })), done()],
    ]));
    let mut talk = Talk::new(&fake).await;
    // The script reads in order, and nothing else decides which comes first.
    talk.until(|event| matches!(event, Event::Context(_))).await;
    talk.conversation.send(prompt("Hi.")).await.unwrap();
    talk.outcome().await;
    let seen = &talk.events.seen;
    let context: Vec<_> = seen
        .iter()
        .filter_map(|event| match event {
            Event::Context(usage) => Some((usage.tokens, usage.limit)),
            _ => None,
        })
        .collect();
    assert_eq!(context, [(1000, 200_000), (2000, 200_000)]);
    let plan = seen.iter().find_map(|event| match event {
        Event::Plan(plan) => Some(plan),
        _ => None,
    });
    let plan = plan.unwrap();
    assert_eq!(plan.status, QuotaStatus::Warning);
    assert!((plan.windows[0].remaining - 10.0).abs() < 1e-9);
    assert_eq!(plan.windows[0].resets_at, Some(Millis(1_769_851_800_000)));
}

// Without a conversation

#[tokio::test]
async fn a_missing_or_signed_out_program_is_a_catalog_that_says_so() {
    let account = json!({ "apiProvider": "firstParty", "tokenSource": "none" });
    let fake = Fake::new(json!({ "answers": { "initialize": { "account": account } } }));
    let catalog = fake.claude.catalog(false).await.unwrap();
    assert!(catalog.models.is_empty());
    assert!(catalog.unavailable.as_ref().unwrap().contains("claude auth login"));

    let (life, _end) = common::life();
    let nowhere = proc::Environment::from_vars([("PATH".into(), "/nowhere".into())]);
    let claude = claude::Claude::new(&life, proc::Environments::fixed(nowhere), None);
    let catalog = claude.catalog(false).await.unwrap();
    assert!(catalog.unavailable.as_ref().unwrap().contains("not installed"));
}

#[tokio::test]
async fn questions_asked_together_need_one_process() {
    let fake = Fake::new(json!({}));
    let cwd = fake.folder.path().to_owned();
    let asked = tokio::join!(fake.claude.catalog(false), fake.claude.catalog(false));
    assert_eq!(asked.0.unwrap(), asked.1.unwrap());
    let starts = || fake.log().iter().filter(|line| line.get("arguments").is_some()).count();
    assert_eq!(starts(), 1);
    let catalog = fake.claude.catalog(false).await.unwrap();
    assert_eq!(catalog.default_model.as_deref(), Some("haiku"));
    assert_eq!(catalog.models[1].efforts.as_ref().unwrap().len(), 2);
    assert!(fake.arguments().contains(&"--no-session-persistence".to_owned()));
    assert_eq!(starts(), 1);
    fake.claude.catalog(true).await.unwrap();
    assert_eq!(starts(), 2);

    fake.claude.commands(cwd.clone()).await.unwrap();
    fake.claude.commands(cwd.clone()).await.unwrap();
    assert_eq!(starts(), 3);
    // A new skill is a reason to ask again.
    std::fs::create_dir_all(cwd.join(".claude/skills/new")).unwrap();
    fake.claude.commands(cwd).await.unwrap();
    assert_eq!(starts(), 4);
}

#[tokio::test]
async fn an_agents_own_helpers_are_listed_but_report_to_the_agent() {
    let helper = json!({ "task_id": "h1", "task_type": "local_bash", "description": "Help",
                         "parent_task_id": "a1" });
    let ended = |task: &str| {
        system(
            "task_notification",
            json!({ "task_id": task, "run_id": task,
                                            "status": "completed", "summary": "Done" }),
        )
    };
    let fake = Fake::new(steps([
        vec![background(&["b1"])],
        vec![system(
            "background_tasks_changed",
            json!({ "tasks": [
            helper, { "task_id": "b1", "task_type": "local_bash", "description": "Watch" }] }),
        )],
        vec![ended("h1"), ended("b1"), ended("unheard-of")],
        turn("$prompt1").to_vec(),
        vec![done()],
    ]));
    let mut talk = Talk::new(&fake).await;
    talk.until(|event| matches!(event, Event::Work(work) if work.len() == 2)).await;
    talk.conversation.send(prompt("Hi.")).await.unwrap();
    talk.outcome().await;
    let shown = shown(&talk.events.seen);
    assert_eq!(texts(&shown), ["* Background task finished", "> Hi."]);
    assert_eq!(&*shown[0].id, "task:b1");
}

#[tokio::test]
async fn says_when_another_model_is_used_than_was_chosen() {
    let init = system("init", json!({ "model": "claude-opus", "session_id": "s1" }));
    let fake = Fake::new(steps([turn("$prompt1").to_vec(), vec![init, done()]]));
    // Which model a name stands for is known from the catalog.
    fake.claude.catalog(false).await.unwrap();
    let mut launch = launch(fake.folder.path());
    launch.selection.model = Some("haiku".into());
    let mut talk = Talk::launched(&fake, launch).await;
    talk.conversation.send(prompt("Hi.")).await.unwrap();
    assert_eq!(talk.settings().await.model, Some(Some("claude-opus".into())));
}
