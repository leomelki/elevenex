#![allow(clippy::unwrap_used, clippy::expect_used)]
mod support;

use git::{ChangeKind, Comparison, FileDiff, Lines, Oid, Worktree};
use std::{path::Path, sync::Arc};
use support::{Sandbox, turn, write};

/// The tree a commit of everything would have, made by Git on its own.
fn expected(sandbox: &Sandbox, root: &Path) -> String {
    let index = sandbox.path("expected-index");
    let _ = std::fs::remove_file(&index);
    let git = |args: &[&str]| {
        let mut command = std::process::Command::new("git");
        command.args(args).current_dir(root).env("GIT_INDEX_FILE", &index);
        command.env("GIT_CONFIG_GLOBAL", sandbox.path("gitconfig")).env("GIT_CONFIG_NOSYSTEM", "1");
        let output = command.output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    };
    git(&["read-tree", "HEAD"]);
    git(&["add", "--all"]);
    git(&["write-tree"])
}

async fn compare(worktree: &Worktree, old: Oid, new: Oid) -> Arc<Comparison> {
    worktree.repository().compare(old, new).await.unwrap()
}

#[tokio::test]
async fn object_batches_keep_order_and_leave_no_replies_for_the_next_read() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("objects");
    write(&root, "big", vec![b'x'; 96 * 1024]);
    sandbox.commit_all(&root, "large object");
    let tree = sandbox.worktree(&root).await;
    let repository = tree.repository();
    let small = sandbox.id(&root, "HEAD:dir/b.txt");
    let big = sandbox.id(&root, "HEAD:big");
    let missing: Oid = "f".repeat(small.to_string().len()).parse().unwrap();
    // Both the questions and the answers exceed a small OS pipe.
    let ids = [big, missing, small, small].repeat(137);
    let read = repository.objects(&ids, 16);
    let results = tokio::time::timeout(support::SOON, read).await.unwrap().unwrap();
    assert_eq!(results.len(), ids.len());
    for batch in results.as_chunks::<4>().0 {
        assert_eq!(batch[0].as_ref().unwrap().size, 96 * 1024);
        assert!(batch[0].as_ref().unwrap().bytes.is_none() && batch[1].is_none());
        for item in &batch[2..] {
            assert_eq!(item.as_ref().unwrap().bytes.as_deref(), Some(&b"b\n"[..]));
        }
    }
    let empty = repository.objects(&[big, missing], 0).await.unwrap();
    assert!(empty[0].as_ref().unwrap().bytes.is_none() && empty[1].is_none());
    let again = repository.objects(&[big], 128 * 1024).await.unwrap();
    assert_eq!(again[0].as_ref().unwrap().bytes.as_ref().unwrap().len(), 96 * 1024);
}

#[tokio::test]
async fn review_uses_one_local_scan_and_rechecks_a_moving_head() {
    let sandbox = Sandbox::new();
    let (_, root) = sandbox.cloned();
    let worktree = sandbox.worktree(&root).await;
    write(&root, "note", "first\n");
    let scan = worktree.prepare_snapshot().await.unwrap();
    let status = scan.status().clone();
    let snapshot = scan.finish().await.unwrap();
    assert!(Arc::ptr_eq(&status, &snapshot.status));
    assert_eq!(snapshot.tree.to_string(), expected(&sandbox, &root));
    assert!(status.upstream.as_ref().unwrap().divergence.is_none());

    let scan = worktree.prepare_snapshot().await.unwrap();
    let new = sandbox.commit_all(&root, "committed during review");
    write(&root, "note", "second\n");
    let changed = scan.finish().await.unwrap();
    assert_eq!(changed.status.head.commit, Some(new));
    assert_eq!(changed.tree.to_string(), expected(&sandbox, &root));
    let full = worktree.snapshot().await.unwrap();
    assert_eq!(full.status.upstream.as_ref().unwrap().divergence.unwrap().ahead, 1);
}

#[tokio::test]
async fn sweeping_old_objects_does_not_follow_links_or_remove_unrelated_files() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let store = root.join(".git/elevenex/objects");
    let outside = sandbox.path("outside");
    let other = store.join("misc");
    let object = "a".repeat(38);
    for (folder, name) in [(&outside, object.as_str()), (&other, "notes")] {
        write(folder, name, "mine");
        std::fs::File::options()
            .write(true)
            .open(folder.join(name))
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH)
            .unwrap();
    }
    let link = store.join("ab");
    #[cfg(windows)]
    assert!(
        std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(&link)
            .arg(&outside)
            .output()
            .unwrap()
            .status
            .success()
    );
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &link).unwrap();
    let worktree = sandbox.worktree(&root).await;
    worktree.snapshot().await.unwrap();
    assert!(sandbox.life.close(support::SOON).await);
    assert!(outside.join(object).exists());
    assert!(other.join("notes").exists());
}

