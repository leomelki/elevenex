#![allow(clippy::unwrap_used, clippy::expect_used)]
mod support;

use git::{Committed, NewCommit, Oid, Pick, RepoPath, Worktree};
use std::path::Path;
use support::{Sandbox, read, short, turn, write};

fn new_commit(message: &str, files: Vec<Pick>) -> NewCommit {
    NewCommit { message: message.into(), files, on: None }
}
fn file(path: &str) -> Pick {
    Pick::file(RepoPath::parse(path).unwrap())
}

async fn commit(worktree: &Worktree, files: Vec<Pick>) -> base::Result<Committed> {
    let turn = turn(worktree.repository()).await;
    worktree.commit(&turn, new_commit("chosen", files)).await
}

/// `git show --name-status` of the last commit.
fn shown(sandbox: &Sandbox, root: &Path) -> Vec<String> {
    let args = ["show", "--format=", "--name-status", "--no-renames", "-z", "HEAD"];
    let text = sandbox.run(root, &args);
    let mut parts = text.split('\0').filter(|part| !part.is_empty());
    let mut lines = Vec::new();
    while let (Some(state), Some(path)) = (parts.next(), parts.next()) {
        lines.push(format!("{state} {path}"));
    }
    lines
}

fn hook(root: &Path, name: &str, script: &str) {
    let path = format!(".git/hooks/{name}");
    write(root, &path, format!("#!/bin/sh\n{script}\n"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(root.join(path), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}

#[tokio::test]
async fn commits_the_choice_and_keeps_everything_else_as_it_was() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    for name in ["gone.txt", "moves.txt", "staged gone.txt", "staged moves.txt"] {
        write(&root, name, format!("{name}\n").repeat(9));
    }
    sandbox.commit_all(&root, "more");
    // Chosen.
    write(&root, "a.txt", "edited\n");
    write(&root, "new ü.txt", "new\n");
    std::fs::remove_file(root.join("gone.txt")).unwrap();
    std::fs::rename(root.join("moves.txt"), root.join("moved.txt")).unwrap();
    // Not chosen: some staged, some not.
    sandbox.run(&root, &["rm", "--quiet", "staged gone.txt"]);
    sandbox.run(&root, &["mv", "staged moves.txt", "staged moved.txt"]);
    write(&root, "dir/b.txt", "staged\n");
    write(&root, "staged new.txt", "staged\n");
    sandbox.run(&root, &["add", "dir/b.txt", "staged new.txt"]);
    write(&root, "dir/b.txt", "staged and more\n");
    write(&root, "loose.txt", "x");

    let worktree = sandbox.worktree(&root).await;
    let before = worktree.status().await.unwrap();
    let picks = ["a.txt", "new ü.txt", "gone.txt", "moves.txt", "moved.txt"].map(file).to_vec();
    let done = commit(&worktree, picks).await.unwrap();
    assert!(done.index_updated);
    assert_eq!(done.id, sandbox.id(&root, "HEAD"));
    let expected = ["M a.txt", "D gone.txt", "A moved.txt", "D moves.txt", "A new ü.txt"];
    assert_eq!(shown(&sandbox, &root), expected);
    let after = worktree.status().await.unwrap();
    let rest: Vec<_> = short(&before)
        .into_iter()
        .filter(|line| line.contains("staged") || line.contains("dir") || line.contains("loose"))
        .collect();
    assert_eq!(short(&after), rest);
    assert_eq!(sandbox.run(&root, &["show", ":dir/b.txt"]), "staged");
    assert_eq!(read(&root, "dir/b.txt"), "staged and more\n");
    assert!(!root.join(".git/index.lock").exists());
    sandbox.run(&root, &["fsck", "--strict"]);
}

#[tokio::test]
async fn commits_the_staged_part_or_some_edits_of_a_file() {
    let sandbox = Sandbox::with(&[], "[core]\n\tautocrlf = true\n");
    let root = sandbox.repo("repo");
    let worktree = sandbox.worktree(&root).await;
    write(&root, "a.txt", "one\r\n2\r\nthree\r\nfour\r\n5\r\nfive\r\n");
    write(&root, "dir/b.txt", "staged\n");
    sandbox.run(&root, &["add", "dir/b.txt"]);
    write(&root, "dir/b.txt", "later\n");
    let snapshot = worktree.snapshot().await.unwrap();
    let head = snapshot.status.head.commit.unwrap();
    let comparison = worktree.repository().compare(head, snapshot.tree).await.unwrap();
    let change = comparison.file("a.txt").unwrap();
    let picks = vec![
        Pick::edits(change, vec![1]).unwrap(),
        Pick::staged(RepoPath::parse("dir/b.txt").unwrap()),
    ];
    commit(&worktree, picks).await.unwrap();
    assert_eq!(sandbox.run(&root, &["show", "HEAD:a.txt"]), "one\ntwo\nthree\nfour\n5\nfive");
    assert_eq!(sandbox.run(&root, &["show", "HEAD:dir/b.txt"]), "staged");
    assert_eq!(read(&root, "a.txt"), "one\r\n2\r\nthree\r\nfour\r\n5\r\nfive\r\n");
    assert_eq!(short(&worktree.status().await.unwrap()), [".M a.txt", ".M dir/b.txt"]);
    // The rest of the file is what remains to commit.
    let left = worktree.snapshot().await.unwrap();
    let head = left.status.head.commit.unwrap();
    let comparison = worktree.repository().compare(head, left.tree).await.unwrap();
    let change = comparison.file("a.txt").unwrap();
    assert_eq!((change.lines.unwrap().added, change.lines.unwrap().removed), (1, 1));
    commit(&worktree, vec![Pick::reviewed(change)]).await.unwrap();
    assert_eq!(short(&worktree.status().await.unwrap()), [".M dir/b.txt"]);
}

#[tokio::test]
async fn a_reviewed_rename_cannot_include_a_new_file_at_the_old_name() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let worktree = sandbox.worktree(&root).await;
    let head = sandbox.id(&root, "HEAD");
    sandbox.run(&root, &["mv", "a.txt", "moved.txt"]);
    let tree = worktree.snapshot().await.unwrap().tree;
    let changes = worktree.repository().compare(head, tree).await.unwrap();
    let pick = Pick::reviewed(changes.file("moved.txt").unwrap());
    write(&root, "a.txt", "private notes\n");
    let error = commit(&worktree, vec![pick]).await.unwrap_err();
    assert!(error.has_code("changes-moved"), "{error:?}");
    assert_eq!(sandbox.id(&root, "HEAD"), head);
    assert_eq!(read(&root, "a.txt"), "private notes\n");
}

#[tokio::test]
async fn a_partial_commit_cannot_overwrite_a_different_staged_version() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let worktree = sandbox.worktree(&root).await;
    let head = sandbox.id(&root, "HEAD");
    write(&root, "a.txt", "staged only\n");
    sandbox.run(&root, &["add", "a.txt"]);
    write(&root, "a.txt", "one\n2\nthree\nfour\n5\n");
    let tree = worktree.snapshot().await.unwrap().tree;
    let changes = worktree.repository().compare(head, tree).await.unwrap();
    let pick = Pick::edits(changes.file("a.txt").unwrap(), vec![0]).unwrap();
    let error = commit(&worktree, vec![pick]).await.unwrap_err();
    assert!(error.has_code("changes-moved"), "{error:?}");
    assert_eq!(sandbox.id(&root, "HEAD"), head);
    assert_eq!(sandbox.run(&root, &["show", ":a.txt"]), "staged only");
}

