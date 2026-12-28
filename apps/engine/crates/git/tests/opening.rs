#![allow(clippy::unwrap_used, clippy::expect_used)]
mod support;

use git::{Head, Operation};
use support::{Sandbox, has_reftable, turn, write};

#[tokio::test]
async fn opens_from_anywhere_inside_and_shares_one_identity() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo with space");
    let linked = sandbox.path("linked ü");
    sandbox.run(&root, &["worktree", "add", "--quiet", "-b", "x", linked.to_str().unwrap()]);

    let main = sandbox.git.open(root.join("dir")).await.unwrap();
    let other = sandbox.git.open(&linked).await.unwrap();
    let inside = sandbox.git.open(root.join(".git").join("refs")).await.unwrap();
    assert_eq!(main.repository.common_dir(), root.join(".git"));
    assert_eq!(main.repository.common_dir(), other.repository.common_dir());
    assert_eq!(inside.worktree.unwrap().root(), root);
    let (main_tree, linked_tree) = (main.worktree.unwrap(), other.worktree.unwrap());
    assert_eq!((main_tree.root(), linked_tree.root()), (root.as_path(), linked.as_path()));
    assert!(!main_tree.is_linked() && linked_tree.is_linked());
    assert!(!main.repository.is_bare());
    assert_eq!(other.repository.main_root(), Some(root.as_path()));

    // One identity means one lock.
    let _held = turn(&main.repository).await;
    let busy = other.repository.exclusive("Other", std::time::Duration::from_millis(10)).await;
    assert!(busy.err().unwrap().has_code("repository-busy"));
}

#[cfg(windows)]
#[tokio::test]
async fn letter_case_does_not_make_another_repository() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("Repo");
    let shouted = root.to_str().unwrap().to_uppercase();
    assert_eq!(sandbox.worktree(shouted.as_ref()).await.root(), root);
}

#[tokio::test]
async fn opens_unusual_layouts() {
    let sandbox = Sandbox::new();
    let here = sandbox.path("");
    // Bare, with a worktree of its own.
    sandbox.repo("seed");
    sandbox.run(&here, &["clone", "--quiet", "--bare", "seed", "bare.git"]);
    let bare = sandbox.git.open(here.join("bare.git")).await.unwrap();
    assert!(bare.repository.is_bare() && bare.worktree.is_none());
    assert!(
        sandbox.git.worktree(here.join("bare.git")).await.unwrap_err().has_code("bare-repository")
    );
    sandbox.run(&here.join("bare.git"), &["worktree", "add", "--quiet", "../of-bare", "main"]);
    let of_bare = sandbox.git.open(here.join("of-bare")).await.unwrap();
    assert!(of_bare.repository.is_bare() && of_bare.worktree.unwrap().is_linked());

    // The Git directory is somewhere else, with spaces and accents.
    sandbox.run(&here, &["init", "--quiet", "--separate-git-dir", "dépôt git", "apart"]);
    let apart = sandbox.worktree(&here.join("apart")).await;
    assert_eq!(apart.root(), here.join("apart"));
    assert_eq!(apart.repository().common_dir(), here.join("dépôt git"));

    // A submodule is a repository of its own.
    let parent = sandbox.repo("parent");
    sandbox.run(&parent, &["submodule", "--quiet", "add", "../seed", "sub"]);
    let sub = sandbox.worktree(&parent.join("sub")).await;
    assert_eq!(sub.root(), parent.join("sub"));
    assert_ne!(sub.repository().common_dir(), parent.join(".git"));
    assert_eq!(sub.status().await.unwrap().total, 0);
}

