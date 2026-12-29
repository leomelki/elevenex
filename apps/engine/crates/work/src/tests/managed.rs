use super::world::{World, write};
use crate::{Limits, Retry, Source, State};
use base::{ProjectId, RepoId};

async fn project(world: &World) -> ProjectId {
    world.work.projects(false, 1, None).await.unwrap().items[0].id
}

#[tokio::test]
async fn managed_writers_get_distinct_local_checkouts_and_no_ordinary_session() {
    let mut world = World::new().await;
    let (repo, original, seed) = world.cloned().await;
    let project = project(&world).await;
    let base = world.git(&original, &["rev-parse", "origin/main"]);
    world.commit(&seed, "upstream.txt");
    world.git(&seed, &["push", "origin", "main"]);
    let provision = || world.work.managed_task(project, None, None, "Owner", "one");
    let (first, again) = tokio::join!(provision(), provision());
    let first = first.unwrap();
    assert_eq!(again.unwrap().task.id, first.task.id);
    assert_eq!(first.start_commit.unwrap().to_string(), base);
    let owner = first.path.unwrap();
    assert!(!owner.join("upstream.txt").exists());
    let now = world.commit(&owner, "shared.txt");
    write(&owner, "local.txt", "unfinished");
    let delegate = world
        .work
        .managed_task(project, Some(repo), Some(first.task.id), "Owner", "two")
        .await
        .unwrap();
    let child = delegate.path.unwrap();
    assert_ne!(child, owner);
    assert_ne!(first.task.branch_name, delegate.task.branch_name);
    assert_eq!(delegate.start_commit.unwrap().to_string(), now);
    assert!(child.join("shared.txt").is_file());
    assert!(!child.join("local.txt").exists());
    assert_eq!(world.count("SELECT count(*) FROM session").await, 0);
    // The higher-level service binds one session to each allocation.
    for task in [first.task.id, delegate.task.id] {
        world.work.0.hooks().unwrap().conversations.settle(task).await.unwrap();
        world.work.release_managed_task(task).await.unwrap();
        assert_eq!(world.work.task(task).await.unwrap().state, State::Ready);
    }
    world.commit(&owner, "next.txt");
    world.restart().await;
    let retried = world
        .work
        .managed_task(project, Some(repo), Some(first.task.id), "Owner", "two")
        .await
        .unwrap();
    assert_eq!(retried.task.id, delegate.task.id);
    assert_eq!(retried.start_commit, delegate.start_commit);
    let changed = world.work.managed_task(project, None, None, "Another", "one").await;
    assert!(changed.unwrap_err().has_code("request-reused"));
    assert_eq!(world.worktrees(&original), 2);
}

#[tokio::test]
async fn restart_releases_only_orphaned_provisions_and_preserves_partial_files() {
    let mut world = World::new().await;
    let (_, root) = world.repo().await;
    let project = project(&world).await;
    let ready = world.work.managed_task(project, None, None, "Unclaimed", "orphan").await.unwrap();
    let ready_path = ready.path.unwrap();
    write(&ready_path, "notes.txt", "keep this version");
    world.stop_at("arrived");
    tokio::select! {
        () = world.reached() => {}
        result = world.work.managed_task(project, None, None, "Incomplete", "early") => {
            panic!("Unexpected completion {result:?}");
        }
    }
    let partial = world
        .store
        .read(|db| {
            Ok(db.query_row("SELECT id,path FROM task WHERE state='preparing'", [], |r| {
                Ok((
                    base::TaskId::from_row(r.get(0)?),
                    std::path::PathBuf::from(r.get::<_, String>(1)?),
                ))
            })?)
        })
        .await
        .unwrap();
    write(&partial.1, "notes.txt", "keep this version");
    world.restart().await;
    // Race a new allocation with recovery. It must not be released as stale.
    let new = world.work.managed_task(project, None, None, "Fresh", "new").await.unwrap();
    assert_eq!(new.task.state, State::Ready);
    assert_eq!(world.count("SELECT count(*) FROM session").await, 0);
    for (id, path) in [(ready.task.id, ready_path), partial] {
        assert!(world.failed(id).await.message.contains("before an owner"));
        world.work.retry_task(id, Retry::default()).await.unwrap();
        world.ready(id).await;
        assert_eq!(world.root(id).await, path);
        assert_eq!(std::fs::read_to_string(path.join("notes.txt")).unwrap(), "keep this version");
    }
    assert_eq!(world.count("SELECT count(*) FROM session").await, 2);
    assert_eq!(world.worktrees(&root), 3);
}

