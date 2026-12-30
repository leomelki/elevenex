#![allow(clippy::unwrap_used, clippy::expect_used)]
mod support;

use git::{ChangeKind, Divergence, LineTotals};
use std::sync::Arc;
use support::{Sandbox, read, short, write};

#[tokio::test]
async fn lists_every_kind_of_change_without_touching_the_index() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    for name in ["gone.txt", "moved.txt", "staged and edited.txt", "ünï/cödé.txt"] {
        write(&root, name, format!("{name}\n").repeat(20));
    }
    write(&root, ".gitignore", "ignored/\n");
    sandbox.commit_all(&root, "more");
    std::fs::remove_file(root.join("gone.txt")).unwrap();
    sandbox.run(&root, &["mv", "moved.txt", "to there.txt"]);
    write(&root, "staged and edited.txt", "1\n");
    sandbox.run(&root, &["add", "staged and edited.txt"]);
    write(&root, "staged and edited.txt", "2\n");
    write(&root, "ünï/cödé.txt", "x\n");
    write(&root, "folder/new one.txt", "a\nb");
    write(&root, "ignored/secret", "x");
    let index = std::fs::read(root.join(".git/index")).unwrap();

    let worktree = sandbox.worktree(&root).await;
    let (status, lines) = worktree.summary().await.unwrap();
    let expected = [
        ".D gone.txt",
        "MM staged and edited.txt",
        "R. to there.txt",
        ".M ünï/cödé.txt",
        "?? folder/new one.txt",
    ];
    assert_eq!(short(&status), expected);
    assert_eq!(status.changes[2].from.as_ref().unwrap(), &"moved.txt");
    assert_eq!((status.total, status.conflicts), (5, 0));
    assert!(status.upstream.is_none());
    assert_eq!(lines, LineTotals { added: 1 + 1 + 2, removed: 20 * 3, uncounted: 0 });
    assert_eq!(std::fs::read(root.join(".git/index")).unwrap(), index);
    assert!(!root.join(".git/index.lock").exists());
}

#[cfg(unix)]
#[tokio::test]
async fn handles_names_no_other_system_allows() {
    use std::os::unix::ffi::OsStrExt;
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    write(&root, "line\nbreak \"quoted\"\\.txt", "x\n");
    std::fs::write(root.join(std::ffi::OsStr::from_bytes(b"latin-\xe9")), "y\n").unwrap();
    std::os::unix::fs::symlink("a.txt", root.join("link")).unwrap();
    let worktree = sandbox.worktree(&root).await;
    let (status, lines) = worktree.summary().await.unwrap();
    assert_eq!((status.total, lines.added), (3, 3));
    let snapshot = worktree.snapshot().await.unwrap();
    assert!(snapshot.skipped.is_empty());
    let names = sandbox.run_with_store(&root, &["ls-tree", "-r", &snapshot.tree.to_string()]);
    assert!(names.contains("120000 blob") && names.contains(r"latin-\351"), "{names}");
    assert!(names.contains(r#""line\nbreak \"quoted\"\\.txt""#), "{names}");
}

#[tokio::test]
async fn counts_the_same_lines_as_git_and_only_what_changed() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let worktree = sandbox.worktree(&root).await;
    let numbers = |skip: usize| -> String {
        (0..300).filter(|n| n % 17 != skip).map(|n| format!("{n}\n")).collect()
    };
    write(&root, "big.txt", numbers(3));
    sandbox.commit_all(&root, "big");
    for skip in [5, 6] {
        write(&root, "big.txt", numbers(skip));
        let numstat = sandbox.run(&root, &["diff", "--numstat", "HEAD"]);
        let (_, lines) = worktree.summary().await.unwrap();
        assert_eq!(numstat, format!("{}\t{}\tbig.txt", lines.added, lines.removed));
    }
    write(&root, "big.txt", b"\0binary");
    write(&root, "large.txt", "x\n".repeat(2 * 1024 * 1024));
    let (_, lines) = worktree.summary().await.unwrap();
    assert_eq!(lines, LineTotals { added: 0, removed: 0, uncounted: 2 });
}

#[tokio::test]
async fn converted_line_endings_are_not_changes() {
    let sandbox = Sandbox::with(&[], "[core]\n\tautocrlf = true\n");
    let root = sandbox.repo("repo");
    let text = read(&root, "a.txt").replace('\n', "\r\n").replace("two", "2");
    write(&root, "a.txt", text);
    let worktree = sandbox.worktree(&root).await;
    let (status, lines) = worktree.summary().await.unwrap();
    assert_eq!(short(&status), [".M a.txt"]);
    assert_eq!(lines, LineTotals { added: 1, removed: 1, uncounted: 0 });
    let comparison = worktree
        .repository()
        .compare(status.head.commit.unwrap(), worktree.snapshot().await.unwrap().tree)
        .await
        .unwrap();
    assert_eq!((comparison.lines.added, comparison.lines.removed), (1, 1));
}

#[tokio::test]
async fn reports_conflicts() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    sandbox.run(&root, &["checkout", "--quiet", "-b", "other"]);
    write(&root, "a.txt", "theirs\n");
    sandbox.commit_all(&root, "theirs");
    sandbox.run(&root, &["checkout", "--quiet", "main"]);
    write(&root, "a.txt", "ours\n");
    sandbox.commit_all(&root, "ours");
    sandbox.fails(&root, &["merge", "other"]);
    let worktree = sandbox.worktree(&root).await;
    let (status, lines) = worktree.summary().await.unwrap();
    assert_eq!((short(&status), status.conflicts), (vec!["UU a.txt".to_owned()], 1));
    // Our line stayed; the markers and their line are new.
    assert_eq!((lines.added, lines.removed), (4, 0));
    assert!(worktree.staged_tree().await.unwrap_err().has_code("conflicts"));
    // A snapshot has the file as it is, with its markers.
    let snapshot = worktree.snapshot().await.unwrap();
    let head = status.head.commit.unwrap();
    let comparison = worktree.repository().compare(head, snapshot.tree).await.unwrap();
    assert_eq!(comparison.lines.added, 4);
}