#[tokio::test]
async fn a_previously_read_file_that_grows_too_large_reverts_to_the_index() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let worktree = sandbox.worktree(&root).await;
    let staged = worktree.staged_tree().await.unwrap();
    write(&root, "a.txt", "small");
    assert_ne!(worktree.snapshot().await.unwrap().tree, staged);
    std::fs::File::create(root.join("a.txt"))
        .unwrap()
        .set_len(git::Snapshot::LARGEST_FILE + 1)
        .unwrap();
    let next = worktree.snapshot().await.unwrap();
    assert_eq!(next.skipped, ["a.txt"]);
    assert_eq!(next.tree, staged);
}

#[tokio::test]
async fn is_what_a_commit_of_everything_would_be() {
    let sandbox = Sandbox::with(&[], "[core]\n\tautocrlf = true\n");
    let root = sandbox.repo("repo");
    write(&root, ".gitignore", "*.log\n");
    write(&root, ".gitattributes", "*.crlf -text\n");
    write(&root, "folder/x", "x\n");
    write(&root, "was-file", "x\n");
    sandbox.commit_all(&root, "more");
    let worktree = sandbox.worktree(&root).await;
    let before = |what: &str| std::fs::read(root.join(".git").join(what)).unwrap_or_default();
    let objects = sandbox.run(&root, &["count-objects", "-v"]);
    let refs = sandbox.run(&root, &["for-each-ref"]);
    let index = before("index");

    let same = async |step: &str| {
        // Git's own answer writes objects, so it comes second and is cleaned up
        // before anything is compared with it again.
        let ours = worktree.snapshot().await.unwrap();
        assert!(ours.skipped.is_empty());
        ours.tree.to_string() + step
    };
    let mut trees = Vec::new();
    trees.push(same("").await);
    write(&root, "a.txt", "one\r\ntwo\r\n");
    write(&root, "raw.crlf", "one\r\n");
    write(&root, "new/ünï.txt", "new\n");
    write(&root, "skip.log", "ignored");
    trees.push(same("").await);
    // A folder becomes a file, and the reverse.
    std::fs::remove_dir_all(root.join("folder")).unwrap();
    write(&root, "folder", "now a file\n");
    std::fs::remove_file(root.join("was-file")).unwrap();
    write(&root, "was-file/inside", "x\n");
    trees.push(same("").await);
    // Back to how it was, with one file left.
    std::fs::remove_file(root.join("folder")).unwrap();
    std::fs::remove_dir_all(root.join("was-file")).unwrap();
    write(&root, "folder/x", "x\n");
    write(&root, "was-file", "x\n");
    std::fs::remove_dir_all(root.join("new")).unwrap();
    std::fs::remove_file(root.join("raw.crlf")).unwrap();
    trees.push(same("").await);
    assert_eq!(before("index"), index, "the index was written");
    assert_eq!(sandbox.run(&root, &["count-objects", "-v"]), objects, "objects were written");
    assert_eq!(sandbox.run(&root, &["for-each-ref"]), refs);
    assert_eq!(trees[3], expected(&sandbox, &root));

    // The same steps again, now against Git.
    write(&root, "raw.crlf", "one\r\n");
    write(&root, "new/ünï.txt", "new\n");
    assert_eq!(trees[1], expected(&sandbox, &root));
    std::fs::remove_dir_all(root.join("folder")).unwrap();
    write(&root, "folder", "now a file\n");
    std::fs::remove_file(root.join("was-file")).unwrap();
    write(&root, "was-file/inside", "x\n");
    assert_eq!(trees[2], expected(&sandbox, &root));
    assert_eq!(worktree.snapshot().await.unwrap().tree.to_string(), trees[2]);
}