#[tokio::test]
async fn managed_checkout_cannot_inherit_an_ignored_file_or_override_the_pool_limit() {
    let world = World::with(Limits { checkouts: 2, ..Limits::default() }).await;
    let (repo, original) = world.repo().await;
    let project = project(&world).await;
    write(&original, ".git/info/exclude", "secret.txt\n");
    let ordinary = world.task(repo, "ordinary").await;
    let pooled = world.root(ordinary.id).await;
    write(&pooled, "secret.txt", "private");
    world.finish(ordinary.id).await;
    let managed = world.work.managed_task(project, None, None, "Owner", "first").await.unwrap();
    let place = managed.path.unwrap();
    assert_ne!(pooled, place);
    assert!(!place.join("secret.txt").exists());
    let full = world.work.managed_task(project, None, None, "Extra", "next").await.unwrap_err();
    assert!(full.has_code("managed-task-pending"), "{full:?}");
    assert_eq!(world.worktrees(&original), 2);
}

#[tokio::test]
async fn managed_checkout_requires_an_unambiguous_repository_in_the_authorized_project() {
    let world = World::new().await;
    let (repo, original) = world.repo().await;
    let project = project(&world).await;
    let second = world.folder("second");
    let source = Source { path: second.to_str().unwrap().to_owned(), ..Default::default() };
    world.work.add_repository(project, source).await.unwrap();
    let attempt = |id| world.work.managed_task(project, id, None, "Owner", "first");
    assert!(attempt(None).await.unwrap_err().has_code("inbox-repository-required"));
    assert!(attempt(Some(RepoId::from_row(999))).await.unwrap_err().has_code("inbox-scope"));
    let task = attempt(Some(repo)).await.unwrap();
    let wrong = world
        .work
        .managed_task(ProjectId::from_row(999), None, Some(task.task.id), "Child", "other")
        .await;
    assert!(wrong.unwrap_err().has_code("inbox-scope"));
    assert_eq!(world.worktrees(&original), 1);
    assert_eq!(world.worktrees(&second), 0);
}

