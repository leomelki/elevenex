use super::world::{World, new_task};
use crate::{NewTask, Stage, TaskQuery};
use base::{RepoId, TaskId, Topic};
use std::time::{Duration, Instant};
use store::params;

fn open(limit: usize) -> TaskQuery {
    TaskQuery { limit, ..TaskQuery::default() }
}

impl World {
    async fn names(&self, query: TaskQuery) -> (Vec<String>, Option<String>) {
        let page = self.work.tasks(query).await.unwrap();
        (page.items.into_iter().map(|task| task.name).collect(), page.next_cursor)
    }
    /// Rows only, as many as it takes.
    async fn fill(&self, repo: RepoId, count: i64, finished: bool) {
        let write = self.store.write(move |db| {
            let mut insert = db.prepare(
                "INSERT INTO task (repo_id, name, branch, state, setup, position, created_at,
                                   updated_at, finished_at, start_commit)
                 VALUES (?1, 'Task ' || ?2, 'branch-' || ?2, ?3,
                         '{\"start\":{\"branch\":\"refs/heads/x\"}}', ?2, 0, 0, ?4, NULL)",
            )?;
            for n in 1..=count {
                let state = if finished { "finished" } else { "failed" };
                insert.execute(params![repo.get(), n, state, finished.then_some(n * 10)])?;
            }
            Ok(())
        });
        write.await.unwrap();
    }
}

#[tokio::test]
async fn new_tasks_come_first_and_people_reorder_them() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let other = world.link("other", &root).await;
    let mut ids = Vec::new();
    for name in ["a", "b", "c"] {
        ids.push(world.work.create_task(new_task(repo, name)).await.unwrap().id);
    }
    world.work.create_task(new_task(other, "elsewhere")).await.unwrap();
    let project = world.work.task(ids[0]).await.unwrap().project_id;
    let query = || TaskQuery { project: Some(project), ..open(10) };
    assert_eq!(world.names(query()).await.0, ["c", "b", "a"]);

    world.work.move_task(ids[0], Some(ids[2])).await.unwrap();
    assert_eq!(world.names(query()).await.0, ["a", "c", "b"]);
    world.work.move_task(ids[2], None).await.unwrap();
    assert_eq!(world.names(query()).await.0, ["a", "b", "c"]);
    // Halving runs out of numbers after about fifty times. Nobody notices.
    for turn in 0..130 {
        let (moved, before) = if turn % 2 == 0 { (ids[2], ids[1]) } else { (ids[1], ids[2]) };
        world.work.move_task(moved, Some(before)).await.unwrap();
    }
    assert_eq!(world.names(query()).await.0, ["a", "b", "c"]);

    // Pages end at a task, wherever that is by then.
    let (first, cursor) = world.names(TaskQuery { limit: 1, ..query() }).await;
    assert_eq!(first, ["a"]);
    let next = TaskQuery { cursor, ..query() };
    assert_eq!(world.names(next).await, (vec!["b".to_owned(), "c".to_owned()], None));
    let from = TaskQuery { from: Some(ids[1]), ..query() };
    assert_eq!(world.names(from).await.0, ["b", "c"]);
    let unknown = TaskQuery { cursor: Some("999".into()), ..query() };
    assert!(world.work.tasks(unknown).await.unwrap_err().has_code("stale-cursor"));
    let stranger = world.names(open(10)).await.0;
    assert_eq!(stranger.len(), 4);
}

#[tokio::test]
async fn thousands_of_closed_tasks_are_paged_quickly() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let other = world.link("other", &root).await;
    world.fill(repo, 5000, true).await;
    world.fill(other, 300, false).await;
    let started = Instant::now();
    let (mut seen, mut cursor, mut pages) = (Vec::new(), None, 0u32);
    loop {
        let query = TaskQuery { finished: true, cursor, ..open(100) };
        let (names, next) = world.names(query).await;
        seen.extend(names);
        pages += 1;
        cursor = next;
        if cursor.is_none() {
            break;
        }
    }
    let page = started.elapsed() / pages;
    assert_eq!((seen.len(), pages), (5000, 50));
    assert_eq!((seen[0].as_str(), seen[4999].as_str()), ("Task 5000", "Task 1"));
    seen.dedup();
    assert_eq!(seen.len(), 5000);

    let started = Instant::now();
    let found = world.work.search_tasks("TASK 42", None, true).await.unwrap();
    let search = started.elapsed();
    assert_eq!(found.len(), 24);
    assert_eq!(found[0].name, "Task 42", "the exact name first, newer ones after it");
    assert_eq!(found[1].name, "Task 4299");
    println!("a page of 100: {page:?}, a search: {search:?}");
    // Generous: other tests run at the same time, unoptimized.
    assert!(page < Duration::from_millis(100) && search < Duration::from_millis(500));

    let by_branch = world.work.search_tasks("task branch-77", None, false).await.unwrap();
    assert_eq!(by_branch.len(), 1);
    assert!(world.work.search_tasks("  ", None, false).await.unwrap().is_empty());
}

#[tokio::test]
async fn small_edits_are_announced_to_those_who_show_them() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let new = NewTask { draft: "first thought".into(), ..new_task(repo, "Name") };
    let id = world.work.create_task(new).await.unwrap().id;
    world.ready(id).await;
    let mut feed = world.bus.subscribe();
    let renamed = world.work.rename_task(id, "  Better name ").await.unwrap();
    assert_eq!(renamed.name, "Better name");
    assert_eq!(feed.next().await.unwrap().topic, Topic::Task(id));
    let waiting = world.work.set_stage(id, Stage::Waiting).await.unwrap();
    assert_eq!(waiting.stage, Stage::Waiting);
    assert_eq!(world.work.draft(id).await.unwrap(), "first thought");
    world.work.save_draft(id, "second\nthought").await.unwrap();
    assert_eq!(world.work.draft(id).await.unwrap(), "second\nthought");
    assert!(world.work.rename_task(id, " ").await.is_err());
    world.finish(id).await;
    assert!(world.work.rename_task(id, "x").await.unwrap_err().has_code("task-closed"));
    let missing = world.work.task(TaskId::from_row(99)).await.unwrap_err();
    assert!(missing.has_code("missing-task"));
}
