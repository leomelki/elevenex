use crate::world::{World, session};
use base::TaskId;
use serde_json::{Value, json};
use std::path::PathBuf;

fn task(value: &Value) -> TaskId {
    TaskId::from_row(value["taskId"].as_i64().unwrap_or_else(|| panic!("{value}")))
}

#[tokio::test(flavor = "multi_thread")]
async fn work_of_its_own_from_creating_to_finishing() {
    let world = World::new().await;
    let review = json!({ "requestId": "r", "name": "Review", "temporary": true });
    let made = world.call("create_task", review.clone()).await;
    let id = task(&made);
    assert_eq!((&made["state"], &made["branch"]), (&json!("ready"), &json!("review")), "{made}");
    assert_eq!(made["createdBy"], json!(world.me));
    assert_eq!(world.call("create_task", review).await["taskId"], json!(id));

    let path = PathBuf::from(made["path"].as_str().unwrap());
    let there = session(&made["sessions"][0]["sessionId"]);
    let work = json!({ "requestId": "w", "sessionId": there, "message": "Look at it" });
    assert_eq!(world.call("send_session_message", work).await["status"], "accepted");
    // It is not a delegate, so its reply is read from what it said.
    let done = world.call("await_session_event", json!({ "sessionIds": [there] })).await;
    assert_eq!(done["reply"]["text"], "Done: Look at it", "{done}");

    std::fs::write(path.join("a.txt"), "one\n2\nthree\n").unwrap();
    let changes = world.call("review_changes", json!({ "taskId": id })).await;
    assert_eq!(changes["files"], json!([{ "path": "a.txt", "status": "M", "add": 1, "del": 1 }]));
    let diff = world.call("review_changes", json!({ "taskId": id, "path": "a.txt" })).await;
    assert_eq!(diff["diff"], "@@ -1,3 +1,3 @@\n one\n-two\n+2\n three\n", "{diff}");

    // Not committed, so not without the person.
    let (code, _) = world.refused("finish_task", json!({ "taskId": id })).await;
    assert_ne!(code, "needs-user");
    let before = world.call("get_task", json!({ "taskId": id, "beforeFinishing": true })).await;
    assert_eq!(before["beforeFinishing"]["uncommittedFiles"], 1);
    world.git(&path, &["commit", "--quiet", "-am", "second"]);
    let closed = world.call("finish_task", json!({ "taskId": id })).await;
    assert_eq!(closed["state"], "finished", "{closed}");
    assert!(closed["path"].is_null());

    let again = world.call("reopen_task", json!({ "taskId": id })).await;
    assert_eq!((&again["state"], &again["branch"]), (&json!("ready"), &json!("review")));
    assert_eq!(again["temporary"], true);
    assert_eq!(world.call("finish_task", json!({ "taskId": id })).await["state"], "finished");
}

#[tokio::test(flavor = "multi_thread")]
async fn other_tasks_and_ones_own_end_only_on_request() {
    let world = World::new().await;
    let made = world.call("create_task", json!({ "requestId": "1", "name": "Feature" })).await;
    let id = task(&made);
    let (code, message) = world.refused("finish_task", json!({ "taskId": id })).await;
    assert_eq!(code, "needs-user");
    assert!(message.contains("userRequested: true"), "{message}");
    let there = session(&made["sessions"][0]["sessionId"]);
    let work = json!({ "requestId": "h", "sessionId": there, "message": "hold" });
    world.call("send_session_message", work).await;
    let asked = json!({ "taskId": id, "userRequested": true });
    assert_eq!(world.refused("finish_task", asked).await.0, "running-work");
    let stop = json!({ "taskId": id, "userRequested": true, "stopRunning": true });
    assert_eq!(world.call("finish_task", stop).await["state"], "finished");

    // Its own task closes once it has said its last word.
    let own = json!({ "taskId": world.task });
    assert_eq!(world.refused("finish_task", own.clone()).await.0, "needs-user");
    let asked = json!({ "taskId": world.task, "userRequested": true });
    assert_eq!(world.call("finish_task", asked.clone()).await["scheduled"], true);
    assert_eq!(world.call("reopen_task", own.clone()).await["withdrawn"], true);
    assert_eq!(world.call("reopen_task", own).await["withdrawn"], false);
    world.call("finish_task", asked).await;
    world.work.conversation_idle(world.me);
    let mut state = world.work.task(world.task).await.unwrap().state;
    for _ in 0..200 {
        if state == work::State::Finished {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        state = world.work.task(world.task).await.unwrap().state;
    }
    assert_eq!(state, work::State::Finished);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_task_says_how_it_can_go_on() {
    let world = World::new().await;
    // The person has this branch checked out in their own folder.
    let made = world
        .call("create_task", json!({ "requestId": "1", "name": "On main", "existing": "main" }));
    let made = made.await;
    let id = task(&made);
    assert_eq!(made["state"], "failed", "{made}");
    let recoveries = made["problem"]["recoveries"].as_array().unwrap();
    assert!(recoveries.contains(&json!("use-existing")) && recoveries.contains(&json!("snapshot")));
    let theirs = json!({ "taskId": id, "recovery": "use-existing" });
    assert_eq!(world.refused("retry_task", theirs).await.0, "needs-user");
    let snapshot = world.call("retry_task", json!({ "taskId": id, "recovery": "snapshot" })).await;
    assert_eq!(snapshot["state"], "ready", "{snapshot}");
    assert!(snapshot.get("branch").is_none());

    let two = json!({ "requestId": "2", "name": "x", "existing": "main", "snapshot": "main" });
    assert_eq!(world.refused("create_task", two).await.0, "invalid-arguments");
    let missing = json!({ "requestId": "3", "name": "x", "existing": "nowhere" });
    assert_eq!(world.refused("create_task", missing).await.0, "missing-ref");
}

#[tokio::test(flavor = "multi_thread")]
async fn projects_tasks_and_branches_can_be_found() {
    let world = World::new().await;
    let draft = json!({ "requestId": "1", "name": "Login page", "draft": "Try the new form" });
    let made = world.call("create_task", draft).await;
    let projects = world.call("list_projects", json!({})).await;
    let repository = &projects["projects"][0]["repositories"][0];
    assert_eq!(repository["name"], "repo");
    let tasks = world.call("list_tasks", json!({})).await;
    assert_eq!(tasks["tasks"].as_array().unwrap().len(), 2);
    let found = world.call("list_tasks", json!({ "query": "login" })).await;
    assert_eq!(found["tasks"][0]["taskId"], made["taskId"]);
    let shown = world.call("get_task", json!({ "taskId": made["taskId"] })).await;
    assert_eq!(shown["draft"], "Try the new form");
    let named = json!({ "taskId": made["taskId"], "name": "Sign in", "draft": "" });
    world.call("update_task", named).await;
    let shown = world.call("get_task", json!({ "taskId": made["taskId"] })).await;
    assert_eq!((&shown["name"], shown.get("draft")), (&json!("Sign in"), None));
    let branches = json!({ "repoId": repository["repoId"], "query": "login" });
    let branches = world.call("find_branches", branches).await;
    assert_eq!(branches["branches"][0]["ref"], "refs/heads/login-page");
    let sessions = world.call("list_sessions", json!({ "taskId": made["taskId"] })).await;
    assert_eq!(sessions["sessions"][0]["status"], "new");
    let (code, _) = world.refused("list_sessions", json!({ "taskId": 99 })).await;
    assert_eq!(code, "missing-task");
}
