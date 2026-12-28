use super::world::{World, new_task, write};
use crate::{Appearance, Hue, NewProject, ProjectChange, ProjectDetail, Source, State};
use base::Result;
use std::path::Path;

fn source(path: &Path) -> Source {
    Source { path: path.to_str().unwrap().to_owned(), ..Source::default() }
}

impl World {
    async fn create(&self, name: &str, sources: Vec<Source>) -> Result<ProjectDetail> {
        let appearance = Appearance { hue: Some(Hue::Plum), ..Appearance::default() };
        self.work.create_project(NewProject { name: name.into(), appearance, sources }).await
    }
}

#[tokio::test]
async fn a_project_is_made_from_folders_new_repositories_and_clones() {
    let world = World::new().await;
    let existing = world.folder("existing");
    let plain = world.path("plain");
    write(&plain, "notes.txt", "not committed");
    let clone = world.path("code").join("cloned");
    let sources = vec![
        source(&existing),
        Source { initialize: true, ..source(&plain) },
        Source { clone: Some(existing.to_str().unwrap().into()), ..source(&clone) },
    ];
    assert!(world.work.is_project_name_free("Three").await.unwrap());
    let made = world.create("Three", sources).await.unwrap();
    let names: Vec<_> = made.repositories.items.iter().map(|repo| repo.name.as_str()).collect();
    assert_eq!(names, ["existing", "plain", "cloned"]);
    assert_eq!(made.project.appearance.hue, Some(Hue::Plum));
    assert!(clone.join("a.txt").exists());
    // The files are the person's to commit, but tasks can start.
    assert_eq!(world.git(&plain, &["status", "--porcelain"]), "?? notes.txt");
    world.task(made.repositories.items[1].id, "Works").await;

    assert!(!world.work.is_project_name_free("THREE").await.unwrap());
    let taken = world.create("three", vec![source(&existing)]).await.unwrap_err();
    assert!(taken.has_code("name-taken"));
}

#[tokio::test]
async fn losing_the_reply_to_a_project_save_keeps_its_clone() {
    interrupted_project_save(false).await;
}

#[tokio::test]
async fn a_failed_project_save_does_not_remove_local_commits_in_the_clone() {
    interrupted_project_save(true).await;
}

async fn interrupted_project_save(name_taken: bool) {
    let world = World::new().await;
    let origin = world.folder("existing");
    let folder = world.path("cloned");
    let source = Source { clone: Some(origin.to_str().unwrap().into()), ..source(&folder) };
    // Let cloning finish but hold back the database commit until the caller
    // has left. The already queued save must own the clone until it settles.
    let (release, wait) = std::sync::mpsc::channel();
    let (started, ready) = tokio::sync::oneshot::channel();
    let store = world.store.clone();
    let writer = tokio::spawn(async move {
        store
            .write(move |db| {
                started.send(()).unwrap();
                wait.recv_timeout(super::world::SOON).unwrap();
                if name_taken {
                    db.execute("INSERT INTO project (name, created_at, updated_at) VALUES ('Lost reply', 0, 0)", [])?;
                }
                Ok(())
            })
            .await
            .unwrap();
    });
    ready.await.unwrap();
    let save = world.create("Lost reply", vec![source]);
    let cloned = async {
        while !folder.join("a.txt").is_file() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    };
    tokio::select! {
        result = save => panic!("{result:?}"),
        result = tokio::time::timeout(super::world::SOON, cloned) => result.unwrap(),
    }
    if name_taken {
        world.commit(&folder, "local.txt");
    }
    release.send(()).unwrap();
    writer.await.unwrap();
    world.store.write(|_| Ok(())).await.unwrap();
    assert_eq!(world.count("SELECT count(*) FROM repo").await, i64::from(!name_taken));
    assert!(world.work.close(super::world::SOON).await);
    assert!(folder.join("a.txt").is_file());
    if name_taken {
        assert!(folder.join("local.txt").is_file());
    }
}