#[tokio::test]
async fn refuses_to_commit_what_nobody_saw() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let worktree = sandbox.worktree(&root).await;
    write(&root, "a.txt", "seen\n");
    write(&root, "other.txt", "x\n");
    let snapshot = worktree.snapshot().await.unwrap();
    let head = snapshot.status.head.commit.unwrap();
    let comparison = worktree.repository().compare(head, snapshot.tree).await.unwrap();
    let pick = Pick::reviewed(comparison.file("a.txt").unwrap());
    write(&root, "a.txt", "not seen\n");
    let index = std::fs::read(root.join(".git/index")).unwrap();
    let moved = async |files: Vec<Pick>, on: Option<Oid>| {
        let turn = turn(worktree.repository()).await;
        let commit = NewCommit { on, ..new_commit("x", files) };
        let error = worktree.commit(&turn, commit).await.unwrap_err();
        assert!(error.has_code("changes-moved"), "{error:?}");
    };
    moved(vec![pick], None).await;
    moved(vec![file("dir/b.txt")], None).await;
    moved(vec![Pick::staged("a.txt".into())], None).await;
    moved(vec![file("a.txt")], Some("12".repeat(20).parse().unwrap())).await;
    assert_eq!(sandbox.id(&root, "HEAD"), head);
    assert_eq!(std::fs::read(root.join(".git/index")).unwrap(), index);

    let turn = turn(worktree.repository()).await;
    let empty = worktree.commit(&turn, new_commit("  \n", vec![file("a.txt")])).await;
    assert!(empty.unwrap_err().has_code("empty-message"));
    let none = worktree.commit(&turn, new_commit("x", vec![])).await;
    assert!(none.unwrap_err().has_code("nothing-to-commit"));
}