#[tokio::test]
async fn follows_the_upstream_without_counting_twice() {
    let sandbox = Sandbox::new();
    let (origin, root) = sandbox.cloned();
    let worktree = sandbox.worktree(&root).await;
    let upstream = async || worktree.status().await.unwrap().upstream.clone().unwrap();
    let found = upstream().await;
    assert_eq!(found.name, "origin/main");
    assert_eq!(found.full.as_deref(), Some("refs/remotes/origin/main"));
    assert_eq!(found.divergence, Some(Divergence::default()));
    sandbox.commit_all(&root, "ours 1");
    sandbox.commit_all(&root, "ours 2");
    let seed = sandbox.path("seed");
    write(&seed, "theirs.txt", "x");
    sandbox.commit_all(&seed, "theirs");
    sandbox.run(&seed, &["push", "--quiet", origin.to_str().unwrap(), "main"]);
    assert_eq!(upstream().await.divergence, Some(Divergence { ahead: 2, behind: 0 }));
    sandbox.run(&root, &["fetch", "--quiet"]);
    assert_eq!(upstream().await.divergence, Some(Divergence { ahead: 2, behind: 1 }));
    sandbox.run(&root, &["update-ref", "-d", "refs/remotes/origin/main"]);
    let gone = upstream().await;
    assert_eq!((gone.name.as_str(), gone.full, gone.divergence), ("origin/main", None, None));
}

#[tokio::test]
async fn deepening_a_clone_changes_counts_and_merge_bases_without_moving_tips() {
    let sandbox = Sandbox::new();
    let seed = sandbox.repo("seed");
    let base = sandbox.id(&seed, "HEAD");
    sandbox.run(&seed, &["branch", "older"]);
    sandbox.commit_all(&seed, "middle");
    let tip = sandbox.commit_all(&seed, "tip");
    let root = sandbox.path("shallow");
    sandbox.run(
        &sandbox.path(""),
        &["clone", "-q", "--no-local", "--depth=1", "--no-single-branch", "seed", "shallow"],
    );
    let worktree = sandbox.worktree(&root).await;
    let repository = worktree.repository();
    assert_eq!(repository.merge_base(base, tip).await.unwrap(), None);
    assert_eq!(repository.divergence(base, tip).await.unwrap(), Divergence { ahead: 1, behind: 1 });
    sandbox.run(&root, &["fetch", "--unshallow"]);
    assert_eq!(repository.merge_base(base, tip).await.unwrap(), Some(base));
    assert_eq!(repository.divergence(base, tip).await.unwrap(), Divergence { ahead: 0, behind: 2 });
}

