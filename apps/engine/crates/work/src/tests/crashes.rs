//! The engine ends at every point where it could matter, and starts again with
//! nothing but the disk and the database.

use super::world::{World, new_task, write};
use crate::{Consent, Recovery, Retry, StartWith, State, Step};
use std::path::PathBuf;

async fn reserved_path(world: &World) -> PathBuf {
    let read = world.store.read(|db| {
        let sql = "SELECT w.path FROM worktree w JOIN task t ON t.worktree_id = w.id
                   WHERE t.state = 'preparing'";
        Ok(db.query_row(sql, [], |row| row.get::<_, String>(0))?)
    });
    read.await.unwrap().into()
}

#[tokio::test]
async fn preparing_goes_on_after_a_crash_anywhere() {
    // With and without a free checkout to take.
    for (points, reuse) in [
        (&["", "planned", "reserved", "built", "arrived", "settled"][..], false),
        (&["reserved", "switched", "arrived"][..], true),
    ] {
        let mut world = World::new().await;
        let (repo, root) = world.repo().await;
        for (number, point) in points.iter().enumerate() {
            if reuse && number == 0 {
                let first = world.task(repo, "Before").await;
                world.finish(first.id).await;
            }
            let title = format!("{point} {number}");
            world.stop_at(point);
            let task = world.work.create_task(new_task(repo, &title)).await.unwrap();
            if !point.is_empty() {
                world.reached().await;
            }
            world.restart().await;
            let ready = world.ready(task.id).await;
            let place = world.place(task.id).await;
            assert_eq!(world.branch(&place.path), task.branch_name, "{title}");
            assert_eq!(ready.branch_name, task.branch_name, "{title}");
            assert_eq!(world.git(&place.path, &["status", "--porcelain"]), "", "{title}");
            assert!(place.path.join("dir/c.txt").exists());
            // Nothing was done twice or left over.
            let conversations = "SELECT count(*) - count(DISTINCT task_id) FROM session";
            assert_eq!(world.count(conversations).await, 0, "{title}");
            let rows = world.count("SELECT count(*) FROM worktree").await;
            assert_eq!(i64::try_from(world.worktrees(&root)).unwrap(), rows, "{title}");
            assert_eq!(rows, if reuse { 1 } else { 1 + i64::try_from(number).unwrap() });
            if reuse {
                world.finish(task.id).await;
            }
        }
    }
}

#[tokio::test]
async fn reserving_a_name_does_not_give_ownership_of_what_appears_there() {
    let mut world = World::new().await;
    let (repo, _) = world.repo().await;
    world.stop_at("reserved");
    let task = world.work.create_task(new_task(repo, "New")).await.unwrap();
    world.reached().await;
    let path = reserved_path(&world).await;
    world.die().await;
    write(&path, "notes", "mine");
    world.start_again();
    world.ready(task.id).await;
    assert_eq!(std::fs::read_to_string(path.join("notes")).unwrap(), "mine");
    assert_ne!(world.root(task.id).await, path);
}

#[tokio::test]
async fn a_checkout_git_did_not_finish_is_made_again() {
    let mut world = World::new().await;
    let (repo, root) = world.repo().await;
    world.stop_at("reserved");
    let task = world.work.create_task(new_task(repo, "Killed")).await.unwrap();
    world.reached().await;
    let path = reserved_path(&world).await;
    world.die().await;
    // What is left when Git is killed while it writes the files: they are not
    // all there, and the registration is locked so that nothing removes it.
    let at = path.to_str().unwrap();
    world.git(&root, &["worktree", "add", "--quiet", "--no-track", "-b", "killed", at]);
    let registration = root.join(".git/worktrees").join(path.file_name().unwrap());
    std::fs::write(registration.join("locked"), "initializing").unwrap();
    std::fs::remove_file(registration.join("index")).unwrap();
    std::fs::remove_file(path.join("a.txt")).unwrap();
    write(&path, "notes", "saved while the engine was down");

    world.restart().await;
    world.ready(task.id).await;
    let folder = world.root(task.id).await;
    assert_eq!(folder, path);
    assert_eq!(world.git(&folder, &["status", "--porcelain"]), "");
    assert_eq!(world.branch(&folder), "killed");
    assert_eq!(world.worktrees(&root), 1);
    let preserved = std::fs::read_dir(folder.parent().unwrap())
        .unwrap()
        .flatten()
        .map(|entry| entry.path())
        .find(|at| at.join("notes").exists())
        .unwrap();
    assert!(!preserved.join(".git").exists());
    assert_eq!(
        std::fs::read_to_string(preserved.join("notes")).unwrap(),
        "saved while the engine was down"
    );
}

