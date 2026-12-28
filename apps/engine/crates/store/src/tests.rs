use super::*;
use base::Error;

async fn open() -> (tempfile::TempDir, Store) {
    let dir = testkit::folder().unwrap();
    let store = Store::open(&dir.path().join("nested/engine.db")).await.unwrap();
    (dir, store)
}

fn add_project(db: &Transaction<'_>, name: &str) -> Outcome<i64> {
    db.execute("INSERT INTO project (name, created_at, updated_at) VALUES (?1, 0, 0)", [name])?;
    Ok(db.last_insert_rowid())
}

async fn count(store: &Store) -> i64 {
    store
        .read(|db| Ok(db.query_row("SELECT count(*) FROM project", [], |row| row.get(0))?))
        .await
        .unwrap()
}

#[tokio::test]
async fn reopening_keeps_data_and_does_not_migrate_twice() {
    let (dir, store) = open().await;
    store.write(|db| add_project(db, "one")).await.unwrap();
    store.close().await;
    assert_eq!(store.write(|db| add_project(db, "x")).await.unwrap_err().kind(), Kind::Unavailable);
    let store = Store::open(&dir.path().join("nested/engine.db")).await.unwrap();
    assert_eq!(count(&store).await, 1);
}

#[tokio::test]
async fn data_from_a_newer_version_is_refused_untouched() {
    let (dir, store) = open().await;
    let path = dir.path().join("nested/engine.db");
    store.close().await;
    Connection::open(&path).unwrap().pragma_update(None, "user_version", 999).unwrap();
    assert!(Store::open(&path).await.err().unwrap().has_code("newer-data"));
}

#[tokio::test]
async fn a_failed_or_panicking_write_undoes_only_itself() {
    let (_dir, store) = open().await;
    let writes = (0..40).map(|n| {
        let store = store.clone();
        tokio::spawn(async move {
            store
                .write(move |db| {
                    add_project(db, &format!("p{n}"))?;
                    match n % 4 {
                        1 => Err(Error::conflict("no").into()),
                        2 => panic!("expected by the test"),
                        _ => Ok(n),
                    }
                })
                .await
        })
    });
    let mut kept = 0;
    for (n, write) in writes.collect::<Vec<_>>().into_iter().enumerate() {
        let outcome = write.await.unwrap();
        assert_eq!(outcome.is_ok(), matches!(n % 4, 0 | 3));
        kept += i64::from(outcome.is_ok());
    }
    assert_eq!(count(&store).await, kept);
}

#[tokio::test]
async fn a_rollback_of_the_whole_transaction_cannot_commit_later_failed_jobs() {
    let (_dir, store) = open().await;
    let (release, wait) = std::sync::mpsc::channel();
    let (started, ready) = tokio::sync::oneshot::channel();
    let holding = store.write(move |_| {
        started.send(()).unwrap();
        wait.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        Ok(())
    });
    tokio::pin!(holding);
    futures_poll_once(holding.as_mut()).await;
    ready.await.unwrap();
    // Both writes now enter the next batch. A constraint can roll back all
    // savepoints, just as a disk error can.
    let abort = store.write(|db| {
        add_project(db, "duplicate")?;
        db.execute_batch("INSERT OR ROLLBACK INTO project (name, created_at, updated_at) VALUES ('duplicate', 0, 0)")?;
        Ok(())
    });
    let later = store.write(|db| add_project(db, "later"));
    tokio::pin!(abort, later);
    futures_poll_once(abort.as_mut()).await;
    futures_poll_once(later.as_mut()).await;
    release.send(()).unwrap();
    holding.await.unwrap();
    assert!(abort.await.is_err());
    let saved = later.await.is_ok();
    assert_eq!(count(&store).await, i64::from(saved));
}

#[tokio::test]
async fn cancelled_reads_still_count_while_their_queries_run() {
    let (_dir, store) = open().await;
    let (started, mut ready) = tokio::sync::mpsc::unbounded_channel();
    let mut releases = Vec::new();
    for _ in 0..4 {
        let (release, wait) = std::sync::mpsc::channel::<()>();
        releases.push(release);
        let started = started.clone();
        let read = store.read(move |_| {
            started.send(()).unwrap();
            let _ = wait.recv_timeout(std::time::Duration::from_secs(5));
            Ok(())
        });
        tokio::pin!(read);
        futures_poll_once(read.as_mut()).await;
        ready.recv().await.unwrap();
    }
    let next = store.read(|_| Ok(()));
    tokio::pin!(next);
    let early = tokio::time::timeout(std::time::Duration::from_millis(100), next.as_mut()).await;
    drop(releases);
    assert!(early.is_err(), "a fifth query ran while four were still busy");
    next.await.unwrap();
}

