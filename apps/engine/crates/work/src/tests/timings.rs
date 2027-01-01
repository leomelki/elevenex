//! How long people wait, in a repository of your choice:
//! `ELEVENEX_WORK_REPO=/path cargo test --release -p work timings -- --ignored --nocapture`

use super::world::{World, new_task, write};
use std::{path::Path, time::Instant};

#[tokio::test]
#[ignore = "measures; needs a repository"]
async fn timings() {
    let source = std::env::var("ELEVENEX_WORK_REPO").unwrap();
    let world = World::new().await;
    let root = world.path("repo");
    let here = world.path("");
    world.git(&here, &["clone", "--quiet", &source, root.to_str().unwrap()]);
    let files = world.git(&root, &["ls-files"]).lines().count();
    let repo = world.link("bench", Path::new(&root)).await;
    println!("{files} files");
    for round in ["new folder", "reused folder", "reused folder"] {
        let started = Instant::now();
        let task = world.work.create_task(new_task(repo, round)).await.unwrap();
        let accepted = started.elapsed();
        let mut feed = world.bus.subscribe();
        let mut step = task.setup_step;
        while step.is_some() {
            feed.next().await;
            let now = world.work.task(task.id).await.unwrap().setup_step;
            if now != step {
                println!("  {step:?} until {:?}", started.elapsed());
            }
            step = now;
        }
        world.ready(task.id).await;
        println!("{round}: accepted {accepted:?}, ready {:?}", started.elapsed());
        let folder = world.root(task.id).await;
        write(&folder, "README.md", "x");
        let asked = Instant::now();
        world.place(task.id).await;
        let place = asked.elapsed();
        let asked = Instant::now();
        world.work.git_summary(task.id).await.unwrap();
        let scan = asked.elapsed();
        let _follow = world.work.follow(task.id).await;
        world.work.git_summary(task.id).await.unwrap();
        let asked = Instant::now();
        world.work.git_summary(task.id).await.unwrap();
        println!("  checkout {place:?}, summary {scan:?}, unchanged {:?}", asked.elapsed());
        world.git(&folder, &["checkout", "--quiet", "."]);
        let asked = Instant::now();
        world.finish(task.id).await;
        println!("  closed {:?}", asked.elapsed());
    }
}

/// Two active tasks tracking the same busy branch. Keep setup and the cost of
/// moving the remote-tracking ref outside the measured interval.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "builds a disposable monorepo with a long upstream history"]
async fn moving_upstream() {
    use std::{
        io::Write,
        process::{Command, Stdio},
    };

    let world = World::new().await;
    let (repo, root, _) = world.cloned().await;
    let mut import = Command::new("git")
        .args(["fast-import", "--quiet"])
        .current_dir(&root)
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = std::io::BufWriter::new(import.stdin.take().unwrap());
    for n in 0..=10_000 {
        writeln!(
            input,
            "commit refs/heads/stream\ncommitter A <a@b> {} +0000\ndata 1\nx",
            1_700_000_000 + n
        )
        .unwrap();
        if n == 0 {
            writeln!(input, "from refs/heads/main").unwrap();
            for file in 0..12_000 {
                writeln!(input, "M 100644 inline src/m{}/f{file}.ts\ndata 2\nx\n", file / 50)
                    .unwrap();
            }
        }
        writeln!(input).unwrap();
    }
    input.flush().unwrap();
    drop(input);
    assert!(import.wait().unwrap().success());
    world.git(&root, &["push", "--quiet", "origin", "stream~10000:refs/heads/main"]);
    let first = world.task(repo, "First").await.id;
    let second = world.task(repo, "Second").await.id;
    let mut follows = Vec::new();
    for task in [first, second] {
        let folder = world.root(task).await;
        world.git(&folder, &["branch", "--set-upstream-to=origin/main"]);
        assert!(folder.join("src/m0/f0.ts").is_file());
        write(&folder, "local.txt", "in progress\n");
        follows.push(world.work.follow(task).await);
        assert_eq!(world.work.git_summary(task).await.unwrap().files, 1);
    }
    for ahead in [0, 1] {
        if ahead == 1 {
            for task in [first, second] {
                let folder = world.root(task).await;
                let message = format!("local work in {task}");
                world.git(&folder, &["commit", "--quiet", "--allow-empty", "-m", &message]);
            }
        }
        let mut times = Vec::new();
        for skip in (0..11).rev() {
            world
                .git(&root, &["update-ref", "refs/remotes/origin/main", &format!("stream~{skip}")]);
            let started = Instant::now();
            let (a, b) =
                tokio::try_join!(world.work.git_summary(first), world.work.git_summary(second))
                    .unwrap();
            times.push(started.elapsed());
            for summary in [a, b] {
                assert_eq!(
                    (summary.files, summary.ahead, summary.behind),
                    (1, ahead, 10_000 - skip)
                );
            }
        }
        let initial = times.remove(0);
        times.sort();
        println!(
            "12,000 files, 10,000 incoming commits, two worktrees, {ahead} ahead, initial {initial:?}, median refresh {:?}",
            times[5]
        );
    }
}
