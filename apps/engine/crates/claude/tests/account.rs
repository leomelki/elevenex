//! The installed `claude` with the account it is signed in to. Each run spends
//! six tiny prompts on the cheapest model:
//!
//! `cargo test -p claude --test account -- --ignored --nocapture`

// A test that cannot go on should stop there.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use claude::Claude;
use common::{SOON, comparable, ids, launch, life, prompt, shown, texts};
use harness::{
    AskKind, Body, Cut, Decision, Event, Fork, Harness, Launch, OneShot, Outcome, Saved,
    testing::Recorder,
};
use proc::Environments;
use std::{path::Path, time::Instant};

/// Deletes what this test saved, and nothing else.
struct Cleanup(Vec<std::path::PathBuf>);
impl Drop for Cleanup {
    fn drop(&mut self) {
        for file in &self.0 {
            let _ = std::fs::remove_file(file);
            let _ = std::fs::remove_dir_all(file.with_extension(""));
            if let Some(project) = file.parent() {
                let _ = std::fs::remove_dir(project.join("memory"));
                // Only when it is empty.
                let _ = std::fs::remove_dir(project);
            }
        }
    }
}
fn saved_file(id: &str) -> std::path::PathBuf {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap();
    let projects = std::fs::read_dir(Path::new(&home).join(".claude/projects")).unwrap();
    let name = format!("{id}.jsonl");
    projects.map(|project| project.unwrap().path().join(&name)).find(|file| file.exists()).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "spends the subscription"]
async fn a_conversation_from_start_to_copy() {
    let folder = testkit::folder().unwrap();
    let life = life();
    let claude = Claude::new(&life.0, Environments::new(), None);
    let mut cleanup = Cleanup(vec![]);

    let start = Instant::now();
    let catalog = claude.catalog(false).await.unwrap();
    println!(
        "catalog in {:?}: {} models, default {:?} with effort {:?}",
        start.elapsed(),
        catalog.models.len(),
        catalog.default_model,
        catalog.default_effort
    );
    let mut options: Launch = launch(folder.path());
    options.selection.model = Some("haiku".into());
    options.selection.effort = Some("low".into());
    options.permission_mode = Some("default".into());

    let (events, mut seen) = Recorder::new();
    let start = Instant::now();
    let talk = claude.start(options.clone(), events).await.unwrap();
    println!("started in {:?}", start.elapsed());

    // 1: what is streamed is what is saved.
    let first = prompt("Reply with exactly: OK");
    let start = Instant::now();
    talk.send(first.clone()).await.unwrap();
    println!("accepted in {:?}", start.elapsed());
    let ended = |event: &Event| matches!(event, Event::TurnEnded { .. });
    let done = |event: &Event| matches!(event, Event::TurnEnded { outcome: Outcome::Done });
    assert!(done(seen.until(SOON, ended).await), "{:#?}", seen.seen.last());
    println!("answered in {:?}", start.elapsed());
    let native_id = seen.seen.iter().find_map(|event| match event {
        Event::Bound { native_id, .. } => Some(native_id.clone()),
        _ => None,
    });
    let saved = Saved { native_id: native_id.unwrap(), state: None, cwd: folder.path().to_owned() };
    cleanup.0.push(saved_file(&saved.native_id));

    // 2: a permission is asked for and granted.
    talk.send(prompt("Use the Bash tool to run exactly: touch made-here")).await.unwrap();
    let asked = |event: &Event| matches!(event, Event::Asked(_) | Event::TurnEnded { .. });
    let Event::Asked(ask) = seen.until(SOON, asked).await else { panic!("it did not ask") };
    let AskKind::Permission { input, can_always, .. } = &ask.kind else { panic!("{ask:?}") };
    println!("asked about {:?}, can remember: {can_always}", input.value()["command"]);
    let id = ask.id.clone();
    assert!(!folder.path().join("made-here").exists());
    talk.decide(id, Decision::Approve { always: false }).await.unwrap();
    assert!(done(seen.until(SOON, ended).await), "{:#?}", seen.seen.last());
    assert!(folder.path().join("made-here").exists());

    // 3: stopped while writing.
    talk.send(prompt("Count from 1 to 200, one number per line, without tools.")).await.unwrap();
    seen.until(SOON, |event| matches!(event, Event::Append { .. })).await;
    let start = Instant::now();
    talk.interrupt().await.unwrap();
    let outcome = seen.until(SOON, ended).await;
    assert!(matches!(outcome, Event::TurnEnded { outcome: Outcome::Interrupted }), "{outcome:?}");
    println!("stopped in {:?}", start.elapsed());

    let start = Instant::now();
    talk.close().await;
    println!("closed in {:?}", start.elapsed());
    let live = shown(&seen.seen);
    let history = claude.history(saved.clone(), None).await.unwrap();
    println!(
        "shown: {:?}",
        texts(&live).iter().map(|text| base::clip(text, 40).text).collect::<Vec<_>>()
    );
    println!("ids: {:?}", ids(&history.items));
    assert_eq!(comparable(live), comparable(history.items.iter().map(|item| (**item).clone())));
    let usage: Vec<_> = seen
        .seen
        .iter()
        .filter(|event| matches!(event, Event::Context(_) | Event::Plan(_)))
        .collect();
    println!("usage: {usage:?}");

    // 4: it still knows what was said.
    let resumed = Launch { saved: Some(saved.clone()), ..options.clone() };
    let (events, mut seen) = Recorder::new();
    let start = Instant::now();
    let talk = claude.start(resumed, events).await.unwrap();
    println!("resumed in {:?}", start.elapsed());
    talk.send(prompt("Which command did you run earlier? Reply with only that.")).await.unwrap();
    assert!(done(seen.until(SOON, ended).await), "{:#?}", seen.seen.last());
    let said = texts(&shown(&seen.seen));
    println!("resumed: {said:?}");
    assert!(said.last().unwrap().contains("made-here"), "{said:?}");
    talk.close().await;

    // 5: a copy from before the second prompt does not.
    let prompts: Vec<_> = history.items.iter().filter(|item| item.starts_turn()).collect();
    let before = std::fs::read(&cleanup.0[0]).unwrap();
    let cut = Cut::Before(prompts[1].id.clone());
    let copy = claude.fork(Fork { from: saved.clone(), cut, cwd: folder.path().into() });
    let copy = copy.await.unwrap();
    cleanup.0.push(saved_file(&copy.native_id));
    let (events, mut seen) = Recorder::new();
    let talk = claude.start(Launch { saved: Some(copy.clone()), ..options }, events).await.unwrap();
    talk.send(prompt("Have you run a command yet? Reply with only yes or no.")).await.unwrap();
    assert!(done(seen.until(SOON, ended).await), "{:#?}", seen.seen.last());
    let said = texts(&shown(&seen.seen));
    println!("copy: {said:?}");
    assert!(said.last().unwrap().to_lowercase().contains("no"), "{said:?}");
    talk.close().await;
    let copied = claude.history(copy, None).await.unwrap();
    assert_eq!(copied.items[0].id, history.items[0].id);
    assert_eq!(std::fs::read(&cleanup.0[0]).unwrap(), before, "the original is untouched");
    assert!(matches!(copied.items[1].body, Body::Assistant { .. }));

    // 6: a title.
    let start = Instant::now();
    let title = OneShot {
        prompt: "A title of at most four words for: fix the login button".into(),
        cwd: folder.path().into(),
        model: None,
        limit: SOON,
    };
    let title = claude.complete(title).await.unwrap();
    println!("title in {:?}: {title:?}", start.elapsed());
}