#[tokio::test]
async fn a_ref_move_during_a_rejected_commit_is_not_proof_of_success() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let worktree = sandbox.worktree(&root).await;
    write(&root, "a.txt", "chosen\n");
    let index = std::fs::read(root.join(".git/index")).unwrap();
    // Another writer moves the branch without touching the locked index.
    hook(
        &root,
        "pre-commit",
        "other=$(git commit-tree HEAD^{tree} -p HEAD -m unrelated) && git update-ref HEAD \"$other\"\nexit 1",
    );
    let error = commit(&worktree, vec![file("a.txt")]).await.unwrap_err();
    assert!(error.has_code("commit-unconfirmed"), "{error:?}");
    assert_eq!(sandbox.run(&root, &["log", "-1", "--format=%s"]), "unrelated");
    assert_eq!(std::fs::read(root.join(".git/index")).unwrap(), index);
    assert_eq!(read(&root, "a.txt"), "chosen\n");
}

#[tokio::test]
async fn hooks_can_refuse_and_change_a_commit() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let worktree = sandbox.worktree(&root).await;
    let head = sandbox.id(&root, "HEAD");
    write(&root, "a.txt", "edited\n");
    write(&root, "dir/b.txt", "staged\n");
    sandbox.run(&root, &["add", "dir/b.txt"]);
    let index = std::fs::read(root.join(".git/index")).unwrap();
    hook(&root, "pre-commit", "echo 'lint: a.txt is bad' >&2; exit 1");
    let refused = commit(&worktree, vec![file("a.txt")]).await.unwrap_err();
    assert!(refused.has_code("hook-rejected"), "{refused:?}");
    assert!(refused.message().contains("lint: a.txt is bad"));
    assert_eq!(sandbox.id(&root, "HEAD"), head);
    assert_eq!(std::fs::read(root.join(".git/index")).unwrap(), index);
    assert!(!root.join(".git/index.lock").exists());

    // Formats the file and adds the result, as lint-staged does.
    hook(
        &root,
        "pre-commit",
        "echo formatted > a.txt; git add a.txt; echo x > made.txt; git add made.txt",
    );
    hook(&root, "commit-msg", "echo '#12 from hook' >> \"$1\"");
    commit(&worktree, vec![file("a.txt")]).await.unwrap();
    assert_eq!(shown(&sandbox, &root), ["M a.txt", "A made.txt"]);
    assert_eq!(
        sandbox.run(&root, &["log", "-1", "--format=%B"]).trim_end(),
        "chosen\n#12 from hook"
    );
    assert_eq!(short(&worktree.status().await.unwrap()), ["M. dir/b.txt"]);
}

