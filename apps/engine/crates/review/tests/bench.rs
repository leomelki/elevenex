//! Timings for 5000 changed files among 20 000 and one file of 50 000 lines:
//! `cargo test -p review --release --test bench -- --ignored --nocapture`
#![allow(clippy::unwrap_used, clippy::expect_used)]
mod support;

use review::ChangesRead;
use serde_json::{Value, json};
use session::TurnObserver;
use std::time::{Duration, Instant};
use support::{World, ended, item, page};

const FILES: usize = 20_000;
const CHANGED: usize = 5_000;
const LINES: usize = 50_000;

/// The middle one of several runs, and the slowest.
async fn time<T>(what: &str, runs: usize, mut work: impl AsyncFnMut(usize) -> T) -> T {
    let (mut times, mut last) = (Vec::new(), None);
    for run in 0..runs {
        let started = Instant::now();
        last = Some(work(run).await);
        times.push(started.elapsed().as_secs_f64() * 1000.0);
    }
    times.sort_by(f64::total_cmp);
    println!("{:>9.1} ms  (max {:>7.1})  {what}", times[runs / 2], times[runs - 1]);
    last.unwrap()
}

fn name(n: usize) -> String {
    format!("src/m{:03}/f{n:05}.ts", n / 100)
}
fn body(n: usize, edit: &str) -> String {
    let line = |at| match at {
        7 | 30 => format!("line {at} of {n} {edit}\n"),
        _ => format!("line {at} of file {n}\n"),
    };
    (0..40).map(line).collect()
}

async fn measure(config: &str) {
    let world = World::with(config).await;
    for n in 0..FILES {
        world.write(&name(n), body(n, "as it was"));
    }
    let long = |edit: &str| -> String {
        (0..LINES)
            .map(|at| if at % 2 == 0 { format!("{at} {edit}\n") } else { format!("{at}\n") })
            .collect()
    };
    world.write("long.txt", long("old"));
    world.commit("everything");
    world.run(&["gc", "--quiet"]);
    world.run(&["checkout", "--quiet", "-b", "task"]);
    std::thread::sleep(Duration::from_secs(2));
    world.run(&["status"]);
    let turns = world.turns().await;
    let place = world.place();

    println!("\n{FILES} files, settings {config:?}");
    let begin = async |id: &str| {
        let turn = world.turn(1, id);
        turns.before(turn.clone()).await;
        turn
    };
    let first =
        time("turn: before, clean checkout, first time", 1, async |_| begin("a").await).await;
    time("turn: after, nothing changed", 1, async |_| turns.after(first.clone(), ended("a")).await)
        .await;
    let quiet = async |run: usize| {
        let id = format!("q{run}");
        let turn = begin(&id).await;
        turns.after(turn, ended(&id)).await;
    };
    time("turn: before and after, nothing changed", 9, quiet).await;
    time("turn: before, one file changed, after", 9, async |run| {
        let id = format!("s{run}");
        let turn = begin(&id).await;
        world.write("dir/b.txt", format!("{run}\n"));
        turns.after(turn, ended(&id)).await;
    })
    .await;

    println!("{CHANGED} files changed at once, and all lines of a long one");
    let turn = begin("big").await;
    for n in 0..CHANGED {
        world.write(&name(n * FILES / CHANGED), body(n * FILES / CHANGED, "changed"));
    }
    world.write("long.txt", long("new"));

    // The review is opened before anything has looked at these files.
    let reviews = world.reviews();
    let read = |extra: Value| {
        let mut read = json!({ "taskId": 1, "comparison": "uncommitted", "offset": 0 });
        read.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        read
    };
    let files = async |extra: Value| {
        reviews.files(&place, &serde_json::from_value(read(extra)).unwrap()).await.unwrap()
    };
    let started = Instant::now();
    let quick =
        time("review: first page, never seen before", 1, async |_| files(json!({})).await).await;
    println!("              settling: {}, total: {}", quick.settling, quick.total);
    time("review: next page of it", 9, async |run| {
        files(json!({ "offset": 100 * (run + 1), "revision": quick.revision })).await
    })
    .await;
    // The desktop settles the revision it is showing, even if another edit
    // arrives before Git has finished building the comparison.
    let now = files(json!({ "exact": true, "revision": quick.revision })).await;
    let taken = started.elapsed().as_secs_f64() * 1000.0;
    println!("{taken:>9.1} ms  exact list with all lines counted, after");
    assert!(now.line_totals.add >= 2 * CHANGED + LINES / 2);
    time("review: first page again", 9, async |_| files(json!({})).await).await;
    time("review: next page", 9, async |run| {
        files(json!({ "offset": 100 * (run + 1), "revision": now.revision })).await
    })
    .await;
    time("review: filter by name", 9, async |run| {
        files(json!({ "query": format!("m0{run}"), "revision": now.revision })).await
    })
    .await;
    let window = async |path: &str, offset: usize| {
        let read = read(json!({
            "path": path, "offset": offset, "revision": now.revision, "forceFileLoad": true,
        }));
        reviews.file(&place, &serde_json::from_value(read).unwrap()).await.unwrap()
    };
    time("review: a small file", 21, async |run| window(&name(run * 4), 0).await).await;
    let long =
        time("review: first window of the long file", 1, async |_| window("long.txt", 0).await)
            .await;
    assert_eq!(long.next_offset, Some(200));
    time("review: further windows of it", 99, async |run| window("long.txt", run * 700).await)
        .await;

    let commit = json!({ "taskId": 1, "includeUnstaged": true });
    let commit = serde_json::from_value(commit).unwrap();
    time("commit: preview", 3, async |_| reviews.commit_preview(&place, &commit).await.unwrap())
        .await;

    time("turn: after, everything kept", 1, async |_| {
        turns.after(turn.clone(), ended("big")).await
    })
    .await;
    let session = base::SessionId::from_row(1);
    time("turn: summary for the conversation", 21, async |_| {
        turns.captured(session, vec![vec![item("big")]]).await.unwrap()
    })
    .await;
    let changes = async |path: Option<String>, line_offset| {
        page(&turns, "big", ChangesRead { path, line_offset, ..Default::default() }).await
    };
    time("turn: page of files", 9, async |_| changes(None, 0).await).await;
    time("turn: window of a small file", 21, async |run| changes(Some(name(run * 4)), 0).await)
        .await;
    time("turn: windows of the long file", 21, async |run| {
        changes(Some("long.txt".into()), run * 3000).await
    })
    .await;
    let size = world.store.read(|db| {
        let sum = "SELECT sum(length(files)), sum(length(patches)) FROM turn_change";
        Ok(db.query_row(sum, [], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))?)
    });
    println!("              kept bytes (files, patches): {:?}", size.await.unwrap());

    println!("the next turn, with {CHANGED} files still not committed");
    let turn = time("turn: before", 1, async |_| begin("next").await).await;
    world.write("dir/b.txt", "next\n");
    time("turn: after", 1, async |_| turns.after(turn.clone(), ended("next")).await).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "builds a large repository; run it to see timings"]
async fn timings_with_many_changes() {
    measure("[core]\n\tfscache = true\n").await;
}