#[tokio::test]
async fn explains_what_cannot_be_opened() {
    let sandbox = Sandbox::new();
    let gone = sandbox.git.open(sandbox.path("nowhere")).await.unwrap_err();
    assert!(gone.has_code("missing-directory"), "{gone:?}");
    std::fs::create_dir(sandbox.path("plain")).unwrap();
    let plain = sandbox.git.open(sandbox.path("plain")).await.unwrap_err();
    assert!(plain.has_code("not-a-repository"), "{plain:?}");
    let root = sandbox.repo("repo");
    let linked = sandbox.path("linked");
    sandbox.run(&root, &["worktree", "add", "--quiet", "../linked"]);
    std::fs::remove_dir_all(&root).unwrap();
    let broken = sandbox.git.open(&linked).await.unwrap_err();
    assert!(broken.has_code("broken-worktree"), "{broken:?}");
}

#[tokio::test]
async fn a_checkout_that_lost_its_link_never_acts_on_the_repository_around_it() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("outer");
    sandbox.run(&root, &["worktree", "add", "--quiet", "pool/inner"]);
    let inner = sandbox.worktree(&root.join("pool/inner")).await;
    std::fs::remove_file(root.join("pool/inner/.git")).unwrap();
    let error = inner.status().await.unwrap_err();
    assert!(error.has_code("not-a-repository"), "{error:?}");
    std::fs::remove_dir_all(root.join("pool")).unwrap();
    assert!(inner.status().await.unwrap_err().has_code("missing-directory"));
}

#[tokio::test]
async fn reads_head_in_every_state_and_storage() {
    for reftable in [false, true] {
        if reftable && !has_reftable() {
            continue;
        }
        let sandbox = Sandbox::new();
        let format = if reftable { "--ref-format=reftable" } else { "--quiet" };
        let empty = sandbox.path("empty");
        std::fs::create_dir(&empty).unwrap();
        sandbox.run(&empty, &["init", "--quiet", format]);
        let unborn = sandbox.worktree(&empty).await;
        let expected = Head { branch: Some("main".into()), commit: None };
        assert_eq!(unborn.head().await.unwrap(), expected);
        assert_eq!(unborn.status().await.unwrap().head, expected);

        let root = sandbox.repo_with("repo", &[format]);
        let first = sandbox.id(&root, "HEAD");
        let worktree = sandbox.worktree(&root).await;
        let on = |name: &str| Head { branch: Some(name.into()), commit: Some(first) };
        assert_eq!(worktree.head().await.unwrap(), on("main"));
        // The same commit, a tag of the same name, then packed.
        sandbox.run(&root, &["checkout", "--quiet", "-b", "feature/é"]);
        sandbox.run(&root, &["tag", "feature/é"]);
        assert_eq!(worktree.head().await.unwrap(), on("feature/é"));
        sandbox.run(&root, &["pack-refs", "--all"]);
        assert_eq!(worktree.head().await.unwrap(), on("feature/é"));
        // A packed ref that is written again is a file again.
        let second = sandbox.commit_all(&root, "second");
        assert_eq!(worktree.head().await.unwrap().commit, Some(second));
        sandbox.run(&root, &["checkout", "--quiet", "--detach", "main"]);
        let detached = Head { branch: None, commit: Some(first) };
        assert_eq!(worktree.head().await.unwrap(), detached);
    }
}

#[tokio::test]
async fn a_fingerprint_changes_with_everything_it_covers_and_nothing_else() {
    for format in ["--quiet", "--ref-format=reftable"] {
        if format.contains("reftable") && !has_reftable() {
            continue;
        }
        let sandbox = Sandbox::new();
        let root = sandbox.repo_with("repo", &[format]);
        let worktree = sandbox.worktree(&root).await;
        let print = async || worktree.fingerprint(&["refs/remotes/origin/main"]).await.unwrap();
        let mut last = print().await;
        assert_eq!(last, print().await);
        write(&root, "a.txt", "edited\n");
        write(&root, "new.txt", "new\n");
        assert_eq!(last, print().await, "unstaged edits are not covered");
        let steps: &[&[&str]] = &[
            &["add", "a.txt"],
            &["reset", "--quiet"],
            &["branch", "same"],
            &["checkout", "--quiet", "same"],
            &["commit", "--quiet", "--allow-empty", "-m", "x"],
            &["update-ref", "refs/remotes/origin/main", "HEAD"],
            &["update-ref", "refs/remotes/origin/main", "HEAD~1"],
        ];
        for step in steps {
            sandbox.run(&root, step);
            let now = print().await;
            if step[0] == "branch" {
                assert_eq!(now, last, "unrelated branch in {format}");
            } else {
                assert_ne!(now, last, "{format}: {step:?}");
            }
            last = now;
        }
        std::fs::write(root.join(".git/MERGE_HEAD"), sandbox.id(&root, "main").to_string())
            .unwrap();
        assert_ne!(last, print().await, "an operation began");
    }
}

