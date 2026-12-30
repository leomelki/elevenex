#![allow(clippy::unwrap_used, clippy::expect_used)]
mod support;

use git::{Head, Operation, Target};
use std::{path::Path, time::Duration};
use support::{Sandbox, has_reftable, read, turn, write};

fn trash(folder: &Path) -> usize {
    let entries = std::fs::read_dir(folder).unwrap().flatten();
    entries.filter(|entry| entry.file_name().to_string_lossy().contains(".removed-")).count()
}

#[tokio::test]
async fn creates_reuses_and_removes_a_worktree() {
    for format in ["--quiet", "--ref-format=reftable"] {
        if format.contains("reftable") && !has_reftable() {
            continue;
        }
        let sandbox = Sandbox::new();
        let root = sandbox.repo_with("repo", &[format]);
        let first = sandbox.id(&root, "HEAD");
        write(&root, "a.txt", "second\n");
        let second = sandbox.commit_all(&root, "second");
        let repository = sandbox.git.open(&root).await.unwrap().repository;
        let turn = turn(&repository).await;
        let path = sandbox.path("pool/one two ü");
        let target = Target::NewBranch { name: "task/one".into(), start: first };
        let worktree = repository.add_worktree(&turn, &path, target).await.unwrap();
        assert_eq!(worktree.root(), path);
        assert_eq!(read(&path, "a.txt"), "one\ntwo\nthree\nfour\nfive\n");
        let on_one = Head { branch: Some("task/one".into()), commit: Some(first) };
        assert_eq!(worktree.head().await.unwrap(), on_one);

        let listed = repository.worktrees().await.unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed[0].is_main && !listed[1].is_main);
        assert_eq!((&listed[1].root, &listed[1].head), (&path, &on_one));
        assert_eq!(repository.at(&listed[1]).head().await.unwrap(), on_one);

        // A branch is in one place at a time.
        let main = Target::Branch("main".into());
        let taken = worktree.switch(&turn, main.clone()).await.unwrap_err();
        assert!(taken.has_code("branch-in-use"), "{taken:?}");
        let other = sandbox.path("pool/two");
        let taken = repository.add_worktree(&turn, &other, main).await.unwrap_err();
        assert!(taken.has_code("branch-in-use") && !other.exists());

        let head = worktree.switch(&turn, Target::Commit(second)).await.unwrap();
        assert_eq!(head, Head { branch: None, commit: Some(second) });
        assert_eq!(read(&path, "a.txt"), "second\n");
        let target = Target::NewBranch { name: "task/two".into(), start: first };
        worktree.switch(&turn, target).await.unwrap();
        worktree.switch(&turn, Target::Branch("task/one".into())).await.unwrap();

        repository.remove_worktree(&turn, &worktree, false).await.unwrap();
        assert!(!path.exists());
        assert_eq!(repository.worktrees().await.unwrap().len(), 1);
        assert!(repository.find_ref("refs/heads/task/one").await.unwrap().is_some());
        assert!(sandbox.life.close(Duration::from_secs(10)).await);
        assert_eq!(trash(&sandbox.path("pool")), 0);
        sandbox.run(&root, &["fsck", "--strict"]);
    }
}

#[tokio::test]
async fn stale_handles_cannot_switch_or_remove_a_replacement_repository() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    sandbox.run(&root, &["worktree", "add", "--quiet", "../task"]);
    let path = sandbox.path("task");
    let worktree = sandbox.worktree(&path).await;
    let repository = worktree.repository();
    let turn = turn(repository).await;
    std::fs::rename(&path, sandbox.path("away")).unwrap();
    sandbox.repo("task");
    write(&path, "important", "mine");
    let tip = sandbox.commit_all(&path, "private work");
    let switch = worktree.switch(&turn, Target::Commit(tip)).await;
    let remove = repository.remove_worktree(&turn, &worktree, false).await;
    assert!(remove.is_err(), "removed an unrelated repository");
    assert!(switch.is_err());
    assert_eq!(sandbox.run(&path, &["branch", "--show-current"]), "main");
    assert_eq!(read(&path, "important"), "mine");
}

#[tokio::test]
async fn cleanup_does_not_claim_a_sibling_by_its_name() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    sandbox.run(&root, &["worktree", "add", "--quiet", "../task"]);
    let worktree = sandbox.worktree(&sandbox.path("task")).await;
    let repository = worktree.repository();
    let sibling = sandbox.path("task.removed-1234abcd");
    write(&sibling, "notes", "mine");
    let turn = turn(repository).await;
    repository.remove_worktree(&turn, &worktree, false).await.unwrap();
    assert!(sandbox.life.close(Duration::from_secs(10)).await);
    assert_eq!(read(&sibling, "notes"), "mine");
}

