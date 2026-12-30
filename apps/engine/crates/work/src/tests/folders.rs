//! Folders that change without anybody telling us.

use super::world::{World, new_task, write};
use crate::{Recovery, Retry, StartWith, State, Watched, WorkspaceRecovery};
use base::{TaskId, Topic};
use std::path::{Path, PathBuf};

fn link(target: &Path, at: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, at).unwrap();
    #[cfg(windows)]
    {
        let (at, target) = (at.to_str().unwrap(), target.to_str().unwrap());
        let mut link = std::process::Command::new("cmd");
        let made = link.args(["/c", "mklink", "/J", at, target]).output().unwrap();
        assert!(made.status.success());
    }
}

fn root_of(place: &Watched) -> Option<PathBuf> {
    match place {
        Watched::Checkout { root, .. } => Some(root.clone()),
        Watched::Refs(_) => None,
    }
}

async fn code(world: &World, id: TaskId) -> String {
    world.work.checkout(id).await.unwrap_err().code_str().unwrap().to_owned()
}

#[tokio::test]
async fn a_deleted_folder_is_noticed_and_replaced() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let task = world.task(repo, "Gone").await;
    let folder = world.root(task.id).await;
    // Somebody went on working on another branch before it disappeared.
    world.git(&folder, &["checkout", "--quiet", "-b", "switched"]);
    let last = world.commit(&folder, "work.txt");
    let _follow = world.work.follow(task.id).await;
    let watched = || {
        let watched = world.play.watched.lock();
        watched.iter().filter_map(|(place, _)| root_of(place)).collect::<Vec<_>>()
    };
    assert_eq!(watched(), std::slice::from_ref(&folder));
    let mut feed = world.bus.subscribe();
    std::fs::rename(&folder, world.path("moved away")).unwrap();

    assert_eq!(code(&world, task.id).await, "folder-missing");
    assert!(feed.wait(|topic| topic == Topic::Task(task.id)).await.is_some());
    let issue = world.failed(task.id).await;
    assert!(watched().is_empty());
    assert_eq!(issue.workspace_recovery, Some(WorkspaceRecovery::Prepare));
    // It was only moved: nobody has to do anything.
    std::fs::rename(world.path("moved away"), &folder).unwrap();
    assert_eq!(world.root(task.id).await, folder);
    assert_eq!(world.ready(task.id).await.state, State::Ready);
    assert_eq!(watched(), std::slice::from_ref(&folder));

    std::fs::remove_dir_all(&folder).unwrap();
    assert_eq!(code(&world, task.id).await, "folder-missing");
    world.work.retry_task(task.id, Retry::default()).await.unwrap();
    let task = world.ready(task.id).await;
    assert_eq!(task.branch_name, "switched", "where it was, not where it began");
    let folder = world.root(task.id).await;
    assert_eq!(world.git(&folder, &["rev-parse", "HEAD"]), last);
    assert_eq!(world.worktrees(&root), 1, "the lost one is forgotten");
    assert_eq!(watched(), [folder]);
}

#[tokio::test]
async fn closing_a_task_whose_folder_is_gone_keeps_its_commits() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let task = world.task(repo, "Gone").await;
    let folder = world.root(task.id).await;
    let last = world.commit(&folder, "work.txt");
    std::fs::remove_dir_all(&folder).unwrap();
    let closed = world.finish(task.id).await;
    assert_eq!((closed.branch_name.as_str(), closed.kept_workspace), ("gone", None));
    let facts = world.work.task_facts(task.id).await.unwrap();
    assert_eq!(facts.final_commit.unwrap().to_string(), last);
    // Its branch is free again.
    assert_eq!(world.worktrees(&root), 0);
    world.git(&root, &["checkout", "--quiet", "gone"]);
}

