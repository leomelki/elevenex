//! Timings in a real checkout that is very large. This edits, stages and commits, so point it at a
//! disposable copy:
//! `ELEVENEX_LARGE_REPO=/path cargo test -p git --release --test existing -- --ignored --nocapture`
#![allow(clippy::unwrap_used, clippy::expect_used)]

use base::Life;
use git::{BranchQuery, Git, NewCommit, Pick, Target, Which};
use proc::{Environment, Environments};
use std::{
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};

fn run(root: &Path, args: &[&str]) {
    let done = Command::new("git")
        .args(["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"])
        .args(["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"])
        .args(args)
        .current_dir(root)
        .output()
        .unwrap();
    assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
}

fn write(root: &Path, name: &str, text: &str) {
    let file = root.join(name);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
}

async fn time<T>(what: &str, work: impl Future<Output = T>) -> T {
    let started = Instant::now();
    let value = Box::pin(work).await;
    println!("{:>9.1} ms  {what}", started.elapsed().as_secs_f64() * 1000.0);
    value
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a large repository that may be changed"]
async fn timings_in_a_large_checkout() {
    let Some(root) = std::env::var_os("ELEVENEX_LARGE_REPO").map(PathBuf::from) else { return };
    let root = git::canonical(&root).unwrap();
    let life = Life::new();
    // Signing asks for a key that may not be there, and hooks do work of their own.
    let vars = [
        ("GIT_CONFIG_COUNT", "2"),
        ("GIT_CONFIG_KEY_0", "commit.gpgsign"),
        ("GIT_CONFIG_VALUE_0", "false"),
        ("GIT_CONFIG_KEY_1", "core.hooksPath"),
        ("GIT_CONFIG_VALUE_1", "/dev/null"),
    ];
    let vars = std::env::vars_os().chain(vars.map(|(key, value)| (key.into(), value.into())));
    let git = Git::new(Environments::fixed(Environment::from_vars(vars)), life.clone());
    let worktree = time("open", git.worktree(&root)).await.unwrap();
    let repository = worktree.repository().clone();
    let name = "elevenex-timing.txt";

    println!("\nFirst look");
    for _ in 0..2 {
        time("summary", worktree.summary()).await.unwrap();
    }
    if root.join(".git/shallow").is_file() {
        // A slow walk has the engine write a commit graph in the background. Once is enough.
        let graphs = root.join(".git/elevenex/graphs");
        let ready = || {
            let graphs = std::fs::read_dir(&graphs).into_iter().flatten().flatten();
            graphs.into_iter().any(|graph| graph.path().join("ready").is_file())
        };
        let base = repository.default_base().await.unwrap().unwrap();
        let theirs = repository.find_ref(&base).await.unwrap().unwrap();
        let ours = worktree.head().await.unwrap().commit.unwrap();
        time("merge base", repository.merge_base(ours, theirs)).await.unwrap();
        time("commit graph", async {
            for _ in 0..240 {
                if ready() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        })
        .await;
    }
    println!("\nAfter an edit");
    for round in 0..3 {
        write(&root, name, &format!("{round}\n"));
        time("summary", worktree.summary()).await.unwrap();
        time("snapshot", worktree.snapshot()).await.unwrap();
    }
    println!("\nAfter `git add`");
    for round in 0..3 {
        write(&root, name, &format!("staged {round}\n"));
        run(&root, &["add", name]);
        time("summary", worktree.summary()).await.unwrap();
        time("snapshot", worktree.snapshot()).await.unwrap();
        time("staged tree", worktree.staged_tree()).await.unwrap();
    }
    println!("\nCommit");
    let turn = repository.exclusive("Timing", Duration::from_secs(5)).await.unwrap();
    let commit =
        NewCommit { message: "Timing".into(), files: vec![Pick::file(name.into())], on: None };
    time("commit one file", worktree.commit(&turn, commit)).await.unwrap();
    drop(turn);
    time("summary", worktree.summary()).await.unwrap();
    time("snapshot", worktree.snapshot()).await.unwrap();

    println!("\nWhat else a task needs");
    let new = time("list of new files", worktree.file_names(Which::New)).await.unwrap();
    assert!(new.is_empty());
    time("list of tracked files", worktree.file_names(Which::Tracked)).await.unwrap();
    time("safety", worktree.safety()).await.unwrap();
    let turn = repository.exclusive("Timing", Duration::from_secs(5)).await.unwrap();
    let here = worktree.head().await.unwrap().branch.unwrap();
    let before = repository.resolve("HEAD~20").await.unwrap();
    time("switch back 20 commits", worktree.switch(&turn, Target::Commit(before))).await.unwrap();
    time("summary", worktree.summary()).await.unwrap();
    time("switch again", worktree.switch(&turn, Target::Branch(here))).await.unwrap();
    time("summary", worktree.summary()).await.unwrap();
    let snapshot = time("snapshot", worktree.snapshot()).await.unwrap();
    drop(turn);
    time("comparison with those", repository.compare(before, snapshot.tree)).await.unwrap();
    println!("\nHistory and branches");
    let base = repository.default_base().await.unwrap().unwrap();
    let theirs = repository.find_ref(&base).await.unwrap().unwrap();
    let ours = worktree.head().await.unwrap().commit.unwrap();
    time("merge base", repository.merge_base(ours, theirs)).await.unwrap();
    time("divergence", repository.divergence(ours, theirs)).await.unwrap();
    time("unpushed", repository.unpushed(ours, 1000)).await.unwrap();
    let query = |text: &str| BranchQuery { text: text.into(), limit: 50, ..Default::default() };
    time("branches", repository.branches(query(""), Some(&worktree))).await.unwrap();
    time("branches by name", repository.branches(query("fix"), Some(&worktree))).await.unwrap();
    run(&root, &["reset", "--quiet", "--hard", "HEAD~1"]);
    life.close(Duration::from_secs(10)).await;
}
