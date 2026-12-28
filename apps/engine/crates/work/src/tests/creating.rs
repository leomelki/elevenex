use super::world::{World, new_task, write};
use crate::{IssueCode, NewTask, StartWith, State, Step};

#[tokio::test]
async fn a_new_task_has_its_own_branch_folder_and_conversation() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let task = world.work.create_task(new_task(repo, "Fix the login")).await.unwrap();
    // It may already have got further than `queued`.
    assert!(task.state == State::Preparing && task.setup_step.is_some());
    assert_eq!(task.branch_name, "fix-the-login");

    let ready = world.ready(task.id).await;
    assert_eq!((ready.setup_step, ready.setup_issue), (None, None));
    let place = world.place(task.id).await;
    // Beside the repository, not in it, and short.
    assert_eq!(place.path, world.path(".worktrees").join("repo").join("repo-1"));
    assert_eq!(world.branch(&place.path), "fix-the-login");
    assert_eq!(world.git(&root, &["status", "--porcelain"]), "");
    assert_eq!(world.count("SELECT count(*) FROM session").await, 1);
    let start = place.start_commit.unwrap().to_string();
    assert_eq!(world.git(&root, &["rev-parse", "main"]), start);
    let pinned = format!("refs/elevenex/tasks/{}/start", task.id);
    assert_eq!(world.git(&root, &["rev-parse", &pinned]), start);
}

#[tokio::test]
async fn tasks_created_at_once_get_different_branches_and_folders() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let create = || world.work.create_task(new_task(repo, "Same title"));
    let (a, b, c) = tokio::join!(create(), create(), create());
    let mut branches = Vec::new();
    let mut folders = Vec::new();
    for task in [a.unwrap(), b.unwrap(), c.unwrap()] {
        let task = world.ready(task.id).await;
        let folder = world.root(task.id).await;
        assert_eq!(world.branch(&folder), task.branch_name);
        branches.push(task.branch_name);
        folders.push(folder);
    }
    branches.sort();
    assert_eq!(branches, ["same-title", "same-title-2", "same-title-3"]);
    folders.sort();
    folders.dedup();
    assert_eq!((folders.len(), world.worktrees(&root)), (3, 3));
}

#[tokio::test]
async fn one_request_makes_one_task() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let start = StartWith::NewBranch { name: Some("exact".into()), base: None };
    let new = NewTask { start, ..new_task(repo, "Once") };
    let (first, second) =
        tokio::join!(world.work.create_task(new.clone()), world.work.create_task(new.clone()));
    let id = first.unwrap().id;
    assert_eq!(second.unwrap().id, id);
    world.ready(id).await;
    // The branch it asks for exists by now, because it made it.
    assert_eq!(world.work.create_task(new.clone()).await.unwrap().id, id);
    let found = world.work.task_by_request(repo, &new.request_id).await.unwrap();
    assert_eq!(found.unwrap().id, id);
    assert_eq!(world.work.task_by_request(repo, "unknown").await.unwrap(), None);

    let other = NewTask { name: "Something else".into(), ..new };
    assert!(world.work.create_task(other).await.unwrap_err().has_code("request-reused"));
    assert_eq!(world.count("SELECT count(*) FROM task").await, 1);
}

#[tokio::test]
async fn a_request_that_cannot_work_is_refused_without_a_trace() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let refused = async |start| {
        let new = NewTask { start, ..new_task(repo, "x") };
        world.work.create_task(new).await.unwrap_err().code_str().unwrap().to_owned()
    };
    let named = |name: &str| StartWith::NewBranch { name: Some(name.into()), base: None };
    assert_eq!(refused(named("main")).await, "branch-exists");
    assert_eq!(refused(named("a b")).await, "invalid-branch");
    assert_eq!(refused(StartWith::Branch("nowhere".into())).await, "missing-ref");
    assert_eq!(refused(StartWith::Snapshot("--upload-pack=x".into())).await, "missing-ref");
    let based = StartWith::NewBranch { name: None, base: Some("gone".into()) };
    assert_eq!(refused(based).await, "missing-ref");
    // Taken by a task that has not made it yet.
    world.stop_at("planned");
    let first = NewTask { start: named("mine"), ..new_task(repo, "First") };
    world.work.create_task(first).await.unwrap();
    assert_eq!(refused(named("mine")).await, "branch-exists");
    assert_eq!(world.count("SELECT count(*) FROM task").await, 1);
}

#[tokio::test]
async fn new_work_starts_from_what_the_server_has_now() {
    let world = World::new().await;
    let (repo, root, seed) = world.cloned().await;
    let newest = world.commit(&seed, "newer.txt");
    world.git(&seed, &["push", "--quiet", "origin", "main"]);
    let task = world.task(repo, "Current").await;
    assert_eq!(world.place(task.id).await.start_commit.unwrap().to_string(), newest);
    // It follows nothing until it is pushed.
    let summary = world.work.git_summary(task.id).await.unwrap();
    assert_eq!((summary.upstream, summary.ahead), (None, 0));
    assert_ne!(world.git(&root, &["rev-parse", "main"]), newest, "the person's branch stays");
}