#[tokio::test]
async fn a_folder_that_became_something_else_is_never_touched() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;

    // Without its `.git`, Git would look further up and find another repository.
    let bare = world.task(repo, "Bare").await;
    let bare_folder = world.root(bare.id).await;
    std::fs::remove_file(bare_folder.join(".git")).unwrap();
    write(&bare_folder, "mine.txt", "still here");
    // Another repository in its place.
    let replaced = world.task(repo, "Replaced").await;
    let replaced_folder = world.root(replaced.id).await;
    std::fs::remove_dir_all(&replaced_folder).unwrap();
    std::fs::create_dir(&replaced_folder).unwrap();
    world.git(&replaced_folder, &["init", "--quiet", "-b", "unrelated"]);
    world.commit(&replaced_folder, "unrelated.txt");
    // A link to the person's own checkout.
    let linked = world.task(repo, "Linked").await;
    let linked_folder = world.root(linked.id).await;
    std::fs::remove_dir_all(&linked_folder).unwrap();
    link(&root, &linked_folder);

    let issue = async |id| {
        world.work.checkout(id).await.unwrap_err();
        world.failed(id).await
    };
    let first = issue(bare.id).await;
    assert_eq!(first.workspace_recovery, Some(WorkspaceRecovery::NewWorkspace));
    let retry = Retry { recovery: Some(Recovery::NewWorkspace), start: None };
    world.work.retry_task(bare.id, retry).await.unwrap();
    world.ready(bare.id).await;
    let folder = world.root(bare.id).await;
    assert_ne!(folder, bare_folder);
    assert_eq!(world.branch(&folder), "bare");

    for id in [replaced.id, linked.id] {
        assert_eq!(issue(id).await.workspace_recovery, Some(WorkspaceRecovery::NewWorkspace));
        assert_eq!(world.finish(id).await.kept_workspace, None);
    }
    assert!(bare_folder.join("mine.txt").exists());
    assert_eq!(world.branch(&replaced_folder), "unrelated");
    assert_eq!(world.branch(&root), "main");
    // Nor given to anybody later.
    for name in ["One", "Two"] {
        let task = world.task(repo, name).await;
        let folder = world.root(task.id).await;
        assert!(![&bare_folder, &replaced_folder, &linked_folder].contains(&&folder));
    }
    assert_eq!(world.branch(&root), "main");
}

#[tokio::test]
async fn a_locked_checkout_is_never_taken_or_forgotten() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let task = world.task(repo, "Locked").await;
    let folder = world.root(task.id).await;
    let at = folder.to_str().unwrap().to_owned();
    world.git(&root, &["worktree", "lock", "--reason", "on a stick", &at]);
    let kept = world.finish(task.id).await.kept_workspace.unwrap();
    assert!(kept.reason.contains("locked"));
    std::fs::rename(&folder, world.path("unplugged")).unwrap();
    // Its branch is not free for others as long as it may come back.
    let other = world.on(repo, "Other", StartWith::Branch("locked".into())).await;
    let issue = world.failed(other.id).await;
    assert!(issue.can_use_snapshot, "{issue:?}");
    world.work.reopen_task(task.id).await.unwrap();
    let issue = world.failed(task.id).await;
    assert!(issue.can_use_snapshot && issue.message.contains("locked"), "{issue:?}");
    std::fs::rename(world.path("unplugged"), &folder).unwrap();
    world.work.retry_task(task.id, Retry::default()).await.unwrap();
    world.ready(task.id).await;
    assert_eq!(world.root(task.id).await, folder);
}

#[tokio::test]
async fn a_snapshot_can_leave_a_locked_workspace_on_a_disconnected_disk() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let task = world.task(repo, "Offline").await;
    let session = world.conversation(task.id).await;
    let folder = world.root(task.id).await;
    let last = world.commit(&folder, "saved.txt");
    write(&folder, "notes.txt", "local edits");
    world.git(&root, &["worktree", "lock", "--reason", "portable", folder.to_str().unwrap()]);
    std::fs::rename(&folder, world.path("unplugged")).unwrap();
    assert_eq!(code(&world, task.id).await, "folder-missing");
    world.work.retry_task(task.id, Retry::default()).await.unwrap();
    assert!(world.failed(task.id).await.can_use_snapshot);

    let retry = Retry { recovery: Some(Recovery::Snapshot), start: None };
    world.work.retry_task(task.id, retry).await.unwrap();
    let ready = world.ready(task.id).await;
    let separate = world.root(task.id).await;
    assert_ne!(separate, folder);
    assert_eq!(ready.branch_name, "");
    assert_eq!(world.git(&separate, &["rev-parse", "HEAD"]), last);
    assert!(!separate.join("notes.txt").exists());
    assert_eq!(world.conversation(task.id).await, session);

    std::fs::rename(world.path("unplugged"), &folder).unwrap();
    assert_eq!(world.branch(&folder), "offline");
    assert_eq!(std::fs::read_to_string(folder.join("notes.txt")).unwrap(), "local edits");
    assert!(world.git(&root, &["worktree", "list", "--porcelain"]).contains("locked portable"));
}

#[tokio::test]
async fn a_repository_that_moved_or_changed_is_named() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    std::fs::rename(&root, world.path("elsewhere")).unwrap();
    let gone = world.work.create_task(new_task(repo, "x")).await.unwrap_err();
    assert!(gone.has_code("missing-repository"), "{gone:?}");
    world.folder("other");
    std::fs::rename(world.path("other"), &root).unwrap();
    // The same path, so nothing is wrong: it is that folder that was linked.
    world.task(repo, "Same place").await;
}
