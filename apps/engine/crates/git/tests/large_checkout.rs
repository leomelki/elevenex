#![allow(clippy::unwrap_used, clippy::expect_used)]
//! Scans of a large checkout do not use `git status` to find new files, and have to say the same.
mod support;

use git::{Which, Worktree};
use std::{io::Write, path::PathBuf, process::Stdio, time::Duration};
use support::{Sandbox, write};

/// A repository whose index is large enough, because of long names.
fn large(sandbox: &Sandbox) -> PathBuf {
    let root = sandbox.path("large");
    std::fs::create_dir(&root).unwrap();
    sandbox.run(&root, &["init", "--quiet"]);
    let long = "folder-with-a-long-name-".repeat(5);
    for n in 0..6000 {
        write(&root, &format!("{long}{}/{n}.txt", n / 100), "x");
    }
    write(&root, ".gitignore", "*.log\n/build/\n");
    for name in ["a.txt", "b.txt", "lib/one.txt", "lib/deep/two.txt"] {
        write(&root, name, format!("{name}\n").repeat(9));
    }
    sandbox.commit_all(&root, "first");
    sandbox.run(&root, &["branch", "before"]);
    root
}

fn executable(path: &std::path::Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    #[cfg(not(unix))]
    let _ = path;
}

/// What Git itself says.
fn listed(sandbox: &Sandbox, root: &std::path::Path) -> Vec<String> {
    let status = ["status", "--porcelain", "-z", "--untracked-files=all"];
    let text = sandbox.run(root, &[&["-c", "core.untrackedCache=false"], &status[..]].concat());
    text.split_terminator('\0').map(str::to_owned).collect()
}

/// The tree of a copy of the index, with these files added as they are on disk.
fn tree_with(sandbox: &Sandbox, root: &std::path::Path, files: &[&git::RepoPath]) -> String {
    let index = root.join(".git/reference-index");
    std::fs::copy(root.join(".git/index"), &index).unwrap();
    let git = |args: &[&str], input: &[u8]| {
        let mut command = sandbox.command(root, args);
        // Keep the reference write-tree out of the engine's performance trace.
        command.env("GIT_INDEX_FILE", &index).env("GIT_TRACE2", "0");
        command.stdin(Stdio::piped()).stdout(Stdio::piped());
        let mut child = command.spawn().unwrap();
        child.stdin.take().unwrap().write_all(input).unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success(), "git {args:?}");
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    };
    let names: Vec<u8> =
        files.iter().flat_map(|path| [path.bytes(), b"\0"]).flatten().copied().collect();
    let add = ["update-index", "-z", "--add", "--remove", "--replace", "--stdin"];
    git(&add, &names);
    git(&["write-tree"], b"")
}

fn found(status: &git::Status) -> Vec<String> {
    let letter = |kind: Option<git::ChangeKind>| match kind {
        None => ' ',
        Some(git::ChangeKind::Added) => 'A',
        Some(git::ChangeKind::Modified) => 'M',
        Some(git::ChangeKind::Deleted) => 'D',
        Some(git::ChangeKind::Renamed) => 'R',
        Some(git::ChangeKind::Copied) => 'C',
        Some(git::ChangeKind::TypeChanged) => 'T',
    };
    let mut lines = Vec::new();
    for change in &status.changes {
        let states = if change.is_new() {
            "??".to_owned()
        } else {
            [letter(change.staged), letter(change.unstaged)].iter().collect()
        };
        lines.push(format!("{states} {}", change.path));
        lines.extend(change.from.as_ref().map(ToString::to_string));
    }
    lines
}

