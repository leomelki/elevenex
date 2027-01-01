use super::ROOT;
use crate::world::World;
use http::Method;
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use store::Connection;

const THREADS: &str = "/api/desktop-workspace/threads";

fn database(world: &World) -> Connection {
    Connection::open(world.folder.path().join("data/engine.db")).unwrap()
}

fn seed(db: &Connection) {
    db.execute_batch(
        r#"BEGIN;
        INSERT INTO project (id, name, instructions, created_at, updated_at, archived_at)
        VALUES (1, 'Étoile', 'private instructions', 0, 0, NULL),
               (2, 'Orion', NULL, 0, 0, NULL), (3, 'Hidden', NULL, 0, 0, 10);
        INSERT INTO repo (id, project_id, name, path, common_dir, created_at)
        SELECT id, id, 'repo', 'private path', 'private path', 0 FROM project;
        INSERT INTO task (id, repo_id, name, branch, state, setup, position, created_at, updated_at, finished_at)
        SELECT id, id, 'Task ' || id, 'branch-' || id, 'ready',
               '{"start":{"branch":"refs/heads/main"}}', -id, 0, 0, NULL FROM repo;
        INSERT INTO task (id, repo_id, name, branch, state, setup, position, created_at, updated_at, finished_at)
        VALUES (4, 2, 'Closed', 'closed', 'finished', '{}', 0, 0, 0, 100);
        COMMIT;"#,
    ).unwrap();
}