#[cfg(windows)]
#[tokio::test]
async fn moving_head_does_not_prove_git_replaced_an_open_file() {
    use std::os::windows::fs::OpenOptionsExt;
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let first = sandbox.id(&root, "HEAD");
    write(&root, "a.txt", "second\n");
    sandbox.commit_all(&root, "second");
    let worktree = sandbox.worktree(&root).await;
    let turn = turn(worktree.repository()).await;
    let _held = std::fs::File::options().read(true).share_mode(1).open(root.join("a.txt")).unwrap();
    let error = worktree.switch(&turn, Target::Commit(first)).await.unwrap_err();
    assert!(error.has_code("checkout-incomplete"), "{error:?}");
    assert_eq!(read(&root, "a.txt"), "second\n");
}

#[tokio::test]
async fn follows_a_remote_branch() {
    let sandbox = Sandbox::new();
    let (_, root) = sandbox.cloned();
    sandbox.run(&root, &["update-ref", "refs/remotes/origin/feature/x", "HEAD"]);
    let repository = sandbox.git.open(&root).await.unwrap().repository;
    let turn = turn(&repository).await;
    let remote = "refs/remotes/origin/feature/x".to_owned();
    let target = Target::Tracking { name: "feature/x".into(), remote };
    let path = sandbox.path("tracking");
    let worktree = repository.add_worktree(&turn, &path, target).await.unwrap();
    let status = worktree.status().await.unwrap();
    assert_eq!(status.upstream.as_ref().unwrap().name, "origin/feature/x");
    let start = status.head.commit.unwrap();
    // A new branch does not follow its base, so that pushing cannot reach it.
    let target = Target::NewBranch { name: "mine".into(), start };
    worktree.switch(&turn, target).await.unwrap();
    assert!(worktree.status().await.unwrap().upstream.is_none());
    let gone = Target::Tracking { name: "y".into(), remote: "refs/remotes/origin/y".into() };
    assert!(worktree.switch(&turn, gone).await.unwrap_err().has_code("missing-ref"));
}

#[tokio::test]
async fn dirty_submodule_files_prevent_reuse_and_removal() {
    let sandbox = Sandbox::new();
    sandbox.repo("lib");
    let root = sandbox.repo("repo");
    sandbox.run(&root, &["submodule", "--quiet", "add", "../lib", "sub"]);
    let tip = sandbox.commit_all(&root, "with submodule");
    sandbox.run(&root, &["worktree", "add", "--quiet", "../task"]);
    let path = sandbox.path("task");
    sandbox.run(&path, &["submodule", "update", "--init", "--quiet"]);
    write(&path, "sub/a.txt", "valuable");
    let worktree = sandbox.worktree(&path).await;
    let repository = worktree.repository();
    let turn = turn(repository).await;
    let safety = worktree.safety().await.unwrap();
    let switched = worktree.switch(&turn, Target::Commit(tip)).await;
    let removed = repository.remove_worktree(&turn, &worktree, false).await;
    assert!(removed.unwrap_err().has_code("local-changes"));
    assert!(!safety.is_disposable());
    assert!(switched.unwrap_err().has_code("local-changes"));
    assert_eq!(read(&path, "sub/a.txt"), "valuable");
}