#[tokio::test]
async fn follows_the_index_and_head_as_they_move() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let worktree = sandbox.worktree(&root).await;
    let check = async |step: &str| {
        let tree = worktree.snapshot().await.unwrap().tree.to_string();
        assert_eq!(tree, expected(&sandbox, &root), "{step}");
    };
    write(&root, "a.txt", "edited\n");
    write(&root, "new.txt", "new\n");
    check("edited").await;
    // Same size and, on many disks, the same time.
    write(&root, "a.txt", "EDITED\n");
    check("edited again").await;
    sandbox.run(&root, &["add", "a.txt"]);
    check("staged").await;
    write(&root, "a.txt", "one\ntwo\nthree\nfour\nfive\n");
    check("staged and put back").await;
    sandbox.run(&root, &["add", "--intent-to-add", "new.txt"]);
    check("intent to add").await;
    sandbox.commit_all(&root, "all");
    check("committed").await;
    sandbox.run(&root, &["checkout", "--quiet", "-b", "old", "HEAD~1"]);
    check("switched").await;
    sandbox.run(&root, &["rm", "--quiet", "--cached", "dir/b.txt"]);
    check("untracked but present").await;
    std::fs::remove_file(root.join("dir/b.txt")).unwrap();
    check("gone").await;
}

#[tokio::test]
async fn works_before_the_first_commit() {
    let sandbox = Sandbox::new();
    let opened = sandbox.git.init(&sandbox.path("fresh")).await.unwrap();
    let worktree = opened.worktree.unwrap();
    let empty = worktree.snapshot().await.unwrap();
    assert_eq!(empty.tree, worktree.repository().empty_tree());
    assert_eq!(worktree.staged_tree().await.unwrap(), empty.tree);
    write(worktree.root(), "a.txt", "a\n");
    let snapshot = worktree.snapshot().await.unwrap();
    let comparison = compare(&worktree, empty.tree, snapshot.tree).await;
    assert_eq!(comparison.files[0].kind, ChangeKind::Added);
    assert_eq!(comparison.lines, Lines { added: 1, removed: 0 });
    let turn = turn(worktree.repository()).await;
    let first = worktree.first_commit(&turn).await.unwrap();
    assert_eq!(worktree.first_commit(&turn).await.unwrap(), first);
    assert_eq!(worktree.status().await.unwrap().total, 1, "the file stays uncommitted");
    // Its tree is a real object, so that history can be copied elsewhere.
    sandbox.run(worktree.root(), &["fsck", "--strict"]);
}

#[tokio::test]
async fn compares_with_renames_modes_and_binaries() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let long: String = (0..50).map(|n| format!("line {n}\n")).collect();
    write(&root, "old name.txt", &long);
    write(&root, "image", b"\0\x01");
    write(&root, "big.txt", "x\n".repeat(1000));
    write(&root, "pointer", "version https://git-lfs.github.com/spec/v1\noid sha256:ab\nsize 10\n");
    let head = sandbox.commit_all(&root, "more");
    sandbox.run(&root, &["update-index", "--chmod=+x", "dir/b.txt"]);
    std::fs::rename(root.join("old name.txt"), root.join("new name.txt")).unwrap();
    write(&root, "new name.txt", long.replace("line 7\n", "line seven\n"));
    write(&root, "image", b"\0\x02\x03");
    write(&root, "big.txt", "y\n".repeat(1000));
    write(&root, "pointer", "version https://git-lfs.github.com/spec/v1\noid sha256:cd\nsize 99\n");
    let worktree = sandbox.worktree(&root).await;
    let snapshot = worktree.snapshot().await.unwrap();
    let comparison = compare(&worktree, head, snapshot.tree).await;
    let names: Vec<_> = comparison.files.iter().map(|file| file.path.to_string()).collect();
    let mut expected = vec!["big.txt", "image", "new name.txt", "pointer"];
    if cfg!(unix) {
        // The file on disk is not executable, which only Windows cannot tell.
        assert!(!names.contains(&"dir/b.txt".to_owned()));
    } else {
        expected.insert(1, "dir/b.txt");
    }
    assert_eq!(names, expected);
    let repository = worktree.repository();
    let diff = async |path: &str, limit: u64| {
        repository.file_diff(comparison.file(path).unwrap(), limit).await.unwrap()
    };
    let renamed = comparison.file("new name.txt").unwrap();
    assert_eq!(renamed.kind, ChangeKind::Renamed);
    assert_eq!(renamed.from.as_ref().unwrap(), &"old name.txt");
    assert_eq!(renamed.lines, Some(Lines { added: 1, removed: 1 }));
    let FileDiff::Text(text) = diff("new name.txt", 10_000).await else { panic!() };
    assert_eq!(text.lines(), renamed.lines.unwrap());
    let hunk = &text.hunks(2)[0];
    assert_eq!((hunk.old.clone(), text.new.line(7).as_ref()), (5..10, "line seven"));
    assert!(matches!(diff("image", 100).await, FileDiff::Binary { old: Some(2), new: Some(3) }));
    assert!(matches!(diff("big.txt", 100).await, FileDiff::TooLarge(2000)));
    assert!(matches!(diff("pointer", 1000).await, FileDiff::Lfs { old: Some(10), new: Some(99) }));
    assert_eq!(comparison.lines, Lines { added: 1001, removed: 1001 });
    if let Some(mode) = comparison.file("dir/b.txt") {
        assert_eq!((mode.new.unwrap().mode, mode.lines), (0o100_755, Some(Lines::default())));
        let FileDiff::Text(text) = diff("dir/b.txt", 100).await else { panic!() };
        assert!(text.edits.is_empty());
    }
}