#[tokio::test]
async fn recovery_keeps_edits_even_when_their_timestamps_predate_reservation() {
    let mut world = World::new().await;
    let (repo, _) = world.repo().await;
    let old = world.task(repo, "First").await;
    world.finish(old.id).await;
    world.stop_at("switched");
    let task = world.work.create_task(new_task(repo, "Second")).await.unwrap();
    world.reached().await;
    let path = reserved_path(&world).await;
    world.die().await;
    // Restoring a backup keeps the original modification times.
    write(&path, "notes.txt", "precious");
    let notes = path.join("notes.txt");
    std::fs::File::options()
        .write(true)
        .open(&notes)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH)
        .unwrap();
    world.restart().await;
    let recovered = world.settled(task.id).await;
    assert_eq!(std::fs::read_to_string(&notes).unwrap(), "precious");
    assert_eq!(recovered.state, State::Failed);
    assert!(recovered.setup_issue.unwrap().can_use_snapshot);
    let retry = Retry { recovery: Some(Recovery::Snapshot), start: None };
    world.work.retry_task(task.id, retry).await.unwrap();
    world.ready(task.id).await;
    let separate = world.root(task.id).await;
    assert_ne!(separate, path);
    assert_eq!(world.branch(&separate), "");
    assert!(!separate.join("notes.txt").exists());
    assert_eq!(world.branch(&path), "second");
    assert_eq!(std::fs::read_to_string(notes).unwrap(), "precious");
}

#[tokio::test]
async fn a_checkout_half_way_between_two_tasks_is_left_alone() {
    let mut world = World::new().await;
    let (repo, _) = world.repo().await;
    let first = world.task(repo, "First").await;
    world.finish(first.id).await;
    world.stop_at("reserved");
    let task = world.work.create_task(new_task(repo, "Second")).await.unwrap();
    world.reached().await;
    let path = reserved_path(&world).await;
    // Files Git had already replaced, or somebody's edits. Nobody can tell.
    write(&path, "a.txt", "not what the commit has");
    world.restart().await;
    world.ready(task.id).await;
    let folder = world.root(task.id).await;
    assert_ne!(folder, path);
    assert_eq!(world.git(&folder, &["status", "--porcelain"]), "");
    assert_eq!(std::fs::read_to_string(path.join("a.txt")).unwrap(), "not what the commit has");
    // Nor does anybody get it later.
    let third = world.task(repo, "Third").await;
    assert_ne!(world.root(third.id).await, path);
}

