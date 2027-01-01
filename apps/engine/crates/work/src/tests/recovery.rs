use super::world::{World, new_task, write};
use crate::{IssueCode, Limits, NewTask, Recovery, Retry, StartWith, State, WorkspaceRecovery};

fn with(recovery: Recovery) -> Retry {
    Retry { recovery: Some(recovery), start: None }
}

#[tokio::test]
async fn offline_work_can_start_from_what_was_fetched_last() {
    let world = World::new().await;
    let (repo, root, seed) = world.cloned().await;
    let known = world.git(&root, &["rev-parse", "origin/main"]);
    std::fs::rename(world.path("origin.git"), world.path("unplugged")).unwrap();
    let task = world.work.create_task(new_task(repo, "Offline")).await.unwrap();
    let issue = world.failed(task.id).await;
    assert!(issue.can_use_saved_ref && issue.message.contains("origin/main"), "{issue:?}");
    assert_eq!(issue.saved_commit.as_deref(), Some(known.as_str()));
    assert_eq!(world.worktrees(&root), 0);

    // Another commit than the person was shown.
    let other = Recovery::UseSavedRef { commit: Some("a".repeat(40)) };
    assert!(
        world.work.retry_task(task.id, with(other)).await.unwrap_err().has_code("task-changed")
    );
    let saved = Recovery::UseSavedRef { commit: issue.saved_commit };
    world.work.retry_task(task.id, with(saved)).await.unwrap();
    world.ready(task.id).await;
    assert_eq!(world.place(task.id).await.start_commit.unwrap().to_string(), known);

    // Back online, a plain retry asks the server again.
    let second = world.work.create_task(new_task(repo, "Later")).await.unwrap();
    world.failed(second.id).await;
    std::fs::rename(world.path("unplugged"), world.path("origin.git")).unwrap();
    let newest = world.commit(&seed, "new.txt");
    world.git(&seed, &["push", "--quiet", "origin", "main"]);
    world.work.retry_task(second.id, Retry::default()).await.unwrap();
    world.ready(second.id).await;
    assert_eq!(world.place(second.id).await.start_commit.unwrap().to_string(), newest);
}

#[tokio::test]
async fn a_persons_own_checkout_is_used_only_with_consent_and_never_changed() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    write(&root, "a.txt", "being edited");
    let task = world.on(repo, "Mine", StartWith::Branch("main".into())).await;
    let issue = world.failed(task.id).await;
    assert_eq!(issue.code, IssueCode::ExternalCheckout);
    assert_eq!(issue.workspace_path.as_deref(), root.to_str());
    let wrong = world.work.retry_task(task.id, with(Recovery::ExceedWorktreeLimit)).await;
    assert!(wrong.unwrap_err().has_code("task-changed"));

    world.work.retry_task(task.id, with(Recovery::UseExisting)).await.unwrap();
    world.ready(task.id).await;
    assert_eq!(world.root(task.id).await, root);
    assert_eq!(world.work.task_at(&root.join("dir")).await.unwrap(), Some(task.id));
    // Closing leaves everything where it is.
    world.finish(task.id).await;
    assert_eq!(world.branch(&root), "main");
    assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "being edited");
    // The consent was for that time.
    world.work.reopen_task(task.id).await.unwrap();
    assert_eq!(world.failed(task.id).await.code, IssueCode::ExternalCheckout);

    // Or its last commit, somewhere else.
    world.work.retry_task(task.id, with(Recovery::Snapshot)).await.unwrap();
    let task = world.ready(task.id).await;
    let folder = world.root(task.id).await;
    assert_ne!(folder, root);
    assert_eq!((world.branch(&folder), task.branch_name), (String::new(), String::new()));
    assert_eq!(std::fs::read_to_string(folder.join("a.txt")).unwrap(), "one\ntwo\n");
}