#[tokio::test]
async fn finds_what_git_finds_after_every_kind_of_change() {
    let outside = testkit::folder().unwrap();
    let log = outside.path().join("trace");
    let target = log.to_str().unwrap().replace('\\', "/");
    let sandbox = Sandbox::with(&[], &format!("[trace2]\n\tnormalTarget = {target}\n"));
    let root = large(&sandbox);
    let worktree = sandbox.worktree(&root).await;
    let check = async |after: &str| {
        let expected = listed(&sandbox, &root);
        for round in ["", " again"] {
            let status = worktree.status().await.unwrap();
            assert_eq!(found(&status), expected, "after {after}{round}");
            assert_eq!(status.total, status.changes.len());
            let new = worktree.file_names(Which::New).await.unwrap();
            let mut new: Vec<_> = new.split_inclusive(|byte| *byte == 0).collect();
            new.sort_unstable();
            let others = ["ls-files", "-z", "--others", "--exclude-standard"];
            let others = sandbox.run(&root, &others);
            assert_eq!(String::from_utf8(new.concat()).unwrap(), others, "after {after}{round}");

            let snapshot = worktree.local_snapshot().await.unwrap();
            let edited = status.changes.iter().filter(|change| change.unstaged.is_some());
            let mut edited: Vec<_> =
                edited.map(|change| &change.path).filter(|p| !p.bytes().ends_with(b"/")).collect();
            edited.sort();
            assert_eq!(
                snapshot.tree.to_string(),
                tree_with(&sandbox, &root, &edited),
                "after {after}{round}"
            );
            let staged = worktree.staged_tree().await.unwrap();
            assert_eq!(staged.to_string(), tree_with(&sandbox, &root, &[]), "after {after}{round}");
        }
    };
    check("the start").await;
    type Step<'a> = (&'a str, Box<dyn Fn() + 'a>);
    let git = |args: &'static [&'static str]| {
        Box::new(|| drop(sandbox.run(&root, args))) as Box<dyn Fn()>
    };
    let steps: Vec<Step> = vec![
        ("a new file", Box::new(|| write(&root, "new.txt", "1"))),
        ("a new folder", Box::new(|| write(&root, "fresh/a/b/c.txt", "1"))),
        ("a file soon after its folder", Box::new(|| write(&root, "fresh/a/late.txt", "1"))),
        ("an edit", Box::new(|| write(&root, "a.txt", "edited"))),
        ("a deletion", Box::new(|| std::fs::remove_file(root.join("b.txt")).unwrap())),
        ("an ignored file", Box::new(|| write(&root, "fresh/x.log", "1"))),
        ("ignored folders", Box::new(|| write(&root, "build/x/y.txt", "1"))),
        ("another mode", Box::new(|| executable(&root.join("lib/one.txt")))),
        ("Windows line endings", Box::new(|| write(&root, "lib/deep/two.txt", "a\r\nb\r\n"))),
        ("staging", git(&["add", "new.txt", "fresh/a/b/c.txt"])),
        ("unstaging", git(&["reset", "--quiet"])),
        ("staging all", git(&["add", "--all"])),
        ("a commit", git(&["commit", "--quiet", "-m", "second"])),
        ("undoing the commit", git(&["reset", "--quiet", "--mixed", "HEAD~1"])),
        ("a commit of the same", git(&["commit", "--quiet", "-am", "third"])),
        ("untracking a file", git(&["rm", "--quiet", "--cached", "lib/one.txt"])),
        ("committing that", git(&["commit", "--quiet", "-m", "fourth"])),
        ("a moved file", git(&["mv", "lib/deep/two.txt", "lib/deep/moved.txt"])),
        (
            "a moved folder",
            Box::new(|| std::fs::rename(root.join("fresh"), root.join("other")).unwrap()),
        ),
        ("more in the moved folder", Box::new(|| write(&root, "other/a/more.txt", "1"))),
        (
            "a repository of its own",
            Box::new(|| drop(sandbox.run(&root.join("other"), &["init", "--quiet"]))),
        ),
        (
            "a folder in place of a file",
            Box::new(|| {
                std::fs::remove_file(root.join("a.txt")).unwrap();
                write(&root, "a.txt/inside.txt", "1");
            }),
        ),
        ("another branch", git(&["checkout", "--quiet", "--force", "before"])),
        ("back again", git(&["checkout", "--quiet", "--force", "main"])),
        (
            "very many files",
            Box::new(|| (0..300).for_each(|n| write(&root, &format!("many/{n}/{n}.txt"), "1"))),
        ),
        ("one of them edited", Box::new(|| write(&root, "many/7/7.txt", "2"))),
        ("an empty folder", Box::new(|| std::fs::create_dir_all(root.join("empty/er")).unwrap())),
        ("a file in it", Box::new(|| write(&root, "empty/er/x.txt", "1"))),
        ("a folder that only looks like a repository", Box::new(|| write(&root, "odd/.git", "?"))),
        ("a file in that", Box::new(|| write(&root, "odd/deep/x.txt", "1"))),
        ("other rules", Box::new(|| write(&root, ".gitignore", "/lib/\n/many/\n"))),
        ("rules of one folder", Box::new(|| write(&root, "odd/.gitignore", "deep\n"))),
        ("no rules", Box::new(|| std::fs::remove_file(root.join(".gitignore")).unwrap())),
        ("rules outside", Box::new(|| write(&root, ".git/info/exclude", "new.txt\n"))),
        ("setting all aside", git(&["stash", "push", "--quiet", "--include-untracked"])),
    ];
    for (what, step) in &steps {
        step();
        check(what).await;
    }
    // Long after the last change, when times are old enough to be believed.
    tokio::time::sleep(Duration::from_millis(2100)).await;
    check("a while").await;
    write(&root, "empty/er/late.txt", "1");
    check("a late file").await;
    let status = worktree.status_including_submodules().await.unwrap();
    assert_eq!(found(&status), listed(&sandbox, &root));

    let log = std::fs::read_to_string(log).unwrap();
    // Only the engine asks for `--branch`.
    let scans = |untracked: &str| {
        let ours = |line: &&str| line.contains(" start ") && line.contains(" --branch ");
        log.lines().filter(ours).filter(|line| line.contains(untracked)).count()
    };
    let whole = log.lines().filter(|line| line.contains(" write-tree"));
    assert_eq!(whole.count(), 0, "no snapshot needed the complete index");
    // Only Unix uses folder times to find new files outside Git.
    if cfg!(unix) {
        assert!(scans("--untracked-files=no") > steps.len());
        assert_eq!(scans("--untracked-files=all"), 0);
    } else {
        assert!(scans("--untracked-files=all") > steps.len());
        assert_eq!(scans("--untracked-files=no"), 0);
    }
}

