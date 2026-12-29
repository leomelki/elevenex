//! The Codex CLI installed on this machine. Ignored by default.
//!
//! `signed_out` needs no account and costs nothing: it runs in an empty home.
//! `signed_in` uses the account of whoever runs it for four tiny prompts with
//! the smallest model, and names the conversations it leaves behind.
//!
//! ```text
//! cargo test -p codex --test installed -- --ignored --nocapture signed_out
//! ```
#![allow(clippy::unwrap_used, clippy::expect_used)]

use base::{Life, SessionId};
use codex::Codex;
use harness::{
    AskKind, Body, Conversation, Cut, Decision, Event, Fork, Harness, Item, Launch, OneShot,
    Outcome, Prompt, Saved, Selection, Timeline, testing::Recorder,
};
use proc::{Environment, Environments};
use std::{
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

const LIMIT: Duration = Duration::from_secs(120);

struct Talk {
    conversation: Arc<dyn Conversation>,
    events: Recorder,
    saved: Saved,
    prompts: usize,
}

impl Talk {
    async fn start(codex: &Codex, launch: Launch) -> Self {
        let (events, recorder) = Recorder::new();
        let cwd = launch.cwd.clone();
        let started = Instant::now();
        let conversation = codex.start(launch, events).await.unwrap();
        println!("started in {:?}", started.elapsed());
        let saved = Saved { native_id: String::new(), state: None, cwd };
        let mut talk = Self { conversation, events: recorder, saved, prompts: 0 };
        talk.until(|event| matches!(event, Event::Bound { .. })).await;
        talk
    }
    async fn until(&mut self, wanted: impl Fn(&Event) -> bool) -> Event {
        let before = self.events.seen.len();
        self.events.until(LIMIT, wanted).await;
        for event in &self.events.seen[before..] {
            if let Event::Bound { native_id, state } = event {
                self.saved.native_id.clone_from(native_id);
                self.saved.state.clone_from(state);
            }
        }
        let last = self.events.seen.pop().unwrap();
        let copy = match &last {
            Event::Item(item) => Event::Item(item.clone()),
            Event::Asked(ask) => Event::Asked(ask.clone()),
            Event::TurnEnded { outcome } => Event::TurnEnded { outcome: outcome.clone() },
            Event::PromptSeen { prompt, item } => {
                Event::PromptSeen { prompt: prompt.clone(), item: item.clone() }
            }
            _ => Event::Work(vec![]),
        };
        self.events.seen.push(last);
        copy
    }
    async fn say(&mut self, text: &str) {
        self.prompts += 1;
        let prompt = Prompt { id: base::uuid().into(), text: text.into(), images: vec![] };
        self.conversation.send(prompt).await.unwrap();
    }
    async fn seen(&mut self) -> Arc<str> {
        match self.until(|event| matches!(event, Event::PromptSeen { .. })).await {
            Event::PromptSeen { item, .. } => item,
            _ => unreachable!(),
        }
    }
    async fn end(&mut self) -> Outcome {
        match self.until(|event| matches!(event, Event::TurnEnded { .. })).await {
            Event::TurnEnded { outcome } => outcome,
            _ => unreachable!(),
        }
    }
    /// What someone watching would see now.
    fn items(&self) -> Vec<Item> {
        let mut items: Vec<Item> = Vec::new();
        for event in &self.events.seen {
            match event {
                Event::Item(item) => match items.iter_mut().find(|old| old.id == item.id) {
                    Some(old) => *old = (**item).clone(),
                    None => items.push((**item).clone()),
                },
                Event::Append { id, text } => {
                    let item = items.iter_mut().find(|item| item.id == *id).unwrap();
                    if let Body::Assistant { text: old, .. } | Body::Thinking { text: old } =
                        &mut item.body
                    {
                        old.push_str(text);
                    }
                }
                Event::Remove { id } => items.retain(|item| item.id != *id),
                _ => {}
            }
        }
        items
    }
}

fn launch(cwd: &Path) -> Launch {
    Launch {
        session: SessionId::from_row(1),
        cwd: cwd.to_owned(),
        saved: None,
        selection: Selection::default(),
        permission_mode: None,
        plan: false,
        mcp: None,
        instructions: Some("Be brief.".into()),
        extra_dirs: vec![],
    }
}

/// Everything a live conversation reported is in saved history, the same.
fn assert_same(live: &[Item], saved: &Timeline) {
    let saved: Vec<&Item> = saved.items.iter().map(|item| &**item).collect();
    assert_eq!(live.iter().collect::<Vec<_>>(), saved);
    println!("{} items are the same live and saved", live.len());
}

#[tokio::test]
#[ignore = "needs Codex CLI, opens two threads in an empty home without sending a prompt"]
async fn managed_profiles() {
    let home = testkit::folder().unwrap();
    let work = testkit::folder().unwrap();
    // With no Windows sandbox choice Codex deliberately downgrades workspace
    // writes to read-only. This config only affects the disposable test home.
    tokio::fs::write(
        home.path().join("config.toml"),
        "[windows]\nsandbox = \"elevated\"\n[sandbox_workspace_write]\nnetwork_access = true\n",
    )
    .await
    .unwrap();
    let mut vars: Vec<_> = std::env::vars_os().collect();
    vars.push(("CODEX_HOME".into(), home.path().into()));
    let life = Life::new();
    let codex = Codex::new(&life, Environments::fixed(Environment::from_vars(vars)));
    for access in [harness::ManagedAccess::Workspace, harness::ManagedAccess::Synthesis] {
        let (events, _recorder) = Recorder::new();
        let mut launch = launch(work.path());
        launch.permission_mode = Some(harness::UNRESTRICTED.into());
        launch.extra_dirs.push(home.path().to_owned());
        let talk = codex.start_managed(launch, events, access).await.unwrap();
        assert!(talk.set_permission_mode(harness::UNRESTRICTED.into()).await.is_err());
        talk.close().await;
    }
    codex.shutdown().await;
    assert!(life.close(Duration::from_secs(5)).await);
}

#[tokio::test]
#[ignore = "needs the Codex CLI"]
async fn signed_out() {
    let home = testkit::folder().unwrap();
    let work = testkit::folder().unwrap();
    let mut vars: Vec<_> = std::env::vars_os().collect();
    vars.push(("CODEX_HOME".into(), home.path().into()));
    let environments = Environments::fixed(Environment::from_vars(vars));
    let life = Life::new();
    let codex = Codex::new(&life, environments);

    let started = Instant::now();
    let catalog = codex.catalog(false).await.unwrap();
    println!("catalog in {:?}: {:?}", started.elapsed(), catalog.unavailable);
    assert!(catalog.unavailable.is_some());

    let mut talk = Talk::start(&codex, launch(work.path())).await;
    assert!(talk.saved.state.is_some(), "nothing is saved yet");
    let empty = codex.history(talk.saved.clone(), None).await.unwrap();
    assert!(empty.items.is_empty());
    for mode in ["auto", "acceptEdits", "bypassPermissions", "default"] {
        talk.conversation.set_permission_mode(mode.into()).await.unwrap();
    }
    talk.conversation.set_plan(true).await.unwrap();
    talk.conversation.set_plan(false).await.unwrap();

    // Codex cannot sign in, so it tries again until it is told to stop.
    talk.say("Reply with OK").await;
    let first = talk.seen().await;
    talk.until(|event| {
        matches!(event, Event::Item(item)
        if matches!(&item.body, Body::Notice(notice) if notice.title == "Trying again"))
    })
    .await;
    talk.conversation.interrupt().await.unwrap();
    assert_eq!(talk.end().await, Outcome::Interrupted);
    assert!(talk.saved.state.is_none(), "now it is saved");
    let history = codex.history(talk.saved.clone(), None).await.unwrap();
    assert_same(&talk.items(), &history);

    talk.say("Reply with OK again").await;
    let second = talk.seen().await;
    let ended = talk.end().await;
    assert!(matches!(ended, Outcome::Failed { .. }), "{ended:?}");
    let grown = codex.history(talk.saved.clone(), Some(history.clone())).await.unwrap();
    assert_same(&talk.items(), &grown);
    assert_eq!(grown.epoch, history.epoch);
    talk.conversation.close().await;

    let cwd = work.path().to_owned();
    let fork = |cut| codex.fork(Fork { from: talk.saved.clone(), cut, cwd: cwd.clone() });
    for (cut, left) in [
        (Cut::End, grown.items.len()),
        (Cut::Before(second.clone()), history.items.len()),
        (Cut::After(first.clone()), history.items.len()),
        (Cut::Before(first.clone()), 0),
    ] {
        let started = Instant::now();
        let copy = fork(cut.clone()).await.unwrap();
        println!("fork {cut:?} in {:?}", started.elapsed());
        let copied = codex.history(copy.clone(), None).await.unwrap();
        assert_eq!(copied.items[..], grown.items[..left], "the copy has the same ids");
        let resumed = Launch { saved: Some(copy.clone()), ..launch(work.path()) };
        let resumed = Talk::start(&codex, resumed).await;
        assert_eq!(resumed.saved.native_id, copy.native_id);
        resumed.conversation.close().await;
    }
    let after = codex.history(talk.saved.clone(), None).await.unwrap();
    assert_eq!(after.items, grown.items, "the original is untouched");

    codex.shutdown().await;
    assert!(life.close(Duration::from_secs(5)).await);
}

#[tokio::test]
#[ignore = "spends four prompts of the user's subscription"]
async fn signed_in() {
    let work = testkit::folder().unwrap();
    let life = Life::new();
    let codex = Codex::new(&life, Environments::new());
    let started = Instant::now();
    let catalog = codex.catalog(false).await.unwrap();
    println!("{} models in {:?}", catalog.models.len(), started.elapsed());
    let small = catalog.models.iter().find(|model| model.id.contains("luna")).unwrap();
    let selection =
        Selection { model: Some(small.id.clone()), effort: Some("low".into()), fast: false };
    let small = || Launch { selection: selection.clone(), ..launch(work.path()) };

    // A command that runs, one that is refused with a reason, and an answer.
    let mut talk = Talk::start(&codex, small()).await;
    talk.say(
        "First run the command: echo elevenex. Then run the command: whoami, with \
         sandbox_permissions=require_escalated and the justification 'a test'. \
         Then reply with DONE.",
    )
    .await;
    let first = talk.seen().await;
    loop {
        let asked = talk.until(|event| matches!(event, Event::Asked(_))).await;
        let Event::Asked(ask) = asked else { unreachable!() };
        let AskKind::Permission { input, .. } = &ask.kind else { panic!("{ask:?}") };
        if input.value()["command"].as_str().unwrap().contains("whoami") {
            let reason = Some("Do not run it. Reply with REFUSED instead.".to_owned());
            talk.conversation.decide(ask.id, Decision::Deny { reason }).await.unwrap();
            break;
        }
        talk.conversation.decide(ask.id, Decision::Approve { always: false }).await.unwrap();
    }
    assert_eq!(talk.end().await, Outcome::Done);
    let items = talk.items();
    for item in &items {
        println!("  {}", format!("{:?}", item.body).chars().take(160).collect::<String>());
    }
    assert!(items.iter().any(|item| matches!(&item.body, Body::Result(result)
        if result.text.trim() == "elevenex"
            && result.execution.as_ref().unwrap().exit_code == Some(0))));
    assert!(matches!(&items.last().unwrap().body, Body::Assistant { text, .. }
        if text.contains("REFUSED")));
    let history = codex.history(talk.saved.clone(), None).await.unwrap();
    assert_same(&items, &history);

    // Stopping in the middle of an answer.
    talk.say("Count from 1 to 500 in words, one per line. Do not use tools.").await;
    let third = talk.seen().await;
    talk.until(|event| matches!(event, Event::Append { .. })).await;
    let stopping = Instant::now();
    talk.conversation.interrupt().await.unwrap();
    assert_eq!(talk.end().await, Outcome::Interrupted);
    println!("stopped in {:?}", stopping.elapsed());
    let stopped = codex.history(talk.saved.clone(), Some(history.clone())).await.unwrap();
    assert_same(&talk.items(), &stopped);

    // Closing, and going on in another process.
    talk.conversation.close().await;
    codex.shutdown().await;
    let codex = Codex::new(&life, Environments::new());
    let resumed = Launch { saved: Some(talk.saved.clone()), ..small() };
    let mut again = Talk::start(&codex, resumed).await;
    again.say("Which word did the echo command print? Reply with that word only.").await;
    assert_eq!(again.end().await, Outcome::Done);
    let items = again.items();
    let Body::Assistant { text, .. } = &items.last().unwrap().body else { panic!("{items:?}") };
    println!("after resuming: {text}");
    assert!(text.to_lowercase().contains("elevenex"));
    let all = codex.history(talk.saved.clone(), Some(stopped.clone())).await.unwrap();
    assert_eq!(all.items[..stopped.items.len()], stopped.items[..]);
    assert_eq!(all.items.len(), stopped.items.len() + items.len());
    again.conversation.close().await;

    // Forking costs nothing.
    let mut made = vec![talk.saved.native_id.clone()];
    for (cut, left) in [
        (Cut::Before(third), history.items.len()),
        (Cut::After(first), history.items.len()),
        (Cut::End, all.items.len()),
    ] {
        let started = Instant::now();
        let from = talk.saved.clone();
        let copy = codex.fork(Fork { from, cut, cwd: work.path().into() }).await.unwrap();
        println!("fork in {:?}", started.elapsed());
        made.push(copy.native_id.clone());
        let copied = codex.history(copy, None).await.unwrap();
        assert_eq!(copied.items[..], all.items[..left]);
    }
    let after = codex.history(talk.saved.clone(), None).await.unwrap();
    assert_eq!(after.items, all.items, "the original is untouched");

    let started = Instant::now();
    let answer = codex.complete(OneShot {
        prompt: "Reply with OK".into(),
        cwd: work.path().into(),
        model: None,
        limit: LIMIT,
    });
    println!("one-off answer {:?} in {:?}", answer.await.unwrap(), started.elapsed());
    codex.shutdown().await;
    assert!(life.close(Duration::from_secs(5)).await);
    println!("delete these: {made:?}");
}

#[tokio::test]
#[ignore = "spends one prompt of the user's subscription"]
async fn stopping_ends_the_command_being_waited_for() {
    let work = testkit::folder().unwrap();
    let life = Life::new();
    let codex = Codex::new(&life, Environments::new());
    let catalog = codex.catalog(false).await.unwrap();
    let small = catalog.models.iter().find(|model| model.id.contains("luna")).unwrap();
    let selection =
        Selection { model: Some(small.id.clone()), effort: Some("low".into()), fast: false };
    let mode = Some("bypassPermissions".into());
    let launch = Launch { selection, permission_mode: mode, ..launch(work.path()) };
    let mut talk = Talk::start(&codex, launch).await;
    let ping = if cfg!(windows) { "ping -n 60 127.0.0.1" } else { "ping -c 60 127.0.0.1" };
    talk.say(&format!("Run this command and wait until it ends: {ping}")).await;
    talk.until(|event| matches!(event, Event::Item(item) if matches!(&item.body,
        Body::Result(result) if result.execution.as_ref().is_some_and(|run| run.exit_code.is_none()))))
        .await;
    println!("the command runs and shows its output");
    talk.conversation.interrupt().await.unwrap();
    assert_eq!(talk.end().await, Outcome::Interrupted);
    let items = talk.items();
    let result = items.iter().rev().find_map(|item| match &item.body {
        Body::Result(result) => Some(result.clone()),
        _ => None,
    });
    println!("it ended with {:?}", result.unwrap().execution);
    tokio::time::sleep(Duration::from_secs(1)).await;
    let work = talk.events.seen.iter().rev().find_map(|event| match event {
        Event::Work(work) => Some(work.len()),
        _ => None,
    });
    assert_eq!(work.unwrap_or(0), 0, "nothing is left running");
    let history = codex.history(talk.saved.clone(), None).await.unwrap();
    assert_same(&items, &history);
    talk.conversation.close().await;
    codex.shutdown().await;
    println!("delete this: {}", talk.saved.native_id);
}

/// `CODEX_THREADS` names conversations to time. Prints sizes, no contents.
#[tokio::test]
#[ignore = "reads conversations named by CODEX_THREADS"]
async fn history_speed() {
    let life = Life::new();
    let codex = Codex::new(&life, Environments::new());
    codex.catalog(false).await.unwrap();
    let threads = std::env::var("CODEX_THREADS").unwrap();
    for thread in threads.split_whitespace() {
        let saved = Saved { native_id: thread.into(), state: None, cwd: "/".into() };
        let started = Instant::now();
        let first = codex.history(saved.clone(), None).await.unwrap();
        let cold = started.elapsed();
        let started = Instant::now();
        let again = codex.history(saved.clone(), Some(first.clone())).await.unwrap();
        let (items, bytes) = (first.items.len(), first.weight());
        let same = Arc::ptr_eq(&first, &again);
        println!("{items} items, {bytes} bytes: {cold:?}, again {:?} {same}", started.elapsed());
        let agents = first.items.iter().filter_map(|item| match &item.body {
            Body::Call(call) => call.agent.as_ref().map(|agent| (agent.id.clone(), agent.status)),
            _ => None,
        });
        for (agent, status) in agents {
            let page = codex.agent(saved.clone(), agent, None).await.unwrap();
            println!("  agent {status:?}/{:?}: {} items", page.status, page.items.len());
        }
    }
    codex.shutdown().await;
}