#[tokio::test]
async fn compares_commits_and_what_is_staged() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let first = sandbox.id(&root, "HEAD");
    sandbox.run(&root, &["checkout", "--quiet", "-b", "feature"]);
    write(&root, "a.txt", "1\ntwo\nthree\nfour\nfive\n");
    let second = sandbox.commit_all(&root, "second: a subject\n\nbody");
    sandbox.run(&root, &["checkout", "--quiet", "main"]);
    let other = sandbox.commit_all(&root, "elsewhere");
    let worktree = sandbox.worktree(&root).await;
    let repository = worktree.repository();
    assert_eq!(repository.merge_base(second, other).await.unwrap(), Some(first));
    assert_eq!(repository.merge_base(first, second).await.unwrap(), Some(first));
    let divergence = repository.divergence(second, other).await.unwrap();
    assert_eq!((divergence.ahead, divergence.behind), (1, 1));
    let commit = repository.commit(second).await.unwrap().unwrap();
    assert_eq!((commit.parents, commit.subject.as_str()), (vec![first], "second: a subject"));
    assert_eq!(commit.author, "Test Person");
    let log = repository.log(second, 10).await.unwrap();
    assert_eq!(log.iter().map(|c| c.id).collect::<Vec<_>>(), [second, first]);
    assert_eq!(log[0], repository.commit(second).await.unwrap().unwrap());
    let comparison = repository.compare(first, second).await.unwrap();
    assert_eq!(comparison.lines, Lines { added: 1, removed: 1 });
    // The first commit has no parent to compare with.
    let from_nothing = repository.compare(repository.empty_tree(), first).await.unwrap();
    assert_eq!(from_nothing.total, 2);

    write(&root, "a.txt", "staged\n");
    sandbox.run(&root, &["add", "a.txt"]);
    write(&root, "a.txt", "staged\nand more\n");
    let staged = worktree.staged_tree().await.unwrap();
    let snapshot = worktree.snapshot().await.unwrap();
    let unstaged = repository.compare(staged, snapshot.tree).await.unwrap();
    assert_eq!(unstaged.lines, Lines { added: 1, removed: 0 });
    // Unrelated histories.
    sandbox.run(&root, &["checkout", "--quiet", "--orphan", "island"]);
    let island = sandbox.commit_all(&root, "island");
    assert_eq!(repository.merge_base(island, first).await.unwrap(), None);
    assert_eq!(repository.commit("12".repeat(20).parse().unwrap()).await.unwrap(), None);
}

#[tokio::test]
async fn a_file_another_program_holds_is_reported_not_guessed() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let head = sandbox.id(&root, "HEAD");
    write(&root, "a.txt", "edited\n");
    write(&root, "locked.txt", "locked\n");
    let path = root.join("locked.txt");
    #[cfg(windows)]
    let _held = {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::File::options().read(true).write(true).share_mode(0).open(&path).unwrap()
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0)).unwrap();
        if std::fs::File::open(&path).is_ok() {
            return; // Running as root.
        }
    }
    let worktree = sandbox.worktree(&root).await;
    let snapshot = worktree.snapshot().await.unwrap();
    assert_eq!(snapshot.skipped, ["locked.txt"]);
    let comparison = compare(&worktree, head, snapshot.tree).await;
    assert_eq!((comparison.total, &comparison.files[0].path), (1, &"a.txt".into()));
}