#[tokio::test]
async fn managed_git_skips_hooks_and_refuses_unattended_filters_during_capture_and_setup() {
    let world = World::new().await;
    let (_, root) = world.repo().await;
    let project = project(&world).await;
    let hook = root.join(".git/hooks/post-checkout");
    std::fs::write(&hook, "#!/bin/sh\necho ran > unexpected.txt\nexit 1\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let task = world.work.managed_task(project, None, None, "Managed", "first").await.unwrap();
    let place = task.path.unwrap();
    assert!(!place.join("unexpected.txt").exists());
    write(&place, "changes.txt", "a change");
    let tree = world.work.0.git.worktree(&place).await.unwrap();
    let snapshot = tree.managed_snapshot().await.unwrap();
    assert_eq!(snapshot.status.total, 1);
    let repository = tree.repository().managed().await.unwrap();
    let comparison = repository.compare(task.start_commit.unwrap(), snapshot.tree).await.unwrap();
    assert_eq!(comparison.files[0].path, "changes.txt");
    world.git(&root, &["config", "filter.untrusted.clean", "exit 1"]);
    assert!(tree.managed_snapshot().await.unwrap_err().has_code("managed-git-config"));
    // The configuration changed after obtaining this managed handle. An
    // allocation waiting for its turn must still refuse to use the filter.
    let turn = repository.exclusive("setup", std::time::Duration::from_secs(2)).await.unwrap();
    let target =
        git::Target::NewBranch { name: "untrusted".into(), start: task.start_commit.unwrap() };
    let attempt = repository.add_worktree(&turn, &world.path("untrusted"), target).await;
    assert!(matches!(attempt, Err(error) if error.has_code("managed-git-config")));
    drop(turn);
    let next = world.work.managed_task(project, None, None, "Untrusted", "next").await;
    assert!(next.unwrap_err().has_code("managed-git-config"));
    assert_eq!(world.worktrees(&root), 1);
}

#[tokio::test]
async fn managed_snapshots_do_not_borrow_filtered_content_from_an_ordinary_review() {
    let world = World::new().await;
    let (_, root) = world.repo().await;
    let project = project(&world).await;
    // The test's own global configuration, outside the user's HOME.
    world.git(&root, &["config", "--global", "filter.normal.clean", "echo filtered"]);
    write(&root, ".gitattributes", "*.sample filter=normal\n");
    world.commit(&root, "attributes.txt");
    let task = world.work.managed_task(project, None, None, "Managed", "first").await.unwrap();
    let place = task.path.unwrap();
    write(&place, "new.sample", "original\n");
    let tree = world.work.0.git.worktree(&place).await.unwrap();
    let ordinary = tree.local_snapshot().await.unwrap();
    let managed = tree.managed_snapshot().await.unwrap();
    assert_ne!(ordinary.tree, managed.tree);
    let repository = tree.repository().managed().await.unwrap();
    let diff = repository.compare(task.start_commit.unwrap(), managed.tree).await.unwrap();
    let file = diff.file("new.sample").unwrap();
    let git::FileDiff::Text(content) = repository.file_diff(file, 1024).await.unwrap() else {
        panic!("expected text")
    };
    assert_eq!(content.new.line(0), "original");
    assert_eq!(tree.local_snapshot().await.unwrap().tree, ordinary.tree);
}

#[tokio::test]
async fn submitted_versions_survive_a_staging_reset_restart_and_repository_prune() {
    let mut world = World::new().await;
    let (_, original) = world.repo().await;
    let project = project(&world).await;
    let task = world.work.managed_task(project, None, None, "Owner", "one").await.unwrap();
    let id = task.task.id;
    world.work.0.hooks().unwrap().conversations.settle(id).await.unwrap();
    let root = task.path.unwrap();
    write(&root, "dir/a/b/staged.txt", "old staged contents");
    world.git(&root, &["add", "dir/a/b/staged.txt"]);
    write(&root, "dir/c.txt", "new contents");
    let (base, snapshot) = world.work.managed_candidate(id).await.unwrap();
    assert_eq!(base, task.start_commit.unwrap());
    assert_eq!(world.work.managed_candidate(id).await.unwrap().1.tree, snapshot.tree);
    world.git(&root, &["restore", "--staged", "dir/a/b/staged.txt"]);
    write(&root, "dir/a/b/staged.txt", "later");
    write(&root, "dir/c.txt", "later");
    world.git(&original, &["prune", "--expire=now"]);
    world.restart().await;
    let reader = world.work.candidate_reader(id, snapshot.tree).await.unwrap();
    let repository = reader.repository();
    let diff = repository.compare(base, snapshot.tree).await.unwrap();
    for (path, expected) in
        [("dir/a/b/staged.txt", "old staged contents"), ("dir/c.txt", "new contents")]
    {
        let file = diff.file(path).unwrap();
        let git::FileDiff::Text(content) = repository.file_diff(file, 1024).await.unwrap() else {
            panic!("expected text")
        };
        assert_eq!(content.new.line(0), expected);
    }
    // The ordinary Git object lookup cannot read an unstaged private candidate.
    let ordinary = world.work.0.git.worktree(&root).await.unwrap();
    assert!(ordinary.repository().objects(&[snapshot.tree], 1024).await.unwrap()[0].is_none());
    drop(reader);
    world.finish(id).await;
    assert!(!world.work.0.data.join("inbox-candidates").join(id.get().to_string()).exists());
    assert!(world.work.candidate_reader(id, snapshot.tree).await.is_err());
    assert_eq!(std::fs::read_to_string(root.join("dir/c.txt")).unwrap(), "later");
}

#[tokio::test]
async fn retained_candidate_capacity_expires_the_oldest_version_and_closes_before_reuse() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let project = project(&world).await;
    let task = world.work.managed_task(project, None, None, "Owner", "one").await.unwrap();
    let id = task.task.id;
    let root = task.path.unwrap();
    let mut versions = Vec::new();
    for version in 0..9 {
        write(&root, "a.txt", &format!("version {version}"));
        versions.push(world.work.managed_candidate(id).await.unwrap().1.tree);
    }
    let expired = world.work.candidate_reader(id, versions[0]).await;
    assert!(matches!(expired, Err(error) if error.has_code("inbox-candidate-expired")));
    assert!(world.work.candidate_reader(id, versions[1]).await.is_ok());
    assert!(world.work.candidate_reader(id, versions[8]).await.is_ok());
    write(&root, "a.txt", "a change since the last submission");
    let later = world.work.current_managed_tree(id).await.unwrap();
    assert_ne!(later, versions[8]);
    assert!(world.work.candidate_reader(id, later).await.is_err());
    assert!(world.work.candidate_reader(id, versions[1]).await.is_ok());
    world.git(&root, &["restore", "a.txt"]);
    world.finish(id).await;
    let ordinary = world.task(repo, "ordinary").await;
    assert_eq!(world.root(ordinary.id).await, root);
    assert!(world.work.managed_candidate(ordinary.id).await.is_err());
    assert!(world.work.candidate_reader(ordinary.id, versions[8]).await.is_err());
}