#[tokio::test]
async fn counts_moving_upstreams_across_merges_and_rewrites() {
    let sandbox = Sandbox::new();
    let (_, root) = sandbox.cloned();
    let linked = sandbox.path("producer");
    sandbox.run(&root, &["worktree", "add", "-q", "-b", "stream", linked.to_str().unwrap()]);
    let worktree = sandbox.worktree(&root).await;
    let ours = sandbox.id(&root, "HEAD");
    let mut tracking = worktree.status().await.unwrap().upstream.clone().unwrap();
    let first = sandbox.commit_all(&linked, "first");
    sandbox.run(&linked, &["checkout", "-q", "-b", "side"]);
    let side = sandbox.commit_all(&linked, "on side");
    sandbox.run(&linked, &["checkout", "-q", "stream"]);
    let second = sandbox.commit_all(&linked, "second");
    sandbox.run(&linked, &["merge", "-q", "--no-edit", "side"]);
    let merged = sandbox.id(&linked, "HEAD");
    for (tip, behind) in [(first, 1), (second, 2), (merged, 4), (side, 2), (ours, 0)] {
        sandbox.run(&root, &["update-ref", "refs/remotes/origin/main", &tip.to_string()]);
        worktree.refresh_upstream(&mut tracking, Some(ours)).await.unwrap();
        assert_eq!(tracking.divergence, Some(Divergence { ahead: 0, behind }));
        let reversed = worktree.repository().divergence(tip, ours).await.unwrap();
        assert_eq!(reversed, Divergence { ahead: behind, behind: 0 });
    }
}

#[tokio::test]
async fn an_upstream_can_advance_and_then_merge_only_part_of_the_local_work() {
    let sandbox = Sandbox::new();
    let (_, root) = sandbox.cloned();
    let producer = sandbox.path("producer");
    sandbox.run(&root, &["worktree", "add", "-q", "-b", "stream", producer.to_str().unwrap()]);
    let partial = sandbox.commit_all(&root, "ours 1");
    let ours = sandbox.commit_all(&root, "ours 2");
    let worktree = sandbox.worktree(&root).await;
    let mut tracking = worktree.status().await.unwrap().upstream.clone().unwrap();
    let first = sandbox.commit_all(&producer, "incoming 1");
    sandbox.commit_all(&producer, "incoming 2");
    let third = sandbox.commit_all(&producer, "incoming 3");
    sandbox.run(&producer, &["merge", "-q", "--no-edit", &partial.to_string()]);
    let merge = sandbox.id(&producer, "HEAD");
    let after = sandbox.commit_all(&producer, "after merge");
    for (tip, ahead, behind) in [(first, 2, 1), (third, 2, 3), (merge, 1, 4), (after, 1, 5)] {
        sandbox.run(&root, &["update-ref", "refs/remotes/origin/main", &tip.to_string()]);
        worktree.refresh_upstream(&mut tracking, Some(ours)).await.unwrap();
        assert_eq!(tracking.divergence, Some(Divergence { ahead, behind }));
    }
}

#[tokio::test]
async fn sees_what_was_written_before_the_call_under_constant_change() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let worktree = sandbox.worktree(&root).await;
    let mut calls = tokio::task::JoinSet::new();
    for n in 0..60 {
        write(&root, &format!("new/{n}.txt"), "x");
        let worktree = worktree.clone();
        calls.spawn(async move {
            let status = worktree.status().await.unwrap();
            assert!(status.total > n, "{n} files were there, {} seen", status.total);
            Arc::as_ptr(&status) as usize
        });
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
    }
    let mut scans = calls.join_all().await;
    scans.sort_unstable();
    scans.dedup();
    assert!(scans.len() < 40, "{} scans for 60 callers", scans.len());
}