#[tokio::test]
async fn consent_to_use_a_checkout_does_not_follow_the_branch_to_another_folder() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let task = world.on(repo, "Mine", StartWith::Branch("main".into())).await;
    assert_eq!(world.failed(task.id).await.workspace_path.as_deref(), root.to_str());
    world.git(&root, &["checkout", "--detach"]);
    let other = world.path("other");
    world.git(&root, &["worktree", "add", other.to_str().unwrap(), "main"]);
    world.work.retry_task(task.id, with(Recovery::UseExisting)).await.unwrap();
    assert_eq!(world.failed(task.id).await.workspace_path.as_deref(), other.to_str());
}

#[tokio::test]
async fn one_more_checkout_than_the_limit_needs_a_person() {
    let world = World::with(Limits { checkouts: Some(1), ..Limits::default() }).await;
    let (repo, _) = world.repo().await;
    let first = world.task(repo, "First").await;
    let second = world.work.create_task(new_task(repo, "Second")).await.unwrap();
    let issue = world.failed(second.id).await;
    assert!(issue.can_exceed_worktree_limit, "{issue:?}");
    let more = with(Recovery::ExceedWorktreeLimit);
    world.work.retry_task(second.id, more).await.unwrap();
    world.ready(second.id).await;
    // A free one needs nobody.
    world.finish(first.id).await;
    world.task(repo, "Third").await;
}

#[tokio::test]
async fn a_deleted_branch_can_be_restored() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let task = world.task(repo, "Work").await;
    let last = world.commit(&world.root(task.id).await, "done.txt");
    world.finish(task.id).await;
    world.git(&root, &["branch", "-D", "work"]);
    world.git(&root, &["reflog", "expire", "--expire=now", "--all"]);
    world.git(&root, &["gc", "--quiet", "--prune=now"]);

    world.work.reopen_task(task.id).await.unwrap();
    let issue = world.failed(task.id).await;
    assert_eq!(issue.workspace_recovery, Some(WorkspaceRecovery::RestoreBranch));
    world.work.retry_task(task.id, with(Recovery::RestoreBranch)).await.unwrap();
    world.ready(task.id).await;
    let folder = world.root(task.id).await;
    assert_eq!(world.branch(&folder), "work");
    assert_eq!(world.git(&folder, &["rev-parse", "HEAD"]), last);
}

#[tokio::test]
async fn a_name_somebody_else_took_is_replaced_only_if_we_made_it_up() {
    let mut world = World::new().await;
    let (repo, root) = world.repo().await;
    for (named, expected) in [(None, State::Ready), (Some("exact".to_owned()), State::Failed)] {
        world.stop_at("planned");
        let start = StartWith::NewBranch { name: named, base: None };
        let new = NewTask { start, ..new_task(repo, "Auto") };
        let task = world.work.create_task(new).await.unwrap();
        world.reached().await;
        world.git(&root, &["branch", &task.branch_name]);
        world.restart().await;
        let after = world.settled(task.id).await;
        assert_eq!(after.state, expected, "{after:?}");
        assert_eq!(after.branch_name == task.branch_name, expected == State::Failed);
    }
}

#[tokio::test]
async fn a_task_that_never_began_can_start_somewhere_else() {
    let mut world = World::new().await;
    let (repo, root) = world.repo().await;
    world.stop_at("planned");
    let start = StartWith::NewBranch { name: Some("taken".into()), base: None };
    let task = world.work.create_task(NewTask { start, ..new_task(repo, "x") }).await.unwrap();
    world.reached().await;
    world.git(&root, &["branch", "taken"]);
    world.restart().await;
    assert!(world.failed(task.id).await.message.contains("taken"));
    let other = |name: &str| Retry {
        recovery: None,
        start: Some(StartWith::NewBranch { name: Some(name.into()), base: None }),
    };
    let again = world.work.retry_task(task.id, other("taken")).await.unwrap_err();
    assert!(again.has_code("branch-exists"));
    world.work.retry_task(task.id, other("free")).await.unwrap();
    assert_eq!(world.ready(task.id).await.branch_name, "free");
    // Its work is somewhere now.
    let late = world.work.retry_task(task.id, other("third")).await.unwrap_err();
    assert!(late.has_code("task-started"));
}