/// Git takes rules for line endings from the index when their file is not on the disk.
#[tokio::test(flavor = "multi_thread")]
async fn finds_what_git_finds_in_a_sparse_checkout() {
    let sandbox = Sandbox::new();
    let root = large(&sandbox);
    write(&root, "lib/.gitattributes", "*.txt text\n");
    write(&root, "lib/deep/.gitattributes", "*.bin -text\n");
    write(&root, "other/one.txt", "1");
    sandbox.commit_all(&root, "rules");
    let rules = ["/*", "!/other/", "!/lib/.gitattributes"].map(|line| format!("{line}\n"));
    sandbox.run(&root, &["config", "core.sparseCheckout", "true"]);
    write(&root, ".git/info/sparse-checkout", rules.concat());
    sandbox.run(&root, &["read-tree", "-mu", "HEAD"]);
    assert!(!root.join("lib/.gitattributes").exists() && !root.join("other").exists());

    let worktree = sandbox.worktree(&root).await;
    let check = async || {
        let status = worktree.status().await.unwrap();
        assert_eq!(found(&status), listed(&sandbox, &root));
        let edited: Vec<_> = status.changes.iter().map(|change| &change.path).collect();
        let snapshot = worktree.local_snapshot().await.unwrap();
        assert_eq!(snapshot.tree.to_string(), tree_with(&sandbox, &root, &edited));
        snapshot.tree
    };
    let clean = check().await;
    write(&root, "lib/deep/two.txt", "lib/deep/two.txt\r\n".repeat(9));
    assert_eq!(check().await, clean, "only the line endings are different");
    write(&root, "lib/new.txt", "a\r\nb\r\n");
    write(&root, "other/new.txt", "1");
    check().await;
}

/// A monitor names the files to check, so nothing else is looked at.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn asks_a_monitor_that_the_person_uses() {
    let sandbox = Sandbox::new();
    let root = large(&sandbox);
    let (hook, asked) = (root.join(".git/monitor"), root.join(".git/asked"));
    let script = format!(
        "#!/bin/sh\necho x >> '{}'\nprintf 'token\\0'\ncat '{}/.git/touched'\n",
        asked.display(),
        root.display()
    );
    write(&root, ".git/monitor", script);
    executable(&hook);
    // Everything, for as long as the index does not know better.
    write(&root, ".git/touched", "/\0");
    sandbox.run(&root, &["config", "core.fsmonitor", &format!("'{}'", hook.display())]);
    sandbox.run(&root, &["config", "core.fsmonitorHookVersion", "2"]);
    // The first one notes that there is a monitor, and the next asks it.
    sandbox.run(&root, &["status"]);
    sandbox.run(&root, &["status"]);
    write(&root, ".git/touched", "a.txt\0");
    std::fs::remove_file(&asked).unwrap();

    let worktree = sandbox.worktree(&root).await;
    write(&root, "a.txt", "edited");
    write(&root, "b.txt", "the monitor has missed this");
    write(&root, "lib/new.txt", "1");
    let status = worktree.status().await.unwrap();
    assert_eq!(found(&status), [" M a.txt", "?? lib/new.txt"]);
    assert!(asked.exists());
}

/// Before a checkout is removed or reused, so nothing may be overlooked.
#[tokio::test(flavor = "multi_thread")]
async fn finds_what_is_new_in_a_submodule() {
    let sandbox = Sandbox::new();
    let (root, seed) = (large(&sandbox), sandbox.repo("seed"));
    let add = ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet"];
    sandbox.run(&root, &[&add[..], &[seed.to_str().unwrap(), "part"]].concat());
    sandbox.commit_all(&root, "with a submodule");
    let worktree = sandbox.worktree(&root).await;
    assert!(worktree.safety().await.unwrap().is_disposable());
    write(&root, "part/new.txt", "1");
    assert_eq!(worktree.safety().await.unwrap().uncommitted, 1);
    assert!(worktree.status().await.unwrap().is_clean(), "its files are its own");
}

#[tokio::test(flavor = "multi_thread")]
async fn does_not_miss_files_that_appear_during_a_scan() {
    let sandbox = Sandbox::new();
    let root = large(&sandbox);
    let worktree = sandbox.worktree(&root).await;
    let scan = |worktree: Worktree| tokio::spawn(async move { worktree.status().await.unwrap() });
    for n in 0..40 {
        let running = scan(worktree.clone());
        tokio::time::sleep(Duration::from_millis(n % 9)).await;
        write(&root, &format!("made/{}/{n}.txt", n % 7), "1");
        assert_eq!(worktree.status().await.unwrap().total, n as usize + 1);
        running.await.unwrap();
    }
}
