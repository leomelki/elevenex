//! How long a person waits, on a conversation of 50 MB.
//!
//! `cargo test --release -p chat --test chat -- --ignored --nocapture bench`

use crate::{
    fake::{call, exited, said},
    reader::{Reader, list},
    world::{TASK, World},
};
use harness::{Body, Event, Item, Phase, ToolKind, UserMessage};
use serde_json::json;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

/// Bytes the process has allocated from the system, where that can be asked.
fn memory() -> f64 {
    #[cfg(windows)]
    {
        let script = format!("(Get-Process -Id {}).PrivateMemorySize64", std::process::id());
        let output = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", &script])
            .output()
            .unwrap();
        let bytes: f64 = String::from_utf8_lossy(&output.stdout).trim().parse().unwrap();
        bytes / f64::from(1 << 20)
    }
    #[cfg(not(windows))]
    {
        let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
        let line = status.lines().find(|line| line.starts_with("VmRSS")).unwrap_or_default();
        line.split_whitespace().nth(1).and_then(|kb| kb.parse::<f64>().ok()).unwrap_or(0.0) / 1024.0
    }
}

/// Turns of 40 calls with about 3 KB each, until there are 50 MB.
fn conversation() -> Vec<Arc<Item>> {
    let mut items = Vec::new();
    let (mut bytes, mut n) = (0, 0_i64);
    let mut add = |id: String, body| {
        n += 1;
        let item = Item { id: id.into(), at: base::Millis(1_700_000_000_000 + n * 900), body };
        bytes += item.weight();
        items.push(Arc::new(item));
        bytes
    };
    let line = "fn example(value: &str) -> Result<usize> { value.parse() } // something\n";
    let mut turn = 0;
    loop {
        turn += 1;
        let text = format!("Prompt {turn}: please look into this");
        let prompt = UserMessage { text, editable: true, ..Default::default() };
        add(format!("t{turn}"), Body::User(prompt));
        for step in 0..40 {
            let id = format!("t{turn}-{step}");
            add(format!("{id}-say"), said("Looking at the next file.", Some(Phase::Commentary)));
            let (kind, input) = match step % 4 {
                0 => (ToolKind::Shell, json!({ "command": "cargo test -p chat", "cwd": "/w" })),
                1 => (
                    ToolKind::Edit,
                    json!({ "file_path": "src/a.rs", "new_string": line.repeat(10) }),
                ),
                _ => (ToolKind::Read, json!({ "file_path": "src/lib.rs" })),
            };
            add(id.clone(), call(&id, kind, input));
            add(format!("{id}:result"), exited(&id, &line.repeat(40), 0));
        }
        if add(format!("t{turn}-end"), said(&"The answer. ".repeat(80), Some(Phase::Final)))
            > 50 << 20
        {
            return items;
        }
    }
}

async fn timed<T>(what: &str, runs: u32, mut work: impl AsyncFnMut() -> T) -> Duration {
    let mut times = Vec::new();
    for _ in 0..runs {
        let start = Instant::now();
        std::hint::black_box(work().await);
        times.push(start.elapsed());
    }
    times.sort();
    let middle = times[times.len() / 2];
    println!("{what:<52} {middle:>10.2?}   worst {:>10.2?}", times[times.len() - 1]);
    middle
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "measures a release build"]
async fn bench_a_large_conversation() {
    let limits = chat::Limits { linger: Duration::ZERO, ..Default::default() };
    let world = World::build(limits, Duration::ZERO).await;
    let session = world.session().await;
    world.sends(session, "begin").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    let first = talk.begins(&prompt).await;
    talk.ends().await;
    world.idle(session).await;
    let before = memory();
    let mut items = vec![first];
    items.extend(conversation());
    let count = items.len();
    world.fake.files.lock().insert(talk.native_id.clone(), (1, items));
    println!("{count} items, {:.0} MB held by the agent's side", memory() - before);

    let opened = world.open(session).await;
    println!(
        "opening: {} rows, {} KB",
        list(&opened["items"]).len(),
        opened.to_string().len() / 1024
    );
    let gone = async || {
        while !world.chat.held().is_empty() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    };
    let mut cold = Vec::new();
    for _ in 0..15 {
        gone().await;
        let start = Instant::now();
        let page = world.chat.open(TASK, session, None).await.unwrap();
        let text = serde_json::to_string(&page).unwrap();
        cold.push(start.elapsed());
        assert!(text.len() > 10_000);
    }
    cold.sort();
    println!("{:<52} {:>10.2?}   worst {:>10.2?}", "open, nothing loaded here", cold[7], cold[14]);

    let held = memory();
    let mut viewer = world.chat.watch(TASK, session, None, None).await.unwrap();
    let mut reader = Reader::default();
    reader.take(&mut viewer).await;
    println!("{:<52} {:>8.1} MB", "memory of the feed beyond the items", memory() - held);
    timed("open again while it is loaded", 50, async || {
        serde_json::to_string(&world.chat.open(TASK, session, None).await.unwrap()).unwrap().len()
    })
    .await;
    let mut edge = opened["before"].as_str().unwrap().to_owned();
    timed("page before", 50, async || {
        let page = world.chat.before(TASK, session, &edge).await.unwrap();
        if let Some(before) = &page.before {
            edge = before.to_string();
        }
        serde_json::to_string(&page).unwrap().len()
    })
    .await;
    let row = opened["items"][10].clone();
    let (turn, revision) = (row["id"].as_str().unwrap(), &row["completedTurn"]["revision"]);
    timed("unfold a turn", 50, async || {
        let revision = revision.as_str().unwrap().to_owned();
        let read = world.chat.activity(TASK, session, turn.into(), revision, 0).await.unwrap();
        serde_json::to_string(&read).unwrap().len()
    })
    .await;

    // Streaming at the end of it.
    world.sends(session, "more").await;
    let prompt = talk.prompt().await;
    talk.begins(&prompt).await;
    let mut said = talk.says("Now").await;
    reader.sync(&mut viewer, &mut talk).await;
    timed("a token, from the agent to the reader's JSON", 2_000, async || {
        talk.emit(Event::Append { id: said.id.clone(), text: " word".into() }).await;
        let update = viewer.next().await.unwrap();
        serde_json::to_string(&update).unwrap().len()
    })
    .await;
    let start = Instant::now();
    for _ in 0..100_000 {
        talk.appends(&mut said, "w ").await;
    }
    let text = Reader::default();
    drop(text);
    let mut late = world.chat.watch(TASK, session, None, None).await.unwrap();
    let mut other = Reader::default();
    other.sync(&mut late, &mut talk).await;
    println!("{:<52} {:>10.2?}", "100,000 tokens, all of them", start.elapsed());
    println!("{:<52} {:>10.2?}", "  each", start.elapsed() / 100_000);
    println!("{:<52} {:>8.1} MB", "memory at the end", memory() - before);
}