#[tokio::test]
async fn duplicates_and_missing_rows_have_their_own_errors() {
    let (_dir, store) = open().await;
    store.write(|db| add_project(db, "Same")).await.unwrap();
    let duplicate = store.write(|db| add_project(db, "same")).await.unwrap_err();
    assert!(duplicate.has_code("duplicate"), "names differ only by case");
    let missing = store
        .read(|db| {
            Ok(db.query_row("SELECT id FROM project WHERE id = 99", [], |r| r.get::<_, i64>(0))?)
        })
        .await
        .unwrap_err();
    assert_eq!(missing.kind(), Kind::NotFound);
}

#[tokio::test]
async fn a_write_is_kept_when_its_caller_gives_up() {
    let (_dir, store) = open().await;
    {
        let write = store.write(|db| add_project(db, "kept"));
        tokio::pin!(write);
        // Poll once so the job is queued, then drop the caller.
        let _ = futures_poll_once(write.as_mut()).await;
    }
    store.write(|_| Ok(())).await.unwrap();
    assert_eq!(count(&store).await, 1);
}

async fn futures_poll_once<F: Future + Unpin>(mut future: F) -> Option<F::Output> {
    std::future::poll_fn(|cx| {
        std::task::Poll::Ready(match std::pin::Pin::new(&mut future).poll(cx) {
            std::task::Poll::Ready(value) => Some(value),
            std::task::Poll::Pending => None,
        })
    })
    .await
}

#[tokio::test]
async fn the_database_refuses_two_tasks_on_one_branch_or_checkout() {
    let (_dir, store) = open().await;
    let add = |branch: &'static str, worktree: Option<i64>, finished: Option<i64>| {
        store.write(move |db| {
            db.execute(
                "INSERT INTO task (repo_id, name, branch, state, setup, worktree_id, position,
                                   created_at, updated_at, finished_at)
                 VALUES (1, 't', ?1, 'ready', '{}', ?2, 0, 0, 0, ?3)",
                params![branch, worktree, finished],
            )?;
            Ok(())
        })
    };
    store
        .write(|db| {
            add_project(db, "p")?;
            db.execute_batch(
                "INSERT INTO repo (project_id, name, path, common_dir, created_at) VALUES (1, 'r', '/r', '/r/.git', 0);
                 INSERT INTO worktree (common_dir, path, created_at, used_at) VALUES ('/r/.git', '/w', 0, 0);",
            )?;
            Ok(())
        })
        .await
        .unwrap();
    add("a", Some(1), None).await.unwrap();
    assert!(add("a", None, None).await.unwrap_err().has_code("duplicate"));
    assert!(add("b", Some(1), None).await.unwrap_err().has_code("duplicate"));
    add("a", None, Some(5)).await.unwrap();
    add("", None, None).await.unwrap();
    add("", None, None).await.unwrap();
}

#[tokio::test]
async fn settings_detect_a_concurrent_edit() {
    let (_dir, store) = open().await;
    let unset: Setting<Vec<String>> = store.setting("presets").await.unwrap();
    assert_eq!(unset, Setting { value: vec![], revision: 0 });
    let save = |value: &'static str, expected| {
        store.write(move |db| Setting::save(db, "presets", &vec![value.to_owned()], expected))
    };
    assert_eq!(save("a", Some(0)).await.unwrap(), 1);
    assert!(save("b", Some(0)).await.unwrap_err().has_code("stale-settings"));
    assert_eq!(save("c", None).await.unwrap(), 2);
    let saved: Setting<Vec<String>> = store.setting("presets").await.unwrap();
    assert_eq!(saved, Setting { value: vec!["c".into()], revision: 2 });
    let unreadable: Setting<u32> = store.setting("presets").await.unwrap();
    assert_eq!(unreadable, Setting { value: 0, revision: 2 });
}