#[tokio::test]
async fn never_loses_uncommitted_work() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let first = sandbox.id(&root, "HEAD");
    let repository = sandbox.git.open(&root).await.unwrap().repository;
    let turn = turn(&repository).await;
    let path = sandbox.path("task");
    let target = Target::NewBranch { name: "task".into(), start: first };
    let worktree = repository.add_worktree(&turn, &path, target).await.unwrap();
    assert!(worktree.safety().await.unwrap().is_disposable());

    write(&path, "new.txt", "mine\n");
    for refused in [
        worktree.switch(&turn, Target::Commit(first)).await.map(drop),
        repository.remove_worktree(&turn, &worktree, false).await,
    ] {
        assert!(refused.unwrap_err().has_code("local-changes"));
    }
    assert_eq!(read(&path, "new.txt"), "mine\n");
    let commit = sandbox.commit_all(&path, "mine");
    let safety = worktree.safety().await.unwrap();
    assert_eq!((safety.uncommitted, safety.unpushed), (0, 2), "there is no remote at all");
    assert!(safety.is_disposable(), "the commits stay on their branch");
    sandbox.run(&path, &["checkout", "--quiet", "--detach"]);
    assert!(!worktree.safety().await.unwrap().is_disposable());

    // An ignored file that the other commit tracks.
    sandbox.run(&path, &["checkout", "--quiet", "--detach", &first.to_string()]);
    std::fs::write(root.join(".git/info/exclude"), "new.txt\n").unwrap();
    write(&path, "new.txt", "ignored but precious\n");
    let refused = worktree.switch(&turn, Target::Commit(commit)).await.unwrap_err();
    assert!(refused.has_code("local-changes"), "{refused:?}");
    assert_eq!(read(&path, "new.txt"), "ignored but precious\n");
    assert_eq!(worktree.head().await.unwrap().commit, Some(first));

    sandbox.run(&path, &["bisect", "start"]);
    let busy = worktree.switch(&turn, Target::Commit(first)).await.unwrap_err();
    assert!(busy.has_code("operation-in-progress"));
    assert_eq!(worktree.safety().await.unwrap().operation, Some(Operation::Bisect));
    sandbox.run(&path, &["bisect", "reset"]);

    sandbox.run(&root, &["worktree", "lock", "--reason", "on a stick", path.to_str().unwrap()]);
    let locked = repository.remove_worktree(&turn, &worktree, true).await.unwrap_err();
    assert!(locked.has_code("locked") && locked.message().contains("on a stick"));
    sandbox.run(&root, &["worktree", "unlock", path.to_str().unwrap()]);
    write(&path, "other.txt", "x");
    repository.remove_worktree(&turn, &worktree, true).await.unwrap();
    assert!(!path.exists());
    let main = sandbox.worktree(&root).await;
    let refused = repository.remove_worktree(&turn, &main, true).await.unwrap_err();
    assert!(refused.has_code("main-worktree"));
}

#[tokio::test]
async fn removal_stays_inside_the_worktree_and_is_all_or_nothing() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    write(&root, ".gitignore", "shared\nbuild\n");
    sandbox.commit_all(&root, "ignore");
    sandbox.run(&root, &["worktree", "add", "--quiet", "../task"]);
    let path = sandbox.path("task");
    let outside = sandbox.path("outside");
    write(&outside, "keep.txt", "keep\n");
    #[cfg(windows)]
    {
        let link = path.join("shared");
        let mut command = std::process::Command::new("cmd");
        command.args(["/c", "mklink", "/J"]).arg(&link).arg(&outside);
        assert!(command.output().unwrap().status.success());
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, path.join("shared")).unwrap();
    write(&path, "build/output", "x");
    let worktree = sandbox.worktree(&path).await;
    let repository = worktree.repository();
    let turn = turn(repository).await;
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let file = path.join("a.txt");
        let held = std::fs::File::options().read(true).share_mode(1).open(file).unwrap();
        let error = repository.remove_worktree(&turn, &worktree, false).await.unwrap_err();
        assert!(error.has_code("files-in-use"), "{error:?}");
        assert!(worktree.status().await.unwrap().is_clean(), "nothing was removed");
        assert_eq!(repository.worktrees().await.unwrap().len(), 2);
        drop(held);
    }
    repository.remove_worktree(&turn, &worktree, false).await.unwrap();
    assert!(sandbox.life.close(Duration::from_secs(10)).await);
    assert!(!path.exists());
    assert_eq!(trash(&sandbox.path("")), 0);
    assert_eq!(read(&outside, "keep.txt"), "keep\n");
}

/// An antivirus that looks at a file for a moment is enough for this.
#[cfg(windows)]
#[tokio::test]
async fn finishes_what_git_could_only_delete_in_part() {
    use std::os::windows::fs::OpenOptionsExt;
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let path = sandbox.path("one");
    sandbox.run(&root, &["worktree", "add", "-q", "-b", "one", path.to_str().unwrap()]);
    let worktree = sandbox.worktree(&path).await;
    let repository = worktree.repository();
    let turn = turn(repository).await;
    let registration = root.join(".git/worktrees/one");
    let held = registration.join("index");
    let held = std::fs::File::options().read(true).share_mode(1).open(held).unwrap();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(800));
        drop(held);
    });
    repository.remove_worktree(&turn, &worktree, false).await.unwrap();
    assert!(!path.exists() && !registration.exists());
    assert_eq!(repository.worktrees().await.unwrap().len(), 1);
    // Its branch is free again.
    sandbox.run(&root, &["branch", "-D", "one"]);
}

