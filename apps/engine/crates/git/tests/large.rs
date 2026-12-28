//! Timings on a synthetic repository of 50 000 files and 500 branches:
//! `cargo test -p git --release --test large -- --ignored --nocapture`
#![allow(clippy::unwrap_used, clippy::expect_used)]
mod support;

use git::BranchQuery;
use std::{
    fmt::Write as _,
    process::Stdio,
    time::{Duration, Instant},
};
use support::{Sandbox, write};

const FILES: usize = 50_000;
const BRANCHES: usize = 500;

/// The middle one of several runs.
async fn time<T>(what: &str, runs: usize, mut work: impl AsyncFnMut(usize) -> T) -> Duration {
    let mut times = Vec::new();
    for run in 0..runs {
        let started = Instant::now();
        work(run).await;
        times.push(started.elapsed());
    }
    times.sort();
    println!("{:>9.2} ms  {what}", times[runs / 2].as_secs_f64() * 1000.0);
    times[runs / 2]
}

fn history() -> String {
    let mut text =
        String::from("commit refs/heads/main\ncommitter A <a@b> 1700000000 +0000\ndata 1\nx\n");
    for n in 0..FILES {
        let body: String = (0..20).map(|line| format!("line {line} of file {n}\n")).collect();
        let (module, part) = (n / 500, n / 25 % 20);
        let _ = write!(
            text,
            "M 100644 inline src/m{module:03}/p{part:02}/f{n:05}.ts\ndata {}\n{body}\n",
            body.len()
        );
    }
    for n in 0..BRANCHES {
        let _ = write!(
            text,
            "\ncommit refs/heads/feature/b{n:03}\ncommitter A <a@b> {} +0000\ndata 1\ny\nfrom refs/heads/main\nM 100644 inline b{n:03}.txt\ndata 2\nz\n\n",
            1_700_000_100 + n
        );
    }
    text
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "builds a large repository; run it to see timings"]
async fn timings_on_a_large_repository() {
    // As the installer of Git for Windows sets it up.
    let sandbox = Sandbox::with(&[], "[core]\n\tfscache = true\n");
    let root = sandbox.path("large");
    std::fs::create_dir(&root).unwrap();
    sandbox.run(&root, &["init", "--quiet"]);
    let mut import = std::process::Command::new("git");
    import.args(["fast-import", "--quiet"]).current_dir(&root).stdin(Stdio::piped());
    let mut import = import.spawn().unwrap();
    std::io::Write::write_all(&mut import.stdin.take().unwrap(), history().as_bytes()).unwrap();
    assert!(import.wait().unwrap().success());
    sandbox.run(&root, &["reset", "--quiet", "--hard"]);
    // Half of the branches packed, half as files.
    sandbox.run(&root, &["pack-refs", "--all"]);
    let main = sandbox.id(&root, "main");
    for n in 0..BRANCHES / 2 {
        write(&root, &format!(".git/refs/heads/feature/b{n:03}"), format!("{main}\n"));
    }
    std::thread::sleep(Duration::from_secs(2));
    sandbox.run(&root, &["status"]);

    println!("\n{FILES} files, {BRANCHES} branches, median of several runs");
    let plain = ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"];
    time("git --version (cost of one process)", 9, async |_| sandbox.run(&root, &["version"]))
        .await;
    time("plain `git status`", 9, async |_| sandbox.run(&root, &plain)).await;
    time("open, first time", 1, async |_| sandbox.git.open(&root).await.unwrap()).await;
    time("open", 21, async |_| sandbox.git.open(root.join("src/m001")).await.unwrap()).await;
    let worktree = sandbox.worktree(&root).await;
    let repository = worktree.repository();
    time("head", 21, async |_| worktree.head().await.unwrap()).await;
    time("fingerprint", 21, async |_| worktree.fingerprint(&["refs/heads/main"]).await.unwrap())
        .await;
    let query = |text: &str| BranchQuery { text: text.into(), limit: 50, ..Default::default() };
    time("branches, first page", 21, async |_| {
        assert_eq!(repository.branches(query(""), Some(&worktree)).await.unwrap().total, 501);
    })
    .await;
    time("branches matching `b12`", 21, async |_| {
        assert_eq!(repository.branches(query("b12"), Some(&worktree)).await.unwrap().total, 10);
    })
    .await;
    time("status, clean", 9, async |_| assert!(worktree.status().await.unwrap().is_clean())).await;
    time("snapshot, clean", 9, async |_| worktree.snapshot().await.unwrap()).await;

    for n in 0..200 {
        write(
            &root,
            &format!("src/m{:03}/p00/f{:05}.ts", n % 100, n % 100 * 500 + n / 100),
            "x\ny\n",
        );
    }
    write(&root, "src/new/a.ts", "new\n");
    println!("\n201 changed files");
    time("plain `git status`", 9, async |_| sandbox.run(&root, &plain)).await;
    time("status with line totals, first time", 1, async |_| worktree.summary().await.unwrap())
        .await;
    time("snapshot, first time", 1, async |_| worktree.snapshot().await.unwrap()).await;
    std::thread::sleep(Duration::from_millis(2500));
    worktree.snapshot().await.unwrap();
    time("status with line totals", 9, async |_| worktree.summary().await.unwrap()).await;
    time("snapshot, nothing new", 9, async |_| worktree.snapshot().await.unwrap()).await;
    let snapshot = time("snapshot, one more edit each time", 9, async |run| {
        write(&root, "src/new/a.ts", format!("edit {run}\n"));
        worktree.snapshot().await.unwrap()
    })
    .await;
    let head = worktree.head().await.unwrap().commit.unwrap();
    time("compare with the last commit after an edit", 9, async |run| {
        write(&root, "src/new/a.ts", format!("again {run}\n"));
        let tree = worktree.snapshot().await.unwrap().tree;
        assert_eq!(repository.compare(head, tree).await.unwrap().total, 201);
    })
    .await;
    let tree = worktree.snapshot().await.unwrap().tree;
    let comparison = repository.compare(head, tree).await.unwrap();
    time("one file's diff", 21, async |run| {
        repository.file_diff(&comparison.files[run], 1 << 20).await.unwrap()
    })
    .await;
    assert!(snapshot < Duration::from_secs(5));
}