#[tokio::test]
async fn existing_branches_are_used_as_they_are() {
    let world = World::new().await;
    let (repo, root, seed) = world.cloned().await;
    world.git(&seed, &["checkout", "--quiet", "-b", "feature/one"]);
    let first = world.commit(&seed, "one.txt");
    world.git(&seed, &["push", "--quiet", "origin", "feature/one"]);
    world.git(&root, &["fetch", "--quiet"]);

    // A local branch that follows it.
    let task = world.on(repo, "One", StartWith::Branch("origin/feature/one".into())).await;
    assert_eq!((task.state, task.branch_name.as_str()), (State::Ready, "feature/one"));
    let folder = world.root(task.id).await;
    assert_eq!(world.git(&folder, &["rev-parse", "HEAD"]), first);
    let follows = ["rev-parse", "--abbrev-ref", "feature/one@{upstream}"];
    assert_eq!(world.git(&folder, &follows), "origin/feature/one");
    world.finish(task.id).await;

    // The local branch exists by now and is only behind: it is caught up.
    let second = world.commit(&seed, "two.txt");
    world.git(&seed, &["push", "--quiet", "origin", "feature/one"]);
    let mut world = world;
    world.restart().await;
    let task = world.on(repo, "Again", StartWith::Branch("origin/feature/one".into())).await;
    let folder = world.root(task.id).await;
    assert_eq!(world.git(&folder, &["rev-parse", "feature/one"]), second);
    // Different commits on both sides are for a person to combine.
    world.commit(&folder, "mine.txt");
    world.finish(task.id).await;
    world.commit(&seed, "three.txt");
    world.git(&seed, &["push", "--quiet", "origin", "feature/one"]);
    world.restart().await;
    let task = world.on(repo, "Apart", StartWith::Branch("origin/feature/one".into())).await;
    let issue = world.failed(task.id).await;
    assert!(issue.can_use_snapshot && issue.message.contains("different commits"), "{issue:?}");
}

#[tokio::test]
async fn a_branch_can_have_only_one_task() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    // The same repository in another project shares its branches.
    let other = world.link("other", &root).await;
    world.git(&root, &["branch", "shared"]);
    let first = world.on(repo, "First", StartWith::Branch("shared".into())).await;
    assert_eq!(first.state, State::Ready);
    let second = world.on(other, "Second", StartWith::Branch("shared".into())).await;
    assert_eq!(second.branch_name, "shared", "it says what was asked for");
    let issue = world.failed(second.id).await;
    assert_eq!((issue.code, issue.can_use_snapshot), (IssueCode::BranchInUse, true));
    assert!(issue.message.contains("First"));

    // An agent moved the first one on. The branch is free, whatever it was.
    let folder = world.root(first.id).await;
    world.git(&folder, &["checkout", "--quiet", "-b", "elsewhere"]);
    world.work.retry_task(second.id, crate::Retry::default()).await.unwrap();
    world.ready(second.id).await;
    assert_eq!(world.work.task(first.id).await.unwrap().branch_name, "elsewhere");
}

#[tokio::test]
async fn a_snapshot_has_no_branch() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let commit = world.git(&root, &["rev-parse", "main"]);
    let task = world.on(repo, "Look", StartWith::Snapshot("main".into())).await;
    assert_eq!((task.state, task.branch_name.as_str()), (State::Ready, ""));
    let folder = world.root(task.id).await;
    assert_eq!(world.branch(&folder), "");
    assert_eq!(world.git(&folder, &["rev-parse", "HEAD"]), commit);
    write(&folder, "a.txt", "edited");
    let summary = world.work.git_summary(task.id).await.unwrap();
    assert_eq!((summary.branch.as_str(), summary.files), ("", 1));
}

#[tokio::test]
async fn bare_and_reftable_repositories_work_too() {
    let world = World::new().await;
    let root = world.folder("source");
    let here = world.path("");
    let from = root.to_str().unwrap();
    let mut kinds =
        vec![(vec!["clone", "--quiet", "--bare", from, "bare.git"], "bare.git", "bare")];
    let version = world.git(&here, &["version"]);
    let minor = version.split('.').nth(1).and_then(|minor| minor.parse::<u32>().ok());
    if minor.is_some_and(|minor| minor >= 45) {
        let args = vec!["clone", "--quiet", "--ref-format=reftable", from, "tables"];
        kinds.push((args, "tables", "tables"));
    }
    for (args, folder, name) in kinds {
        world.git(&here, &args);
        let repo = world.link(name, &world.path(folder)).await;
        let start = StartWith::NewBranch { name: None, base: Some("main".into()) };
        let task = world.on(repo, "Work here", start).await;
        assert_eq!(task.state, State::Ready, "{task:?}");
        let place = world.root(task.id).await;
        assert_eq!(place, world.path(".worktrees").join(name).join(format!("{name}-1")));
        let last = world.commit(&place, "work.txt");
        assert_eq!(world.finish(task.id).await.kept_workspace, None);
        let next = world.on(repo, "Next", StartWith::Snapshot("main".into())).await;
        assert_eq!(world.root(next.id).await, place);
        world.work.reopen_task(task.id).await.unwrap();
        world.ready(task.id).await;
        let place = world.root(task.id).await;
        assert_eq!(world.git(&place, &["rev-parse", "work-here"]), last);
    }
}