#[tokio::test]
async fn nested_repositories_and_submodules_count_as_one_thing() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    sandbox.repo("lib");
    sandbox.run(&root, &["submodule", "--quiet", "add", "../lib", "sub"]);
    sandbox.commit_all(&root, "with submodule");
    // An agent's own worktree inside the checkout.
    sandbox.run(&root, &["worktree", "add", "--quiet", ".agent/one"]);
    write(&root, "sub/a.txt", "edited inside\n");
    let worktree = sandbox.worktree(&root).await;
    let (status, lines) = worktree.summary().await.unwrap();
    assert_eq!(short(&status), ["?? .agent/one/"], "edits inside a submodule are its own");
    assert_eq!((lines.added, lines.uncounted), (0, 0));

    let moved = sandbox.commit_all(&root.join("sub"), "moved");
    let status = worktree.status().await.unwrap();
    assert_eq!(short(&status)[0], ".M sub");
    let snapshot = worktree.snapshot().await.unwrap();
    let comparison =
        worktree.repository().compare(status.head.commit.unwrap(), snapshot.tree).await.unwrap();
    assert_eq!(comparison.files.len(), 1, "the nested worktree is left out");
    let diff = worktree.repository().file_diff(&comparison.files[0], 1000).await.unwrap();
    assert!(matches!(diff, git::FileDiff::Submodule { new: Some(new), .. } if new == moved));
}

#[tokio::test]
async fn a_large_checkout_is_scanned_through_a_copy_of_the_index() {
    let sandbox = Sandbox::new();
    let root = sandbox.path("large");
    std::fs::create_dir(&root).unwrap();
    sandbox.run(&root, &["init", "--quiet"]);
    // Enough long names for a megabyte of index.
    for n in 0..6000 {
        write(
            &root,
            &format!("{}/{n}.txt", "folder-with-a-long-name-".repeat(5) + &(n / 100).to_string()),
            "x",
        );
    }
    sandbox.commit_all(&root, "large");
    let worktree = sandbox.worktree(&root).await;
    let index = std::fs::read(root.join(".git/index")).unwrap();
    assert!(index.len() > 1024 * 1024);
    // Simulate an unavailable cache without changing OS permissions or
    // relying on whether the test is running as an administrator.
    let occupied = root.join(".git/elevenex");
    std::fs::write(&occupied, "unrelated").unwrap();
    assert!(worktree.status().await.unwrap().is_clean());
    assert!(worktree.status().await.unwrap().is_clean());
    assert_eq!(std::fs::read_to_string(&occupied).unwrap(), "unrelated");
    std::fs::remove_file(occupied).unwrap();
    for round in 0..4 {
        write(&root, &format!("new-{round}.txt"), "x");
        write(&root, "deep/new.txt", format!("{round}"));
        let status = worktree.status().await.unwrap();
        assert_eq!(status.total, round + 2, "round {round}: {:?}", short(&status));
        assert!(status.changes.iter().all(|change| change.unstaged == Some(ChangeKind::Added)));
    }
    assert_eq!(std::fs::read(root.join(".git/index")).unwrap(), index);
    // The copy is not used for an index it was not made from.
    sandbox.run(&root, &["add", "new-0.txt"]);
    for _ in 0..3 {
        let status = worktree.status().await.unwrap();
        assert_eq!(short(&status)[0], "A. new-0.txt");
        assert_eq!(status.total, 5);
    }
}

#[tokio::test]
async fn names_files_and_tells_which_are_ignored() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    write(&root, ".gitignore", "*.log\n/build/\n");
    write(&root, "build/kept.txt", "x");
    write(&root, "build-x", "x");
    sandbox.run(&root, &["add", "--force", "build/kept.txt", ".gitignore"]);
    write(&root, "dir/new ü.txt", "x");
    write(&root, "dir/x.log", "x");
    write(&root, "[a].txt", "x");
    let worktree = sandbox.worktree(&root).await;
    let names = async |which| {
        let names = worktree.file_names(which).await.unwrap();
        let mut names: Vec<_> = String::from_utf8(names.to_vec())
            .unwrap()
            .split_terminator('\0')
            .map(str::to_owned)
            .collect();
        names.sort();
        names
    };
    assert_eq!(
        names(git::Which::Tracked).await,
        [".gitignore", "a.txt", "build/kept.txt", "dir/b.txt"]
    );
    assert_eq!(names(git::Which::New).await, ["[a].txt", "build-x", "dir/new ü.txt"]);
    let within = ["dir".to_owned()];
    assert_eq!(names(git::Which::Within(&within)).await, ["dir/b.txt", "dir/new ü.txt"]);
    let asked =
        ["a.txt", "x.log", "dir/not there.log", "build", "build/other", "build/kept.txt", ":x.log"];
    let ignored = worktree.ignored(&asked.map(str::to_owned)).await.unwrap();
    assert_eq!(ignored, ["x.log", "dir/not there.log", "build/other", ":x.log"]);
    assert!(worktree.ignored(&["a.txt".to_owned()]).await.unwrap().is_empty());
}
