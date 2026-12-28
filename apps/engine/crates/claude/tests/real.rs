//! The installed `claude` against a stand-in for its API. Costs nothing and
//! touches nothing of the person's, but needs Claude Code, so it is not part of
//! the normal run:
//!
//! `cargo test -p claude --test real -- --ignored`

// A test that cannot go on should stop there.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use base::Life;
use claude::Claude;
use common::{SOON, api, api::Api, comparable, ids, launch, life, prompt, shown, texts};
use harness::{
    AskKind, Body, Conversation, Cut, Decision, Event, Fork, Harness, Item, Launch, NoticeKind,
    Outcome, Phase, Saved, Timeline, Work, WorkKind, WorkStatus, testing::Recorder,
};
use proc::{Environment, Environments};
use serde_json::json;
use std::{path::PathBuf, sync::Arc, time::Duration};

/// One installation with a config folder of its own.
struct Desk {
    api: Api,
    claude: Claude,
    folder: tempfile::TempDir,
    _life: (Life, tokio_util::sync::DropGuard),
}

struct Talk {
    conversation: Arc<dyn Conversation>,
    events: Recorder,
}

impl Desk {
    async fn new() -> Self {
        let api = Api::start().await;
        let folder = testkit::folder().unwrap();
        for name in ["config", "work"] {
            std::fs::create_dir(folder.path().join(name)).unwrap();
        }
        let vars = std::env::vars_os().chain([
            ("ANTHROPIC_BASE_URL".into(), api.url.clone().into()),
            ("ANTHROPIC_API_KEY".into(), "sk-ant-made-up".into()),
            ("CLAUDE_CONFIG_DIR".into(), folder.path().join("config").into_os_string()),
            ("CLAUDE_BASH_NO_LOGIN".into(), "1".into()),
        ]);
        let life = life();
        let program = std::env::var_os("CLAUDE_PROGRAM").map(PathBuf::from);
        let environments = Environments::fixed(Environment::from_vars(vars));
        let claude = Claude::new(&life.0, environments, program);
        Self { api, claude, folder, _life: life }
    }
    fn work(&self) -> PathBuf {
        self.folder.path().join("work")
    }
    fn launch(&self) -> Launch {
        let mut launch = launch(&self.work());
        launch.selection.model = Some("haiku".into());
        launch
    }
    async fn start(&self, launch: Launch) -> Talk {
        let (events, recorder) = Recorder::new();
        let conversation = self.claude.start(launch, events).await.unwrap();
        Talk { conversation, events: recorder }
    }
    async fn resume(&self, saved: &Saved) -> Talk {
        self.start(Launch { saved: Some(saved.clone()), ..self.launch() }).await
    }
    async fn history(&self, saved: &Saved) -> Arc<Timeline> {
        self.claude.history(saved.clone(), None).await.unwrap()
    }
}

impl Talk {
    async fn until(&mut self, wanted: impl Fn(&Event) -> bool) -> &Event {
        self.events.until(SOON, wanted).await
    }
    async fn outcome(&mut self) -> Outcome {
        match self.until(|event| matches!(event, Event::TurnEnded { .. })).await {
            Event::TurnEnded { outcome } => outcome.clone(),
            _ => unreachable!(),
        }
    }
    async fn ask(&mut self, text: &str) -> Outcome {
        self.conversation.send(prompt(text)).await.unwrap();
        self.outcome().await
    }
    async fn asked(&mut self) -> harness::Ask {
        match self.until(|event| matches!(event, Event::Asked(_))).await {
            Event::Asked(ask) => ask.clone(),
            _ => unreachable!(),
        }
    }
    async fn work(&mut self, wanted: impl Fn(&[Work]) -> bool) -> Vec<Work> {
        let event = self.until(|event| matches!(event, Event::Work(work) if wanted(work))).await;
        match event {
            Event::Work(work) => work.clone(),
            _ => unreachable!(),
        }
    }
    fn shown(&self) -> Vec<Item> {
        shown(&self.events.seen)
    }
    fn saved(&self, desk: &Desk) -> Saved {
        let bound = self.events.seen.iter().rev().find_map(|event| match event {
            Event::Bound { native_id, state } => Some((native_id.clone(), state.clone())),
            _ => None,
        });
        let (native_id, state) = bound.expect("the conversation was named");
        Saved { native_id, state, cwd: desk.work() }
    }
    async fn close(&mut self) {
        self.conversation.close().await;
        let closed = self.until(|event| matches!(event, Event::Closed(_))).await;
        assert!(matches!(closed, Event::Closed(Ok(()))), "{closed:?}");
    }
}