#[tokio::test]
async fn forgets_only_the_named_missing_worktree() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    for name in ["one", "two", "three"] {
        sandbox.run(&root, &["worktree", "add", "--quiet", &format!("../{name}")]);
    }
    for name in ["one", "two"] {
        std::fs::remove_dir_all(sandbox.path(name)).unwrap();
    }
    let repository = sandbox.git.open(&root).await.unwrap().repository;
    let turn = turn(&repository).await;
    let missing = async || {
        let listed = repository.worktrees().await.unwrap();
        let missing = listed.into_iter().filter(|entry| entry.missing);
        missing.map(|entry| entry.holds.unwrap()).collect::<Vec<_>>()
    };
    assert_eq!(missing().await, ["one", "two"]);
    let there = repository.forget_missing(&turn, &sandbox.path("three")).await.unwrap_err();
    assert!(there.has_code("worktree-exists"));
    repository.forget_missing(&turn, &sandbox.path("one")).await.unwrap();
    repository.forget_missing(&turn, &sandbox.path("one")).await.unwrap();
    assert_eq!(missing().await, ["two"]);
    // Its branch and folder are free again.
    let target = Target::Branch("one".into());
    repository.add_worktree(&turn, &sandbox.path("one"), target).await.unwrap();
}

fn checkout_hook(root: &Path, script: &str) {
    write(root, ".git/hooks/post-checkout", format!("#!/bin/sh\n{script}\n"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let hook = root.join(".git/hooks/post-checkout");
        std::fs::set_permissions(hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}

#[tokio::test]
async fn a_failed_checkout_hook_cannot_lose_new_commits_or_edits() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let first = sandbox.id(&root, "HEAD");
    let repository = sandbox.git.open(&root).await.unwrap().repository;
    let turn = turn(&repository).await;
    let task = sandbox.path("task");
    checkout_hook(
        &root,
        "echo mine > notes\ngit add notes && git commit -qm saved\necho later > edits\nexit 1",
    );
    let target = Target::NewBranch { name: "task".into(), start: first };
    assert!(repository.add_worktree(&turn, &task, target).await.is_err());
    let tip = repository.find_ref("refs/heads/task").await.unwrap().unwrap();
    assert_ne!(tip, first);
    assert_eq!(sandbox.run(&root, &["show", "task:notes"]), "mine");
    assert_eq!(read(&task, "edits"), "later\n");
}

#[tokio::test]
async fn a_cancelled_or_failed_creation_leaves_nothing() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let first = sandbox.id(&root, "HEAD");
    let repository = sandbox.git.open(&root).await.unwrap().repository;
    let path = sandbox.path("task");
    let target = Target::NewBranch { name: "task".into(), start: first };
    let unchanged = async || {
        assert!(!path.exists());
        assert_eq!(repository.worktrees().await.unwrap().len(), 1);
        assert_eq!(repository.find_ref("refs/heads/task").await.unwrap(), None);
    };

    checkout_hook(&root, "touch \"$GIT_DIR/started\"\nsleep 60");
    {
        let turn = turn(&repository).await;
        let adding = repository.add_worktree(&turn, &path, target.clone());
        assert!(tokio::time::timeout(Duration::from_millis(1500), adding).await.is_err());
    }
    // The turn is free again only when everything is cleaned up.
    let turn = turn(&repository).await;
    unchanged().await;
    std::fs::remove_file(root.join(".git/hooks/post-checkout")).unwrap();

    let bad = Target::NewBranch { name: "task".into(), start: "12".repeat(20).parse().unwrap() };
    assert!(repository.add_worktree(&turn, &path, bad).await.is_err());
    unchanged().await;

    write(&path, "mine.txt", "x");
    let error = repository.add_worktree(&turn, &path, target.clone()).await.unwrap_err();
    assert!(error.has_code("path-exists") && path.join("mine.txt").exists());
    std::fs::remove_file(path.join("mine.txt")).unwrap();
    repository.add_worktree(&turn, &path, target).await.unwrap();
}

#[tokio::test]
async fn keeps_commits_for_later() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let repository = sandbox.git.open(&root).await.unwrap().repository;
    sandbox.run(&root, &["checkout", "--quiet", "--detach"]);
    let loose = sandbox.commit_all(&root, "on no branch");
    repository.pin("tasks/7", loose).await.unwrap();
    sandbox.run(&root, &["checkout", "--quiet", "main"]);
    sandbox.run(&root, &["reflog", "expire", "--expire=now", "--all"]);
    sandbox.run(&root, &["gc", "--quiet", "--prune=now"]);
    assert!(repository.commit(loose).await.unwrap().is_some());
    repository.unpin("tasks/7").await.unwrap();
    assert_eq!(repository.find_ref("refs/elevenex/tasks/7").await.unwrap(), None);
}