#[tokio::test]
async fn an_interrupted_snapshot_does_not_spoil_the_next() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let worktree = sandbox.worktree(&root).await;
    for n in 0..40 {
        write(&root, "a.txt", format!("version {n}\n"));
        write(&root, &format!("new/{n}.txt"), format!("{n}\n"));
        let wait = std::time::Duration::from_millis(n * 5);
        let _ = tokio::time::timeout(wait, worktree.snapshot()).await;
    }
    let tree = worktree.snapshot().await.unwrap().tree;
    assert_eq!(tree.to_string(), expected(&sandbox, &root));
}

#[tokio::test]
async fn snapshots_of_linked_worktrees_do_not_mix() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    sandbox.run(&root, &["worktree", "add", "--quiet", "../one"]);
    sandbox.run(&root, &["worktree", "add", "--quiet", "../two"]);
    let (one, two) = (sandbox.path("one"), sandbox.path("two"));
    let (first, second) = (sandbox.worktree(&one).await, sandbox.worktree(&two).await);
    write(&one, "a.txt", "one\n");
    write(&two, "a.txt", "two\n");
    let (a, b) = tokio::join!(first.snapshot(), second.snapshot());
    assert_eq!(a.unwrap().tree.to_string(), expected(&sandbox, &one));
    assert_eq!(b.unwrap().tree.to_string(), expected(&sandbox, &two));
}

#[tokio::test]
async fn many_edits_are_kept_as_one_pack_until_nobody_needs_them() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    for n in 0..260 {
        write(&root, &format!("file-{n}.txt"), format!("before {n}\n"));
    }
    // One that Git has to convert, which it cannot stream into a pack.
    write(&root, ".gitattributes", "crlf.txt text eol=crlf\n");
    write(&root, "crlf.txt", "a\r\nb\r\n");
    sandbox.commit_all(&root, "files");
    for n in 0..260 {
        write(&root, &format!("file-{n}.txt"), format!("after {n}\n"));
    }
    write(&root, "crlf.txt", "a\r\nc\r\n");
    write(&root, "empty.txt", "");
    write(&root, "binary.bin", [0u8, 1, 2, 255]);
    // What an earlier engine left and nobody has used since.
    let folder = root.join(".git/elevenex/objects/pack");
    std::fs::create_dir_all(&folder).unwrap();
    let old = folder.join(format!("pack-{}.pack", "a".repeat(40)));
    let past = std::time::SystemTime::now() - git::Snapshot::KEPT * 2;
    for end in ["pack", "idx", "rev"] {
        let file = std::fs::File::create(old.with_extension(end)).unwrap();
        file.set_modified(past).unwrap();
    }

    let first = sandbox.worktree(&root).await;
    let snapshot = first.snapshot().await.unwrap();
    assert_eq!(snapshot.tree.to_string(), expected(&sandbox, &root));
    let packs = || {
        let all = std::fs::read_dir(&folder).unwrap().map(|entry| entry.unwrap().path());
        all.filter(|path| path.extension().is_some_and(|end| end == "pack")).collect::<Vec<_>>()
    };
    let head = first.head().await.unwrap().commit.unwrap();
    assert_eq!(compare(&first, head, snapshot.tree).await.files.len(), 263);

    for _ in 0..100 {
        if !old.exists() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(!old.exists() && !old.with_extension("idx").exists());
    assert_eq!(packs().len(), 1, "the one in use stays");
}

#[tokio::test]
#[ignore = "a measurement"]
async fn timings_of_many_edits() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    for n in 0..5000 {
        write(&root, &format!("src/{}/file-{n}.txt", n % 50), format!("line {n}\n").repeat(60));
    }
    sandbox.commit_all(&root, "files");
    let worktree = sandbox.worktree(&root).await;
    for round in 1..=2 {
        for n in 0..5000 {
            let text = format!("line {n}\n").repeat(60) + &format!("round {round}\n");
            write(&root, &format!("src/{}/file-{n}.txt", n % 50), text);
        }
        let started = std::time::Instant::now();
        let snapshot = worktree.snapshot().await.unwrap();
        let taken = started.elapsed();
        let head = worktree.head().await.unwrap().commit.unwrap();
        let changes = compare(&worktree, head, snapshot.tree).await;
        println!("5000 edits: snapshot {taken:?}, with the comparison {:?}", started.elapsed());
        assert_eq!(changes.files.len(), 5000);
    }
}