#[tokio::test]
async fn a_project_that_fails_leaves_nothing_behind() {
    let world = World::new().await;
    let existing = world.folder("existing");
    let plain = world.path("plain");
    write(&plain, "notes.txt", "mine");
    let (good, bad) = (world.path("good"), world.path("bad"));
    let from =
        |url: &Path, to: &Path| Source { clone: Some(url.to_str().unwrap().into()), ..source(to) };
    let failed = world
        .create(
            "Broken",
            vec![
                Source { initialize: true, ..source(&plain) },
                from(&existing, &good),
                from(&world.path("nowhere"), &bad),
            ],
        )
        .await;
    failed.unwrap_err();
    // The clone that worked is removed in the background.
    for _ in 0..400 {
        if !good.exists() && !bad.exists() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let left = |path: &Path| {
        let entries = std::fs::read_dir(path).into_iter().flatten().flatten();
        entries.map(|entry| entry.path()).collect::<Vec<_>>()
    };
    assert!(!good.exists() && !bad.exists(), "{:?} {:?}", left(&good), left(&bad));
    assert_eq!(std::fs::read_dir(&plain).unwrap().count(), 1, "nothing was initialized");
    assert_eq!(world.count("SELECT count(*) FROM project").await, 0);

    // Each mistake is found before anything is done.
    let refused = async |sources| {
        let error = world.create("Broken", sources).await.unwrap_err();
        error.code_str().unwrap().to_owned()
    };
    let inside = source(&existing.join("dir"));
    assert_eq!(refused(vec![from(&existing, &good), inside]).await, "not-repository-top");
    assert_eq!(refused(vec![source(&plain)]).await, "not-a-repository");
    assert_eq!(refused(vec![source(&world.path("gone"))]).await, "missing-directory");
    assert_eq!(refused(vec![from(&existing, &plain)]).await, "path-exists");
    assert_eq!(refused(vec![source(Path::new("relative"))]).await, "invalid-path");
    assert_eq!(refused(vec![]).await, "invalid-repositories");
    let twice = vec![source(&existing), source(&existing.join("dir").join(".."))];
    assert_eq!(refused(twice).await, "duplicate-path");
    assert!(!good.exists() && existing.join("a.txt").exists());
}

#[tokio::test]
async fn projects_are_changed_paged_and_put_away() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let id = world.work.task_facts(world.task(repo, "Task").await.id).await.unwrap().task;
    let (project, task) = (id.project_id, id.id);
    let change = ProjectChange {
        name: Some("Renamed".into()),
        instructions: Some("Use tabs.".into()),
        appearance: None,
    };
    let changed = world.work.update_project(project, change).await.unwrap();
    assert_eq!(changed.project.agent_instructions.as_deref(), Some("Use tabs."));
    assert_eq!(world.place(task).await.instructions.as_deref(), Some("Use tabs."));
    let removed = ProjectChange { instructions: Some(" ".into()), ..ProjectChange::default() };
    let changed = world.work.update_project(project, removed).await.unwrap();
    assert_eq!(
        (changed.project.name.as_str(), changed.project.agent_instructions),
        ("Renamed", None)
    );

    let second = world.folder("second");
    let added = world.work.add_repository(project, source(&second)).await.unwrap();
    assert_eq!(added.repositories.items.len(), 2);
    let again = world.work.add_repository(project, source(&second)).await.unwrap_err();
    assert!(again.has_code("repository-linked"));
    let managed = world.root(task).await;
    let ours = world.create("Odd", vec![source(&managed)]).await.unwrap_err();
    assert!(ours.has_code("managed-checkout"));

    world.create("Other", vec![source(&root)]).await.unwrap();
    let page = world.work.projects(false, 1, None).await.unwrap();
    assert_eq!((page.items.len(), page.items[0].name.as_str()), (1, "Renamed"));
    let next = world.work.projects(false, 1, page.next_cursor.as_deref()).await.unwrap();
    assert_eq!((next.items[0].name.as_str(), next.next_cursor), ("Other", None));

    // Archived: hidden, stopped and read-only, but not closed.
    world.play.run(task, 1);
    world.work.archive_project(project).await.unwrap();
    assert!(world.play.stopped.lock().contains(&task));
    assert_eq!(world.work.projects(true, 10, None).await.unwrap().items.len(), 1);
    assert!(world.work.checkout(task).await.unwrap_err().has_code("project-archived"));
    let refused = world.work.create_task(new_task(repo, "x")).await.unwrap_err();
    assert!(refused.has_code("project-archived"));
    world.work.restore_project(project).await.unwrap();
    assert!(!world.play.stopped.lock().contains(&task));
    assert_eq!(world.root(task).await, managed);

    // What does not stop is not hidden.
    *world.play.stuck.lock() = true;
    let kept = world.work.archive_project(project).await.unwrap_err();
    assert!(kept.has_code("project-cleanup-failed"));
    world.place(task).await;
}

#[tokio::test]
async fn deleting_a_project_closes_its_tasks_and_deletes_no_files() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let clean = world.task(repo, "Clean").await;
    let dirty = world.task(repo, "Dirty").await;
    let folder = world.root(dirty.id).await;
    write(&folder, "a.txt", "unsaved");
    world.play.run(clean.id, 1);
    assert!(world.work.remove_repository(repo).await.unwrap_err().has_code("active-tasks"));

    *world.play.stuck.lock() = true;
    let project = clean.project_id;
    let failed = world.work.delete_project(project).await.unwrap_err();
    assert!(failed.has_code("project-cleanup-failed"), "{failed:?}");
    assert_eq!(world.settled(clean.id).await.state, State::Failed);
    *world.play.stuck.lock() = false;
    world.work.delete_project(project).await.unwrap();
    assert!(world.work.project(project).await.unwrap_err().has_code("missing-project"));
    assert_eq!(world.count("SELECT count(*) FROM task").await, 0);
    assert!(root.join("a.txt").exists());
    assert_eq!(std::fs::read_to_string(folder.join("a.txt")).unwrap(), "unsaved");

    // Linked again, the clean checkout is used and the edited one is not.
    let repo = world.link("again", &root).await;
    let next = world.task(repo, "Next").await;
    assert_ne!(world.root(next.id).await, folder);
    let after = world.task(repo, "After").await;
    assert_ne!(world.root(after.id).await, folder);
}