#[tokio::test]
async fn keeps_other_git_commands_out_and_respects_theirs() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let worktree = sandbox.worktree(&root).await;
    write(&root, "a.txt", "edited\n");
    // Another command is running.
    std::fs::write(root.join(".git/index.lock"), "").unwrap();
    let busy = commit(&worktree, vec![file("a.txt")]).await.unwrap_err();
    assert!(busy.has_code("git-locked"), "{busy:?}");
    assert!(root.join(".git/index.lock").exists(), "not ours to remove");
    // One of our own, from an engine that crashed.
    std::fs::write(root.join(".git/index.lock"), "elevenex engine\n").unwrap();
    commit(&worktree, vec![file("a.txt")]).await.unwrap();

    // While a hook runs, an agent cannot stage or commit in between.
    write(&root, "a.txt", "again\n");
    hook(
        &root,
        "pre-commit",
        "touch started; while [ ! -f go ]; do sleep 0.1; done; rm go started",
    );
    let running = tokio::spawn({
        let worktree = worktree.clone();
        async move { commit(&worktree, vec![file("a.txt")]).await }
    });
    while !root.join("started").exists() {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    sandbox.fails(&root, &["add", "a.txt"]);
    assert!(worktree.status().await.is_ok(), "reads go on");
    // A caller who goes away does not stop it.
    running.abort();
    std::fs::write(root.join("go"), "").unwrap();
    let _done = turn(worktree.repository()).await;
    assert_eq!(sandbox.run(&root, &["show", "HEAD:a.txt"]), "again");
    assert!(worktree.status().await.unwrap().is_clean());
}

#[tokio::test]
async fn explains_what_the_person_has_to_set_up() {
    let sandbox = Sandbox::with(&[], "[user]\n\tuseConfigOnly = true\n");
    let root = sandbox.repo("repo");
    let worktree = sandbox.worktree(&root).await;
    write(&root, "a.txt", "edited\n");
    let settings = std::fs::read_to_string(sandbox.path("gitconfig")).unwrap();
    let nameless = settings.replace("email = test@example.com", "");
    std::fs::write(sandbox.path("gitconfig"), nameless).unwrap();
    let error = commit(&worktree, vec![file("a.txt")]).await.unwrap_err();
    assert!(error.has_code("identity-missing"), "{error:?}");
    let signing =
        settings.replace("gpgsign = false", "gpgsign = true") + "[gpg]\n\tprogram = no-such-gpg\n";
    std::fs::write(sandbox.path("gitconfig"), signing).unwrap();
    let error = commit(&worktree, vec![file("a.txt")]).await.unwrap_err();
    assert!(error.has_code("signing-failed"), "{error:?}");
    assert_eq!(short(&worktree.status().await.unwrap()), [".M a.txt"]);
}

#[tokio::test]
async fn finishes_a_merge_only_as_a_whole() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    sandbox.run(&root, &["checkout", "--quiet", "-b", "other"]);
    write(&root, "a.txt", "theirs\n");
    write(&root, "theirs.txt", "x\n");
    sandbox.commit_all(&root, "theirs");
    sandbox.run(&root, &["checkout", "--quiet", "main"]);
    write(&root, "a.txt", "ours\n");
    sandbox.commit_all(&root, "ours");
    sandbox.fails(&root, &["merge", "other"]);
    let worktree = sandbox.worktree(&root).await;
    let unresolved = commit(&worktree, vec![file("a.txt")]).await.unwrap_err();
    assert!(unresolved.has_code("conflicts"));
    write(&root, "a.txt", "both\n");
    sandbox.run(&root, &["add", "a.txt"]);
    let partial = commit(&worktree, vec![file("a.txt")]).await.unwrap_err();
    assert!(partial.has_code("merge-in-progress"), "{partial:?}");
    commit(&worktree, vec![file("a.txt"), file("theirs.txt")]).await.unwrap();
    assert_eq!(sandbox.run(&root, &["rev-list", "--parents", "-1", "HEAD"]).split(' ').count(), 3);
    assert_eq!(worktree.operation().await.unwrap(), None);
}

#[tokio::test]
async fn makes_the_first_commit_of_a_repository() {
    let sandbox = Sandbox::new();
    let opened = sandbox.git.init(&sandbox.path("fresh")).await.unwrap();
    let worktree = opened.worktree.unwrap();
    write(worktree.root(), "a.txt", "a\n");
    write(worktree.root(), "b.txt", "b\n");
    commit(&worktree, vec![file("a.txt")]).await.unwrap();
    assert_eq!(short(&worktree.status().await.unwrap()), ["?? b.txt"]);
}