#[tokio::test]
async fn closing_goes_on_after_a_crash_anywhere() {
    let mut world = World::new().await;
    let (repo, root) = world.repo().await;
    for point in ["stopped", "recorded", "released"] {
        for dirty in [false, true] {
            let title = format!("{point} {dirty}");
            let task = world.task(repo, &title).await;
            let folder = world.root(task.id).await;
            let last = world.commit(&folder, &format!("{title}.txt"));
            if dirty {
                write(&folder, "a.txt", &title);
            }
            world.stop_at(point);
            world.work.finish_task(task.id, Consent::default()).await.unwrap();
            world.reached().await;
            assert_eq!(world.work.task(task.id).await.unwrap().state, State::Finishing);
            world.restart().await;

            let closed = world.settled(task.id).await;
            assert_eq!(closed.state, State::Finished, "{title}");
            assert_eq!(closed.branch_name, task.branch_name, "{title}");
            assert_eq!(closed.kept_workspace.is_some(), dirty, "{title}");
            let facts = world.work.task_facts(task.id).await.unwrap();
            assert_eq!(facts.final_commit.unwrap().to_string(), last, "{title}");
            assert_eq!(world.branch(&folder).is_empty(), !dirty, "{title}");
            assert_eq!(world.git(&root, &["rev-parse", &task.branch_name]), last);

            world.work.reopen_task(task.id).await.unwrap();
            world.ready(task.id).await;
            let again = world.root(task.id).await;
            assert_eq!(world.git(&again, &["rev-parse", "HEAD"]), last);
            let text = std::fs::read_to_string(again.join("a.txt")).unwrap();
            assert_eq!(text == title, dirty, "{title}");
        }
    }
}

#[tokio::test]
async fn starting_does_not_wait_for_what_was_unfinished() {
    let mut world = World::new().await;
    let (repo, _, _) = world.cloned().await;
    world.stop_at("planned");
    let task = world.work.create_task(new_task(repo, "Slow")).await.unwrap();
    world.reached().await;
    world.die().await;
    // Another task holds the repository.
    let repository = world.work.repository_of(repo).await.unwrap();
    let turn = repository.exclusive("a very long checkout", super::world::SOON).await.unwrap();
    world.start_again();
    assert_eq!(world.work.task(task.id).await.unwrap().state, State::Preparing);
    let mut feed = world.bus.subscribe();
    while world.work.task(task.id).await.unwrap().setup_step != Some(Step::Waiting) {
        feed.next().await;
    }
    drop(turn);
    world.ready(task.id).await;
    // A snapshot of the same repository was not held up either.
    let look = world.on(repo, "Look", StartWith::Snapshot("main".into())).await;
    assert_eq!(look.state, State::Ready);
}

/// Not at chosen points, but wherever it happens to be.
#[tokio::test]
async fn a_busy_engine_that_keeps_dying_loses_nothing() {
    let mut world = World::new().await;
    let (repo, root) = world.repo().await;
    let mut open = Vec::new();
    let mut closed = Vec::new();
    for (round, delay) in [0, 30, 70, 120, 180, 260, 350].into_iter().enumerate() {
        for n in 0..2 {
            let new = new_task(repo, &format!("Round {round} {n}"));
            open.push(world.work.create_task(new).await.unwrap().id);
        }
        if round > 1 {
            // Perhaps still being prepared.
            let id = open.remove(0);
            world.work.finish_task(id, Consent::default()).await.unwrap();
            closed.push(id);
        }
        if round % 3 == 2 {
            let id = closed.remove(0);
            // Refused while it is still closing; then it stays closed.
            let again = world.work.reopen_task(id).await.unwrap();
            if again.state == State::Preparing { open.push(id) } else { closed.push(id) }
        }
        tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        world.restart().await;
    }
    let mut folders = Vec::new();
    for id in &open {
        let task = world.ready(*id).await;
        let folder = world.root(*id).await;
        assert_eq!(world.branch(&folder), task.branch_name);
        assert_eq!(world.git(&folder, &["status", "--porcelain"]), "");
        folders.push(folder);
    }
    for id in &closed {
        let task = world.settled(*id).await;
        assert_eq!((task.state, task.kept_workspace), (State::Finished, None));
    }
    folders.sort();
    folders.dedup();
    assert_eq!(folders.len(), open.len(), "every task has a folder of its own");
    assert_eq!(world.count("SELECT count(*) FROM worktree WHERE building = 1").await, 0);
    let rows = world.count("SELECT count(*) FROM worktree").await;
    assert_eq!(i64::try_from(world.worktrees(&root)).unwrap(), rows);
    let twice = "SELECT count(*) - count(DISTINCT task_id) FROM session";
    assert_eq!(world.count(twice).await, 0);
}
