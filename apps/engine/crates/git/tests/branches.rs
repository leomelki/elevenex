#![allow(clippy::unwrap_used, clippy::expect_used)]
mod support;

use git::{BranchQuery, Where};
use support::{Sandbox, has_reftable, turn};

fn query(text: &str, limit: usize) -> BranchQuery {
    BranchQuery { text: text.into(), limit, ..BranchQuery::default() }
}

#[tokio::test]
async fn searches_loose_packed_and_reftable_branches_alike() {
    for format in ["--quiet", "--ref-format=reftable"] {
        if format.contains("reftable") && !has_reftable() {
            continue;
        }
        let sandbox = Sandbox::new();
        let root = sandbox.repo_with("repo", &[format]);
        let head = sandbox.id(&root, "HEAD");
        let mut updates = String::new();
        for n in 0..120 {
            updates += &format!("create refs/heads/topic/n{n:03} {head}\n");
            updates += &format!("create refs/remotes/origin/topic/n{n:03} {head}\n");
        }
        for name in ["refs/heads/login", "refs/heads/fix-login", "refs/remotes/origin/main"] {
            updates += &format!("create {name} {head}\n");
        }
        std::fs::write(root.join("updates"), updates).unwrap();
        let file = std::fs::File::open(root.join("updates")).unwrap();
        let mut command = std::process::Command::new("git");
        command.args(["update-ref", "--stdin"]).current_dir(&root).stdin(file);
        assert!(command.status().unwrap().success());
        sandbox
            .run(&root, &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
        sandbox.run(&root, &["pack-refs", "--all"]);
        // Loose next to packed, and one that shadows its packed value.
        sandbox.run(&root, &["branch", "Login-Later"]);
        sandbox.run(&root, &["checkout", "--quiet", "-b", "work"]);
        let newer = sandbox.commit_all(&root, "newer");
        sandbox.run(&root, &["branch", "--force", "login"]);
        sandbox.run(&root, &["worktree", "add", "--quiet", "../held", "fix-login"]);

        let worktree = sandbox.worktree(&root).await;
        let repository = worktree.repository();
        let folder = repository.ref_folder("refs/remotes/origin/main").await.unwrap().unwrap();
        if format.contains("reftable") {
            assert_eq!(folder, root.join(".git/reftable"));
        } else {
            assert!(root.join(".git/refs/remotes/origin/main").starts_with(folder));
        }
        let found = repository.branches(query("LOGIN", 10), Some(&worktree)).await.unwrap();
        let names: Vec<&str> = found.branches.iter().map(|branch| branch.name.as_str()).collect();
        assert_eq!(names, ["login", "Login-Later", "fix-login"], "{format}");
        assert_eq!(found.branches[0].commit, newer, "{format}");
        assert_eq!(found.branches[2].held_by.as_deref(), Some(sandbox.path("held").as_path()));

        let all = repository.branches(query("", 3), Some(&worktree)).await.unwrap();
        assert_eq!(all.total, 120 + 5 + 121, "{format}");
        let first: Vec<_> =
            all.branches.iter().map(|b| (b.full.as_str(), b.current, b.default)).collect();
        assert_eq!(first[0], ("refs/heads/work", true, false));
        assert_eq!(first[1], ("refs/remotes/origin/main", false, true));
        let mut seen = std::collections::BTreeSet::new();
        let mut next = Some(0);
        while let Some(skip) = next {
            let page = BranchQuery { skip, place: Where::Remote, ..query("", 50) };
            let page = repository.branches(page, None).await.unwrap();
            seen.extend(page.branches.into_iter().map(|branch| branch.name));
            next = page.next;
        }
        assert_eq!(seen.len(), 121, "without the alias origin/HEAD");
        let past = BranchQuery { skip: usize::MAX, ..query("", 10) };
        let page = repository.branches(past, None).await.unwrap();
        assert!(page.branches.is_empty() && page.next.is_none());
        assert_eq!(repository.find_ref("refs/heads/login").await.unwrap(), Some(newer));
        assert_eq!(repository.find_ref("refs/heads/topic").await.unwrap(), None);
        assert_eq!(repository.find_ref("refs/heads/../../config").await.unwrap(), None);
    }
}

#[tokio::test]
async fn packed_sha256_names_and_reftable_aliases() {
    if !has_reftable() {
        return;
    }
    for format in ["files", "reftable"] {
        let sandbox = Sandbox::new();
        let root = sandbox
            .repo_with("repo", &["--object-format=sha256", &format!("--ref-format={format}")]);
        let head = sandbox.id(&root, "HEAD");
        assert_eq!(head.to_string().len(), 64);
        let target = "refs/remotes/origin/next";
        sandbox.run(&root, &["update-ref", target, "HEAD"]);
        sandbox.run(&root, &["symbolic-ref", "refs/remotes/origin/HEAD", target]);
        sandbox.run(&root, &["pack-refs", "--all"]);
        let repository = sandbox.git.open(&root).await.unwrap().repository;
        assert_eq!(repository.default_base().await.unwrap().as_deref(), Some(target));
        let found = repository.branches(query("NEXT", 3), None).await.unwrap();
        assert_eq!(found.total, 1);
        assert_eq!(found.branches[0].commit, head);
        assert!(found.branches[0].default);
    }
}

#[tokio::test]
async fn finds_the_branch_to_start_from() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    let worktree = sandbox.worktree(&root).await;
    let base = async || worktree.repository().default_base().await.unwrap();
    assert_eq!(base().await.as_deref(), Some("refs/heads/main"));
    sandbox.run(&root, &["branch", "-m", "odd"]);
    assert_eq!(base().await, None);
    sandbox.run(&root, &["branch", "master"]);
    assert_eq!(base().await.as_deref(), Some("refs/heads/master"));
    sandbox.run(&root, &["update-ref", "refs/remotes/company/develop", "HEAD"]);
    assert_eq!(base().await.as_deref(), Some("refs/remotes/company/develop"));
    sandbox.run(&root, &["update-ref", "refs/remotes/origin/master", "HEAD"]);
    assert_eq!(base().await.as_deref(), Some("refs/remotes/origin/master"));
    sandbox.run(&root, &["update-ref", "refs/remotes/origin/next", "HEAD"]);
    sandbox.run(&root, &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/next"]);
    assert_eq!(base().await.as_deref(), Some("refs/remotes/origin/next"));
    // The default was deleted on the server and pruned here.
    sandbox.run(&root, &["update-ref", "-d", "refs/remotes/origin/next"]);
    assert_eq!(base().await.as_deref(), Some("refs/remotes/origin/master"));
}

#[tokio::test]
async fn offers_only_names_git_can_create() {
    let sandbox = Sandbox::new();
    let root = sandbox.repo("repo");
    for name in ["fix-login", "fix-login-2", "area/one", "area/two"] {
        sandbox.run(&root, &["branch", name]);
    }
    let repository = sandbox.worktree(&root).await.repository().clone();
    let unique = async |title: &str, reserved: &[&str]| {
        let reserved: Vec<String> = reserved.iter().map(|name| (*name).to_owned()).collect();
        let name = repository.unique_branch(title, &reserved).await.unwrap();
        repository.check_new_branch(&name).await.unwrap();
        name
    };
    assert_eq!(unique("Something new", &[]).await, "something-new");
    assert_eq!(unique("Fix login!", &["fix-login-3"]).await, "fix-login-4");
    assert_eq!(unique("area", &[]).await, "area-2", "`area` is a folder of branches");
    for taken in ["fix-login", "area", "area/one/deeper"] {
        let error = repository.check_new_branch(taken).await.unwrap_err();
        assert!(error.has_code("branch-exists"), "{taken}: {error:?}");
        sandbox.fails(&root, &["branch", taken]);
    }
    let folds = cfg!(any(windows, target_os = "macos"));
    assert_eq!(repository.check_new_branch("Fix-Login").await.is_err(), folds);
}

#[tokio::test]
async fn renames_a_branch_where_it_is_checked_out() {
    let sandbox = Sandbox::new();
    let (_, root) = sandbox.cloned();
    sandbox.run(&root, &["worktree", "add", "--quiet", "-b", "old", "../linked", "origin/main"]);
    let worktree = sandbox.worktree(&sandbox.path("linked")).await;
    let repository = worktree.repository();
    let turn = turn(repository).await;
    repository.rename_branch(&turn, "old", "new/name").await.unwrap();
    let status = worktree.status().await.unwrap();
    assert_eq!(status.head.branch.as_deref(), Some("new/name"));
    assert_eq!(status.upstream.as_ref().unwrap().name, "origin/main");
    repository.rename_branch(&turn, "new/name", "new/Name").await.unwrap();
    assert_eq!(worktree.head().await.unwrap().branch.as_deref(), Some("new/Name"));
    let taken = repository.rename_branch(&turn, "new/Name", "main").await.unwrap_err();
    assert!(taken.has_code("branch-exists"));
    let missing = repository.rename_branch(&turn, "nope", "other").await.unwrap_err();
    assert!(missing.has_code("missing-ref"));
    let foreign = sandbox.worktree(&sandbox.path("seed")).await;
    let foreign = support::turn(foreign.repository()).await;
    assert!(repository.rename_branch(&foreign, "new/Name", "x").await.is_err());
}