#[tokio::test]
async fn linked_head_tracks_its_shared_branch_but_ignores_other_refs() {
    for format in ["--quiet", "--ref-format=reftable"] {
        if format.contains("reftable") && !has_reftable() {
            continue;
        }
        let sandbox = Sandbox::new();
        let root = sandbox.repo_with("repo", &[format]);
        sandbox.run(&root, &["worktree", "add", "-q", "../linked"]);
        let linked = sandbox.worktree(&sandbox.path("linked")).await;
        let before = linked.fingerprint(&[]).await.unwrap();
        let tip = sandbox.commit_all(&root, "another branch");
        assert_eq!(linked.fingerprint(&[]).await.unwrap(), before);
        sandbox.run(&root, &["update-ref", "refs/heads/linked", "HEAD"]);
        assert_ne!(linked.fingerprint(&[]).await.unwrap(), before);
        assert_eq!(linked.head().await.unwrap().commit, Some(tip));
        sandbox.run(linked.root(), &["checkout", "-q", "--detach"]);
        let detached = linked.fingerprint(&[]).await.unwrap();
        sandbox.run(&root, &["update-ref", "refs/heads/linked", "HEAD~1"]);
        assert_eq!(linked.fingerprint(&[]).await.unwrap(), detached);
        assert_eq!(linked.head().await.unwrap(), Head { branch: None, commit: Some(tip) });
    }
}

#[tokio::test]
async fn recognises_unfinished_operations() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    sandbox.run(&root, &["checkout", "--quiet", "-b", "other"]);
    write(&root, "a.txt", "other\n");
    sandbox.commit_all(&root, "other");
    sandbox.run(&root, &["checkout", "--quiet", "main"]);
    write(&root, "a.txt", "main\n");
    sandbox.commit_all(&root, "main");
    let worktree = sandbox.worktree(&root).await;
    assert_eq!(worktree.operation().await.unwrap(), None);
    let cases: &[(&[&str], &[&str], Operation)] = &[
        (&["merge", "other"], &["merge", "--abort"], Operation::Merge),
        (&["rebase", "other"], &["rebase", "--abort"], Operation::Rebase),
        (&["rebase", "--apply", "other"], &["rebase", "--abort"], Operation::Rebase),
        (&["cherry-pick", "other"], &["cherry-pick", "--abort"], Operation::CherryPick),
    ];
    for (begin, end, operation) in cases {
        sandbox.fails(&root, begin);
        let status = worktree.status().await.unwrap();
        assert_eq!(status.operation, Some(*operation), "{begin:?}");
        assert_eq!(status.conflicts, 1);
        // Git keeps the branch for the rebase to come back to.
        let listed = worktree.repository().worktrees().await.unwrap();
        assert_eq!(listed[0].holds.as_deref(), Some("main"), "{begin:?}");
        sandbox.run(&root, end);
        assert_eq!(worktree.operation().await.unwrap(), None);
    }
    sandbox.run(&root, &["bisect", "start"]);
    assert_eq!(worktree.operation().await.unwrap(), Some(Operation::Bisect));
}