#[tokio::test]
async fn substituted_git_link_cannot_capture_another_checkout_in_the_same_repository() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let project = project(&world).await;
    let task = world.work.managed_task(project, None, None, "Owner", "one").await.unwrap();
    let ordinary = world.task(repo, "ordinary").await;
    let other = world.root(ordinary.id).await;
    let marker = task.path.unwrap().join(".git");
    let original = std::fs::read(&marker).unwrap();
    std::fs::copy(other.join(".git"), &marker).unwrap();
    let result = world.work.managed_candidate(task.task.id).await;
    std::fs::write(&marker, original).unwrap();
    assert!(result.unwrap_err().has_code("broken-worktree"));
    assert!(world.work.managed_candidate(task.task.id).await.is_ok());
}

#[tokio::test]
async fn oversized_private_pack_is_refused_without_losing_the_previous_capture() {
    let world = World::new().await;
    world.repo().await;
    let project = project(&world).await;
    let task = world.work.managed_task(project, None, None, "Owner", "one").await.unwrap();
    let id = task.task.id;
    let root = task.path.unwrap();
    let (_, first) = world.work.managed_candidate(id).await.unwrap();
    // Incompressible test content keeps the pack above the byte limit.
    let mut bytes = vec![0_u8; 17 * 1024 * 1024];
    let mut x = 1_u32;
    for chunk in bytes.as_chunks_mut::<4>().0 {
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        *chunk = x.to_le_bytes();
    }
    std::fs::write(root.join("large.bin"), bytes).unwrap();
    let result =
        tokio::time::timeout(std::time::Duration::from_secs(30), world.work.managed_candidate(id))
            .await;
    assert!(
        result
            .expect("the pack producer stalled at the output limit")
            .unwrap_err()
            .has_code("inbox-candidate-limit")
    );
    assert!(world.work.candidate_reader(id, first.tree).await.is_ok());
    assert!(
        !world
            .work
            .0
            .data
            .join("inbox-candidates")
            .join(id.get().to_string())
            .join("pending")
            .exists()
    );
}

#[tokio::test]
async fn unexpected_cache_entry_is_preserved_and_prevents_checkout_release_until_fixed() {
    let world = World::new().await;
    world.repo().await;
    let project = project(&world).await;
    let task = world.work.managed_task(project, None, None, "Owner", "one").await.unwrap();
    let id = task.task.id;
    let file = world.work.0.data.join("inbox-candidates");
    std::fs::write(&file, "keep").unwrap();
    let result = world.work.managed_candidate(id).await;
    assert!(result.unwrap_err().has_code("inbox-candidate-store"));
    world.work.finish_task(id, crate::Consent::default()).await.unwrap();
    assert!(world.failed(id).await.close_failed);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "keep");
    std::fs::remove_file(file).unwrap();
    world.work.retry_task(id, crate::Retry::default()).await.unwrap();
    world.ready(id).await;
    world.finish(id).await;
}