fn ids(page: &Value) -> Vec<i64> {
    page["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["session"]["id"].as_i64().unwrap())
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn all_depths_across_projects_with_status_and_only_navigation_metadata() {
    let mut world = World::new().await;
    let db = database(&world);
    seed(&db);
    db.execute_batch(
        "INSERT INTO session (id, task_id, name, parent_id, harness, started_at, completed_at,
                              completed_kind, seen_at, archived_at, created_at, updated_at)
        VALUES (1,1,'Root',NULL,'claude',1,5,'done',5,NULL,0,1),
               (2,1,'Child',1,'claude',1,5,'failed',5,NULL,0,2),
               (3,1,'Résumé 東京',2,'codex',1,5,'done',4,NULL,0,10),
               (4,2,'Failed',NULL,'claude',1,5,'failed',NULL,NULL,0,9),
               (5,2,'Lost',NULL,'claude',1,5,'interrupted',NULL,NULL,0,8),
               (6,2,'Queued',NULL,'claude',1,5,'done',NULL,NULL,0,7),
               (7,2,'Stored',NULL,'claude',1,5,'failed',NULL,100,0,6),
               (8,4,'Old work',NULL,'claude',1,5,'done',NULL,NULL,0,5),
               (9,3,'Private',NULL,'claude',1,5,'failed',NULL,NULL,0,12),
               (10,3,'Private',NULL,'claude',1,5,'done',NULL,100,0,13);
        UPDATE session SET delegated_by=2, native_state='private state' WHERE id=3;
        INSERT INTO prompt (id, session_id, position, state, digest, body, origin, created_at)
        VALUES ('queued', 6, 1, 'queued', 'digest', 'private prompt', 'person', 0);",
    )
    .unwrap();
    let first = world.get(format!("{ROOT}/tasks?limit=1")).await.ok();
    assert_eq!(first["items"][0]["id"], 2);
    let read = async |query: &str| world.get(format!("{THREADS}?view={query}")).await.ok();
    let all = read("all").await;
    assert_eq!(ids(&all), [3, 4, 5, 6, 2, 1]);
    assert!(all["nextCursor"].is_null());
    assert!(!all.to_string().contains("private"));
    assert_eq!(
        all["items"][0],
        json!({
            "session": {"id":3, "taskId":1, "name":"Résumé 東京", "status":"review",
                        "commandCount":0, "provider":"codex", "parentSessionId":2, "order":0,
                        "updatedAt":"1970-01-01T00:00:00.010Z"},
            "task": {"id":1, "name":"Task 1", "projectId":1, "projectName":"Étoile", "branchName":"branch-1"}
        })
    );
    for query in [
        "R%C3%89SUM%C3%89",
        "%E6%9D%B1%E4%BA%AC",
        "%C3%A9toile+CODEX",
        "task+1+codex",
        "BRANCH-1+codex",
    ] {
        assert_eq!(ids(&read(&format!("all&query={query}")).await), [3]);
    }
    assert_eq!(ids(&read("running").await), [6]);
    assert_eq!(ids(&read("attention").await), [4, 5]);
    assert_eq!(ids(&read("unread").await), [3, 4, 5]);
    let archived = read("archived").await;
    assert_eq!(ids(&archived), [7, 8]);
    assert_eq!(ids(&read("archived&query=orion+Closed").await), [8]);
    assert_eq!(archived["items"][0]["session"]["archivedAt"], "1970-01-01T00:00:00.100Z");
    assert_eq!(archived["items"][1]["session"]["status"], "archived");
    assert!(archived["items"][1]["session"].get("archivedAt").is_none());
    db.execute("UPDATE session SET seen_at=completed_at WHERE id IN (3,4)", []).unwrap();
    assert_eq!(ids(&read("unread").await), [5]);
    assert_eq!(ids(&read("attention").await), [5]);
    drop(db);
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn workspace_access_strict_query_and_continuation_across_changes() {
    let mut world = World::new().await;
    let db = database(&world);
    seed(&db);
    db.execute_batch(
        "INSERT INTO session (id,task_id,harness,created_at,updated_at)
         VALUES (1,1,'codex',0,2),(2,2,'claude',0,2),(3,1,'codex',0,2),(4,2,'claude',0,1);",
    )
    .unwrap();
    let path = format!("{THREADS}?view=all&limit=2");
    assert_eq!(world.receive(world.request(Method::GET, &path, None)).await.status, 403);
    let review = world.open(json!({"role":"review","taskId":1})).await;
    let request = world.window_request(&review, Method::GET, &path, None);
    assert_eq!(world.receive(request).await.status, 403);
    let mut stale = world.window_request(&world.token, Method::GET, &path, None);
    stale.headers_mut().insert("x-elevenex-client-scope", "stale".parse().unwrap());
    assert_eq!(world.receive(stale).await.status, 403);
    let first = world.get(&path).await.ok();
    assert_eq!(ids(&first), [3, 2]);
    assert_eq!(ids(&world.get(format!("{THREADS}?view=running")).await.ok()), [3, 2, 1, 4]);
    let cursor = first["nextCursor"].as_str().unwrap();
    for query in [
        "",
        "view=other",
        "view=all&projectId=1",
        "view=all&view=running",
        "view=all&limit=0",
        "view=all&limit=101",
        "view=all&cursor=",
        "view=all&cursor=1.2",
        &format!("view=all&query={}", "x".repeat(641)),
        &format!("view=all&cursor={cursor}0"),
        &format!("view=all&query=hi&cursor={cursor}"),
        &format!("view=unread&cursor={cursor}"),
    ] {
        assert_eq!(world.get(format!("{THREADS}?{query}")).await.status, 400, "{query}");
    }
    // Move one already shown, remove the boundary, and insert a newer one.
    db.execute_batch(
        "UPDATE session SET updated_at=9 WHERE id=3;
         DELETE FROM session WHERE id=2;
         INSERT INTO session (task_id,harness,created_at,updated_at) VALUES (2,'claude',0,10);",
    )
    .unwrap();
    let next = world.get(format!("{path}&cursor={cursor}")).await.ok();
    assert_eq!(ids(&next), [1, 4]);
    assert_eq!(next["nextCursor"], Value::Null);
    assert_eq!(ids(&world.get(&path).await.ok()), [5, 3]);
    drop(db);
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn follows_the_live_agent_then_a_specific_read_receipt() {
    let mut world = World::new().await;
    let (_, repo) = world.project("Activity").await;
    let task = world.task(repo, "Live").await;
    let id = world.session(task).await;
    let chat = format!("{ROOT}/tasks/{task}/sessions/{id}/chat");
    let prompt = json!({"type":"send","text":"wait","queue":false,"deliveryId":base::uuid()});
    world.post(&chat, prompt).await.ok();
    let wait = async |view: &str, status: &str| {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let page = world.get(format!("{THREADS}?view={view}")).await.ok();
                if page["items"][0]["session"]["status"] == status {
                    assert_eq!(ids(&page), [id]);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    };
    wait("running", "running").await;
    world.agent.go_on();
    wait("unread", "review").await;
    let at = database(&world)
        .query_row("SELECT completed_at FROM session WHERE id=?1", [id], |row| row.get::<_, i64>(0))
        .unwrap();
    world.post(&chat, json!({"type":"mark-seen","completionAt":base::Millis(at)})).await.ok();
    wait("all", "done").await;
    assert!(ids(&world.get(format!("{THREADS}?view=unread")).await.ok()).is_empty());
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn large_workspace_pages_during_writes_and_continues_a_sparse_search() {
    let mut world = World::new().await;
    let db = database(&world);
    seed(&db);
    db.execute_batch(
        "WITH RECURSIVE n(i) AS (VALUES(5) UNION ALL SELECT i+1 FROM n WHERE i<404)
         INSERT INTO task (id,repo_id,name,branch,state,setup,position,created_at,updated_at)
         SELECT i,1+i%2,'Task '||i,'b-'||i,'ready','{}',-i,0,0 FROM n;
         WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
         INSERT INTO session (id,task_id,name,harness,started_at,created_at,updated_at)
         SELECT i,5+i%400,'Thread '||i,'claude',1,0,i/10 FROM n;
         UPDATE session SET name='Café' WHERE id=1;",
    )
    .unwrap();
    let started = Instant::now();
    let first = world.get(format!("{THREADS}?view=all")).await.ok();
    let elapsed = started.elapsed();
    assert_eq!(ids(&first), (19951..=20000).rev().collect::<Vec<_>>());
    let cursor = first["nextCursor"].as_str().unwrap();
    let writes = tokio::task::spawn_blocking(move || {
        for i in 0..100 {
            db.execute("UPDATE session SET updated_at=?1 WHERE id=?2", [3000 + i, 20000 - i % 50])
                .unwrap();
        }
    });
    let started = Instant::now();
    let mut times = Vec::new();
    for _ in 0..20 {
        let next = Instant::now();
        let page = world.get(format!("{THREADS}?view=all&cursor={cursor}")).await.ok();
        times.push(next.elapsed());
        assert_eq!(ids(&page), (19901..=19950).rev().collect::<Vec<_>>());
    }
    writes.await.unwrap();
    times.sort();
    eprintln!(
        "20k sessions / 400 tasks: first {elapsed:?}, 20 continuations + 100 updates {:?}, median {:?}, max {:?}",
        started.elapsed(),
        times[10],
        times[19]
    );
    let search = format!("{THREADS}?view=all&query=CAF%C3%89");
    let started = Instant::now();
    let page = world.get(&search).await.ok();
    assert!(ids(&page).is_empty());
    let cursor = page["nextCursor"].as_str().unwrap();
    let next = world.get(format!("{search}&cursor={cursor}")).await.ok();
    eprintln!("20k scoped Unicode search, both pages: {:?}", started.elapsed());
    assert_eq!(ids(&next), [1]);
    assert!(next["nextCursor"].is_null());
    world.close().await;
}
