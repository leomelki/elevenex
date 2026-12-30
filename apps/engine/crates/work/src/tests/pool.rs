use super::world::{World, write};
use crate::{Consent, PoolState};

#[tokio::test]
async fn the_checkout_with_the_fewest_differences_is_taken_first() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    // One free checkout on an old commit, one on a recent one.
    let old = world.task(repo, "Old").await;
    for number in 0..12 {
        world.commit(&root, &format!("many/{number}.txt"));
    }
    let recent = world.task(repo, "Recent").await;
    world.commit(&root, "last.txt");
    let (old_folder, recent_folder) = (world.root(old.id).await, world.root(recent.id).await);
    // The nearest one was also used longest ago.
    world.finish(recent.id).await;
    world.finish(old.id).await;
    let next = world.task(repo, "Next").await;
    assert_eq!(world.root(next.id).await, recent_folder);
    assert!(recent_folder.join("last.txt").exists());
    let after = world.task(repo, "After").await;
    assert_eq!(world.root(after.id).await, old_folder);
    assert_eq!(world.git(&old_folder, &["status", "--porcelain"]), "");
}

#[tokio::test]
async fn what_somebody_uses_by_hand_is_not_free() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let mut folders = Vec::new();
    let mut tasks = Vec::new();
    for name in ["edited", "committed", "switched", "clean"] {
        let task = world.task(repo, name).await;
        folders.push(world.root(task.id).await);
        tasks.push(task.id);
    }
    for id in tasks {
        world.finish(id).await;
    }
    write(&folders[0], "a.txt", "edited in a terminal");
    let lost = world.commit(&folders[1], "without a branch.txt");
    world.git(&folders[2], &["checkout", "--quiet", "-b", "by-hand"]);

    let pool = world.work.pool(repo).await.unwrap();
    let states: Vec<_> = pool.entries.iter().map(|entry| entry.state).collect();
    // Edits only show when somebody looks into the folder.
    assert_eq!(states, [PoolState::Free, PoolState::Used, PoolState::Used, PoolState::Free]);

    for name in ["one", "two"] {
        let task = world.task(repo, name).await;
        let folder = world.root(task.id).await;
        assert!(!folders[..3].contains(&folder), "{folder:?}");
    }
    assert_eq!(world.worktrees(&root), 5);
    assert_eq!(std::fs::read_to_string(folders[0].join("a.txt")).unwrap(), "edited in a terminal");
    assert_eq!(world.git(&folders[1], &["rev-parse", "HEAD"]), lost);
    assert_eq!(world.branch(&folders[2]), "by-hand");

    // Nor are they deleted without looking.
    let remove = |at: usize| world.work.remove_checkout(repo, pool.entries[at].id);
    assert!(remove(0).await.unwrap_err().has_code("local-changes"));
    remove(1).await.unwrap();
    remove(2).await.unwrap();
    assert!(!folders[1].exists() && !folders[2].exists());
    assert!(remove(3).await.unwrap_err().has_code("workspace-in-use"));
    world.git(&root, &["rev-parse", "by-hand"]);
    world.git(&root, &["reflog", "expire", "--expire=now", "--all"]);
    world.git(&root, &["gc", "--quiet", "--prune=now"]);
    world.git(&root, &["cat-file", "-e", &lost]);
}

#[tokio::test]
async fn deleted_free_checkouts_are_forgotten() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let task = world.task(repo, "First").await;
    let folder = world.root(task.id).await;
    world.finish(task.id).await;
    std::fs::remove_dir_all(&folder).unwrap();
    assert_eq!(world.work.pool(repo).await.unwrap().entries[0].state, PoolState::Missing);
    let next = world.task(repo, "Second").await;
    assert_eq!(world.root(next.id).await, folder, "the name is free again");
    assert_eq!(world.worktrees(&root), 1);
}

#[tokio::test]
async fn a_folder_with_the_same_name_is_in_nobodys_way() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let mine = world.path(".worktrees").join("repo").join("repo-1");
    write(&mine, "notes.txt", "mine");
    let task = world.task(repo, "Task").await;
    assert_eq!(world.root(task.id).await, mine.with_file_name("repo-2"));
    assert_eq!(std::fs::read_to_string(mine.join("notes.txt")).unwrap(), "mine");
}

#[tokio::test]
async fn an_open_file_does_not_stop_the_next_task() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let first = world.task(repo, "First").await;
    let folder = world.root(first.id).await;
    write(&folder, "a.txt", "changed");
    world.git(&folder, &["commit", "--quiet", "-am", "changed"]);
    // On Windows Git cannot replace a file that a program has open like this.
    let mut open = std::fs::File::options();
    #[cfg(windows)]
    std::os::windows::fs::OpenOptionsExt::share_mode(&mut open, 1);
    let open = open.read(true).open(folder.join("a.txt")).unwrap();
    world.work.finish_task(first.id, Consent::default()).await.unwrap();
    world.settled(first.id).await;
    let second = world.task(repo, "Second").await;
    let place = world.root(second.id).await;
    assert_eq!(std::fs::read_to_string(place.join("a.txt")).unwrap(), "one\ntwo\n");
    assert_eq!(world.git(&place, &["status", "--porcelain"]), "");
    drop(open);
}