fn bash(command: &str) -> serde_json::Value {
    json!({ "command": command, "description": format!("Run {command}") })
}
fn assert_same(live: Vec<Item>, saved: &Timeline) {
    let saved = saved.items.iter().map(|item| Item::clone(item));
    let (live, saved) = (comparable(live), comparable(saved));
    assert_eq!(live.len(), saved.len(), "{:#?}\n{:#?}", texts(&live), texts(&saved));
    for (live, saved) in live.iter().zip(&saved) {
        assert_eq!(live, saved);
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Claude Code"]
async fn what_was_streamed_is_what_is_saved() {
    let desk = Desk::new().await;
    desk.api.answer([
        api::text("Let me look.")
            .thinking("Two things.")
            .call("Bash", bash("echo one"))
            .call("Bash", bash("echo two")),
        api::text("Both done."),
    ]);
    let mut talk = desk.start(desk.launch()).await;
    let first = prompt("Look around.");
    talk.conversation.send(first.clone()).await.unwrap();
    assert_eq!(talk.outcome().await, Outcome::Done);

    let seen = &talk.events.seen;
    let position = |wanted: &dyn Fn(&Event) -> bool| seen.iter().position(wanted).unwrap();
    let bound = position(&|event| matches!(event, Event::Bound { .. }));
    let started = position(
        &|event| matches!(event, Event::TurnStarted { prompt: Some(id) } if *id == first.id),
    );
    let item = position(&|event| matches!(event, Event::Item(_)));
    assert!(bound < started && started < item, "{seen:#?}");
    assert!(seen.iter().any(|event| matches!(event,
        Event::PromptSeen { prompt, item } if *prompt == first.id && *item == first.id)));
    assert!(seen.iter().any(|event| matches!(event, Event::Append { .. })));

    let live = talk.shown();
    let mut said = texts(&live);
    // They ran at the same time.
    said[5..7].sort();
    let wanted = ["> Look around.", "Let me look.", "(Two things.)", "Bash()", "Bash()", "= one"];
    assert_eq!(said, [&wanted[..], &["= two", "Both done."]].concat());
    assert!(matches!(live[1].body, Body::Assistant { phase: Some(Phase::Commentary), .. }));
    assert!(matches!(live[7].body, Body::Assistant { phase: Some(Phase::Final), .. }));
    talk.close().await;
    assert_same(live, &*desk.history(&talk.saved(&desk)).await);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Claude Code"]
async fn a_failed_reply_is_withdrawn_and_made_again() {
    let desk = Desk::new().await;
    desk.api.answer([
        api::text("Kept.").text("Lost half-way through").failing_in(1),
        api::status(529),
        api::text("Second try."),
    ]);
    let mut talk = desk.start(desk.launch()).await;
    assert_eq!(talk.ask("Go on.").await, Outcome::Done);
    let seen = &talk.events.seen;
    assert!(seen.iter().any(|event| matches!(event, Event::Item(item)
        if matches!(&item.body, Body::Notice(notice) if notice.kind == NoticeKind::Retry))));
    let live = talk.shown();
    assert_eq!(texts(&live), ["> Go on.", "Kept.", "Second try."]);
    talk.close().await;
    assert_same(live, &*desk.history(&talk.saved(&desk)).await);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Claude Code"]
async fn a_message_joins_the_running_turn_or_has_the_next_one() {
    let desk = Desk::new().await;
    desk.api.answer([
        api::call("Bash", bash("sleep 1")),
        api::text("Saw it."),
        api::text("A long answer, written slowly enough to interject.").slowly(),
        api::text("Both late ones."),
    ]);
    let mut talk = desk.start(desk.launch()).await;
    let refused = talk.conversation.steer(prompt("too early")).await.unwrap_err();
    assert!(refused.error().has_code("no-turn"));

    talk.conversation.send(prompt("Work.")).await.unwrap();
    talk.until(|event| matches!(event, Event::Item(item) if matches!(item.body, Body::Call(_))))
        .await;
    let steered = prompt("Also this.");
    talk.conversation.steer(steered.clone()).await.unwrap();
    assert_eq!(talk.outcome().await, Outcome::Done);
    assert!(talk.events.seen.iter().any(|event| matches!(event,
        Event::PromptSeen { prompt, item } if *prompt == steered.id && *item == steered.id)));

    // No further step to join: they become a turn, as one message.
    talk.conversation.send(prompt("Talk.")).await.unwrap();
    talk.until(|event| matches!(event, Event::Append { .. })).await;
    let (first, second) = (prompt("One."), prompt("Two."));
    talk.conversation.steer(first.clone()).await.unwrap();
    talk.conversation.steer(second.clone()).await.unwrap();
    assert_eq!(talk.outcome().await, Outcome::Done);
    let start = talk.until(|event| matches!(event, Event::TurnStarted { .. })).await;
    assert!(matches!(start, Event::TurnStarted { prompt: Some(id) } if *id == first.id));
    assert_eq!(talk.outcome().await, Outcome::Done);
    for prompt in [&first, &second] {
        assert!(talk.events.seen.iter().any(|event| matches!(event,
            Event::PromptSeen { prompt: seen, item } if *seen == prompt.id && *item == second.id)));
    }

    let live = talk.shown();
    let steered = |item: &Item| matches!(&item.body, Body::User(message) if message.steered);
    assert_eq!(live.iter().map(steered).filter(|steered| *steered).count(), 1);
    assert_eq!(texts(&live)[7..], ["> One.\nTwo.", "Both late ones."]);
    talk.close().await;
    assert_same(live, &*desk.history(&talk.saved(&desk)).await);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Claude Code"]
async fn stopping_ends_the_turn_and_withdraws_what_waited() {
    let desk = Desk::new().await;
    desk.api.answer([
        api::text("A long answer, written slowly enough to stop.").slowly(),
        api::text("Working.").call("Bash", bash("sleep 20")),
    ]);
    let mut talk = desk.start(desk.launch()).await;
    talk.conversation.send(prompt("Talk.")).await.unwrap();
    talk.until(|event| matches!(event, Event::Append { .. })).await;
    talk.conversation.interrupt().await.unwrap();
    assert_eq!(talk.outcome().await, Outcome::Interrupted);

    talk.conversation.send(prompt("Work.")).await.unwrap();
    talk.until(|event| matches!(event, Event::Item(item) if matches!(item.body, Body::Call(_))))
        .await;
    let waiting = prompt("Never mind me.");
    talk.conversation.steer(waiting.clone()).await.unwrap();
    talk.conversation.interrupt().await.unwrap();
    assert_eq!(talk.outcome().await, Outcome::Interrupted);

    // Nothing follows by itself.
    assert_eq!(talk.ask("Still there?").await, Outcome::Done);
    let live = talk.shown();
    assert!(!texts(&live).contains(&"> Never mind me.".to_owned()));
    assert_eq!(texts(&live).last().unwrap(), "OK");
    talk.close().await;
    assert_same(live, &*desk.history(&talk.saved(&desk)).await);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Claude Code"]
async fn asks_before_acting_and_remembers_only_what_was_agreed() {
    let desk = Desk::new().await;
    let questions = json!({ "questions": [{ "question": "Which?", "header": "Pick",
        "multiSelect": false, "options": [{ "label": "A", "description": "a" },
                                          { "label": "B", "description": "b" }] }] });
    desk.api.answer([
        api::call("Bash", bash("touch one")),
        api::call("Bash", bash("touch one")),
        api::call("Bash", bash("touch two")),
        api::text("Fine."),
        api::call("AskUserQuestion", questions),
        api::text("B it is."),
    ]);
    let mut talk = desk.start(desk.launch()).await;
    talk.conversation.send(prompt("Touch.")).await.unwrap();
    let ask = talk.asked().await;
    let AskKind::Permission { input, can_always: true, .. } = &ask.kind else { panic!("{ask:?}") };
    assert_eq!(input.value()["command"], "touch one");
    talk.conversation.decide(ask.id.clone(), Decision::Approve { always: true }).await.unwrap();
    let again = talk.conversation.decide(ask.id, Decision::Approve { always: false }).await;
    assert!(again.unwrap_err().has_code("ask-settled"));

    // The second time it does not ask; a different command does.
    let ask = talk.asked().await;
    let AskKind::Permission { input, .. } = &ask.kind else { panic!("{ask:?}") };
    assert_eq!(input.value()["command"], "touch two");
    let no = Decision::Deny { reason: Some("Not that one.".into()) };
    talk.conversation.decide(ask.id, no).await.unwrap();
    assert_eq!(talk.outcome().await, Outcome::Done);
    assert!(desk.work().join("one").exists() && !desk.work().join("two").exists());
    assert!(texts(&talk.shown()).contains(&"= Not that one.".to_owned()));

    talk.conversation.send(prompt("Ask me.")).await.unwrap();
    let ask = talk.asked().await;
    let AskKind::Questions { questions, .. } = &ask.kind else { panic!("{ask:?}") };
    let answer = harness::Answer { question: questions[0].id.clone(), values: vec!["B".into()] };
    talk.conversation.decide(ask.id, Decision::Answers(vec![answer])).await.unwrap();
    assert_eq!(talk.outcome().await, Outcome::Done);

    talk.conversation.send(prompt("Touch again.")).await.unwrap();
    talk.outcome().await;
    let live = talk.shown();
    talk.close().await;
    assert_same(live, &*desk.history(&talk.saved(&desk)).await);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Claude Code"]
async fn a_question_is_withdrawn_when_the_turn_is_stopped() {
    let desk = Desk::new().await;
    desk.api.answer([api::call("Bash", bash("touch one"))]);
    let mut talk = desk.start(desk.launch()).await;
    talk.conversation.send(prompt("Touch.")).await.unwrap();
    let ask = talk.asked().await;
    talk.conversation.interrupt().await.unwrap();
    talk.until(|event| matches!(event, Event::Withdrawn { id } if *id == ask.id)).await;
    assert_eq!(talk.outcome().await, Outcome::Interrupted);
    let late = talk.conversation.decide(ask.id, Decision::Approve { always: false }).await;
    assert!(late.unwrap_err().has_code("ask-settled"));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Claude Code"]
async fn plans_are_reviewed_and_the_chosen_mode_comes_back() {
    let desk = Desk::new().await;
    let launch =
        Launch { plan: true, permission_mode: Some("acceptEdits".into()), ..desk.launch() };
    let mut talk = desk.start(launch).await;
    // Claude Code keeps the plan in a file it names in its instructions.
    talk.ask("Plan it.").await;
    let request = desk.api.requests.lock().last().unwrap().to_string();
    let folder = ["plans/", "plans\\\\"].iter().find_map(|folder| request.find(folder)).unwrap();
    let end = folder + request[folder..].find(".md").unwrap() + 3;
    let start = request[..folder].rfind(|c: char| c.is_whitespace() || c == '"').unwrap() + 1;
    let plan: String = serde_json::from_str(&format!("\"{}\"", &request[start..end])).unwrap();

    desk.api.answer([
        api::call("Write", json!({ "file_path": plan, "content": "# Plan\n1. Do it\n" })),
        api::call("ExitPlanMode", json!({})),
        api::text("On it."),
    ]);
    talk.conversation.send(prompt("Go on.")).await.unwrap();
    let ask = talk.asked().await;
    assert_eq!(ask.kind, AskKind::Plan { text: "# Plan\n1. Do it\n".into() });
    // Used once the plan is approved.
    talk.conversation.set_permission_mode("auto".into()).await.unwrap();
    talk.conversation.decide(ask.id, Decision::Approve { always: false }).await.unwrap();
    let news = talk.until(|event| matches!(event, Event::Settings(_))).await;
    let Event::Settings(news) = news else { unreachable!() };
    assert_eq!((news.plan, news.permission_mode.as_deref()), (Some(false), None));
    assert_eq!(talk.outcome().await, Outcome::Done);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Claude Code"]
async fn background_work_reports_back_in_a_turn_of_its_own() {
    let desk = Desk::new().await;
    let mut detached = bash("sleep 1; echo ready");
    detached["run_in_background"] = json!(true);
    desk.api.answer([
        api::call("Bash", detached),
        api::text("Started."),
        api::text("It is ready."),
    ]);
    let mut talk = desk.start(desk.launch()).await;
    assert_eq!(talk.ask("Start it.").await, Outcome::Done);
    let work = talk.events.seen.iter().rev().find_map(|event| match event {
        Event::Work(work) => Some(work.clone()),
        _ => None,
    });
    let work = work.unwrap();
    assert_eq!(work.len(), 1);
    assert!(work[0].background && work[0].can_stop && work[0].kind == WorkKind::Task);

    let start = talk.until(|event| matches!(event, Event::TurnStarted { .. })).await;
    assert!(matches!(start, Event::TurnStarted { prompt: None }));
    assert_eq!(talk.outcome().await, Outcome::Done);
    let live = talk.shown();
    assert_eq!(texts(&live)[4..], ["* Background task finished", "It is ready."]);
    let last = talk.events.seen.iter().rev().find(|event| matches!(event, Event::Work(_)));
    assert!(matches!(last, Some(Event::Work(work)) if work.is_empty()));
    talk.close().await;
    assert_same(live, &*desk.history(&talk.saved(&desk)).await);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Claude Code"]
async fn work_is_moved_aside_and_stopped() {
    let desk = Desk::new().await;
    desk.api.answer([api::call("Bash", bash("sleep 60")), api::text("Moved.")]);
    let mut talk = desk.start(desk.launch()).await;
    talk.conversation.send(prompt("Wait for it.")).await.unwrap();
    // It is listed once it has run for a few seconds.
    let work = talk.work(|work| !work.is_empty()).await;
    assert!(!work[0].background && work[0].can_background);
    talk.conversation.background(work[0].id.clone()).await.unwrap();
    assert_eq!(talk.outcome().await, Outcome::Done);
    let aside = talk
        .events
        .seen
        .iter()
        .any(|event| matches!(event, Event::Work(now) if now.len() == 1 && now[0].background));
    assert!(aside);

    talk.conversation.stop_work(work[0].id.clone()).await.unwrap();
    talk.work(<[Work]>::is_empty).await;
    let again = talk.conversation.stop_work(work[0].id.clone()).await;
    assert!(again.unwrap_err().has_code("work-finished"));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Claude Code"]
async fn an_agent_can_be_followed_and_read() {
    let desk = Desk::new().await;
    let task = json!({ "description": "Look around", "prompt": "Your assignment: look.",
                       "subagent_type": "general-purpose", "run_in_background": true });
    desk.api.answer([api::call("Agent", task), api::text("Sent."), api::text("It found things.")]);
    desk.api.answer_agents([
        api::text("Looking.").call("Bash", bash("sleep 1; echo here")),
        api::text("Found **things**."),
    ]);
    let mut talk = desk.start(desk.launch()).await;
    assert_eq!(talk.ask("Send someone.").await, Outcome::Done);
    let work = talk.events.seen.iter().rev().find_map(|event| match event {
        Event::Work(work) => work.first().cloned(),
        _ => None,
    });
    let work = work.unwrap();
    let WorkKind::Agent { agent_id, role, .. } = &work.kind else { panic!("{work:?}") };
    assert_eq!((work.title.as_str(), role.as_deref()), ("Look around", Some("general-purpose")));

    let saved = talk.saved(&desk);
    let page = desk.claude.agent(saved.clone(), agent_id.clone(), None).await.unwrap();
    assert_eq!(page.status, WorkStatus::Running);
    assert_eq!(talk.outcome().await, Outcome::Done);
    let live = talk.shown();
    let Body::Call(call) = &live[1].body else { panic!("{live:#?}") };
    assert_eq!(call.agent.as_ref().map(|agent| &agent.id), Some(agent_id));
    let Body::Notice(notice) = &live[4].body else { panic!("{live:#?}") };
    assert_eq!((notice.kind, notice.detail.as_str()), (NoticeKind::Agent, "Found **things**."));
    talk.close().await;
    assert_same(live, &*desk.history(&saved).await);

    let page = desk.claude.agent(saved.clone(), agent_id.clone(), None).await.unwrap();
    assert_eq!((page.status, page.title.as_str()), (WorkStatus::Completed, "Look around"));
    assert_eq!(page.prompt, "Your assignment: look.");
    let said = texts(page.items.iter().map(|item| &**item));
    assert_eq!(said, ["Looking.", "Bash()", "= here", "Found **things**."]);
    assert_eq!(page.before, None);
    let other = desk.claude.agent(saved, "somebody-else".into(), None).await;
    assert!(other.unwrap_err().has_code("agent-unknown"));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Claude Code"]
async fn commands_compaction_and_a_fresh_start() {
    let desk = Desk::new().await;
    desk.api.answer([
        api::text("Hello."),
        api::text("<summary>We said hello.</summary>"),
        api::text("Still here."),
        api::text("New here."),
    ]);
    let mut talk = desk.start(desk.launch()).await;
    talk.ask("Hi.").await;
    talk.ask("/compact").await;
    talk.ask("/context").await;
    talk.conversation
        .select(harness::Selection { model: Some("sonnet".into()), ..Default::default() })
        .await
        .unwrap();
    talk.ask("And now?").await;
    let live = talk.shown();
    let first = talk.saved(&desk);
    let wanted = ["> /compact", "* Context compacted", "> /context", "* Output of /context"];
    for wanted in wanted {
        assert!(texts(&live).contains(&wanted.to_owned()), "{:#?}", texts(&live));
    }
    let history = desk.history(&first).await;
    let sorted = |items: Vec<Item>| {
        let mut items = comparable(items);
        items.sort_by(|a, b| a.id.cmp(&b.id));
        items
    };
    // The transcript has a command after what it did, not before.
    let saved = history.items.iter().map(|item| Item::clone(item)).collect();
    assert_eq!(sorted(live), sorted(saved));

    talk.ask("/clear").await;
    talk.ask("Who are you?").await;
    let second = talk.saved(&desk);
    assert_ne!(first.native_id, second.native_id);
    talk.close().await;
    let said = texts(desk.history(&second).await.items.iter().map(|item| &**item));
    assert_eq!(said, ["> /clear", "> Who are you?", "New here."]);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Claude Code"]
async fn a_copy_continues_from_where_it_was_cut() {
    let desk = Desk::new().await;
    let task = json!({ "description": "Look", "prompt": "Your assignment: look.",
                       "subagent_type": "general-purpose" });
    desk.api.answer([
        api::text("First answer."),
        api::call("Bash", bash("echo one")).call("Agent", task),
        api::text("Second answer."),
    ]);
    desk.api.answer_agents([api::call("Bash", bash("sleep 1")), api::text("Nothing.")]);
    let mut talk = desk.start(desk.launch()).await;
    talk.ask("First.").await;
    talk.ask("Second.").await;
    // The agent reports in a turn of its own.
    talk.outcome().await;
    talk.ask("Third.").await;
    let saved = talk.saved(&desk);
    talk.close().await;
    let history = desk.history(&saved).await;
    let file = |saved: &Saved| {
        let folders = std::fs::read_dir(desk.folder.path().join("config/projects")).unwrap();
        let name = format!("{}.jsonl", saved.native_id);
        folders.map(|folder| folder.unwrap().path().join(&name)).find(|file| file.exists())
    };
    let original = std::fs::read(file(&saved).unwrap()).unwrap();
    let elsewhere = desk.folder.path().join("elsewhere");
    std::fs::create_dir(&elsewhere).unwrap();

    let prompts: Vec<_> = history.items.iter().filter(|item| item.starts_turn()).collect();
    let answer = &history.items[1].id;
    for (cut, kept, said) in [
        (Cut::Before(prompts[1].id.clone()), 2, "First answer."),
        (Cut::After(answer.clone()), 2, "First answer."),
        (Cut::Before(prompts[2].id.clone()), history.items.len() - 2, "OK"),
        (Cut::End, history.items.len(), "OK"),
    ] {
        let fork = Fork { from: saved.clone(), cut: cut.clone(), cwd: elsewhere.clone() };
        let copy = desk.claude.fork(fork).await.unwrap();
        let copied = desk.history(&copy).await;
        assert_eq!(ids(&copied.items), ids(&history.items)[..kept], "{cut:?}");
        assert_eq!(texts(copied.items.iter().map(|item| &**item)).last().unwrap(), said);

        desk.api.answer([api::text("Carried on.")]);
        let mut talk = desk
            .start(Launch { saved: Some(copy.clone()), cwd: elsewhere.clone(), ..desk.launch() })
            .await;
        assert_eq!(talk.ask("Go on.").await, Outcome::Done);
        assert!(!talk.events.seen.iter().any(|event| matches!(event, Event::Bound { .. })));
        let sent = desk.api.requests.lock().last().unwrap()["messages"].to_string();
        assert!(sent.contains("First.") && sent.contains("Go on."), "{sent}");
        assert_eq!(sent.contains("Third."), matches!(cut, Cut::End));
        talk.close().await;
        assert_eq!(desk.history(&copy).await.items.len(), kept + 2);
    }
    assert_eq!(std::fs::read(file(&saved).unwrap()).unwrap(), original);

    // Before the first prompt there is nothing to copy, but it can be started.
    let fork = Fork { from: saved, cut: Cut::Before(prompts[0].id.clone()), cwd: desk.work() };
    let copy = desk.claude.fork(fork).await.unwrap();
    assert_eq!(desk.history(&copy).await.items.len(), 0);
    let mut talk = desk.resume(&copy).await;
    talk.ask("Fresh.").await;
    let named = talk.saved(&desk);
    assert_eq!((named.native_id.as_str(), named.state.is_some()), (copy.native_id.as_str(), true));
    talk.close().await;
    assert_eq!(desk.history(&named).await.items.len(), 2);
    assert_eq!(desk.history(&copy).await.items.len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Claude Code"]
async fn a_schedule_counts_as_work_because_it_ends_with_the_process() {
    let desk = Desk::new().await;
    let wake = json!({ "delaySeconds": 600, "reason": "check", "prompt": "Check the build." });
    desk.api.answer([api::call("ScheduleWakeup", wake), api::text("Later.")]);
    let mut talk = desk.start(desk.launch()).await;
    talk.ask("Wake up later.").await;
    let work = talk.work(|work| !work.is_empty()).await;
    assert_eq!((work[0].title.as_str(), work[0].status), ("Check the build.", WorkStatus::Waiting));
    assert!(!work[0].can_stop);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs Claude Code"]
async fn answers_questions_without_a_conversation() {
    let desk = Desk::new().await;
    std::fs::create_dir_all(desk.work().join(".claude/skills/ship")).unwrap();
    let skill = "---\nname: ship\ndescription: Ship it\n---\nShip.";
    std::fs::write(desk.work().join(".claude/skills/ship/SKILL.md"), skill).unwrap();
    let catalog = desk.claude.catalog(false).await.unwrap();
    assert!(catalog.models.iter().any(|model| model.id == "haiku"), "{catalog:#?}");
    assert_eq!(catalog.unavailable, None);
    assert!(Arc::ptr_eq(&catalog, &desk.claude.catalog(false).await.unwrap()));

    let commands = desk.claude.commands(desk.work()).await.unwrap();
    let find = |name: &str| commands.iter().find(|command| command.name == name);
    assert_eq!(find("ship").map(|command| command.kind), Some("skill"));
    assert_eq!(find("compact").map(|command| command.kind), Some("builtin"));
    let again = std::time::Instant::now();
    assert_eq!(desk.claude.commands(desk.work()).await.unwrap(), commands);
    assert!(again.elapsed() < Duration::from_millis(100), "asked again without a reason");

    desk.api.answer([]);
    let title = harness::OneShot {
        prompt: "Name this.".into(),
        cwd: desk.work(),
        model: None,
        limit: SOON,
    };
    assert_eq!(desk.claude.complete(title).await.unwrap(), "OK");
    {
        let requests = desk.api.requests.lock();
        assert_eq!(requests.len(), 1, "one answer, one request");
        assert!(requests[0]["tools"].as_array().is_none_or(Vec::is_empty));
    }
    let projects = std::fs::read_dir(desk.folder.path().join("config/projects"));
    let files = projects
        .into_iter()
        .flatten()
        .flatten()
        .flat_map(|folder| std::fs::read_dir(folder.path()).into_iter().flatten().flatten());
    let saved: Vec<_> = files.filter(|file| file.path().extension().is_some()).collect();
    assert!(saved.is_empty(), "{saved:?}");
}
