//! The first start on the data of the earlier version.

use crate::world::World;
use http::Method;
use serde_json::{Value, json};
use std::{fs, path::Path, process::Command};
use store::Connection;

const UPLOAD: &str = "20/0b0e3f4e-0000-4000-8000-000000000001";

/// Only the columns that say something. Older versions had fewer, too.
fn earlier(data: &Path) {
    let root = data.join("app");
    fs::create_dir_all(&root).unwrap();
    let begin =
        ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
    for args in [&["init", "-q"][..], &["commit", "-q", "--allow-empty", "-m", "Begin"]] {
        let git = Command::new("git").current_dir(&root).args(begin).args(args).output().unwrap();
        assert!(git.status.success(), "{git:?}");
    }
    let db = Connection::open(data.join("elevenex.db")).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE projects (id INTEGER, name TEXT);
         CREATE TABLE repos (id INTEGER, project_id INTEGER, name TEXT, path TEXT);
         CREATE TABLE workspaces (id INTEGER, repo_id INTEGER, name TEXT, path TEXT);
         CREATE TABLE sessions (id INTEGER, workspace_id INTEGER, name TEXT, worktree_path TEXT,
                                claude_session_id TEXT);
         INSERT INTO projects VALUES (1, 'Before');
         INSERT INTO workspaces VALUES (11, 1, 'A task', '');
         INSERT INTO sessions VALUES (20, 11, 'A talk', '/w', 'from-before');",
    )
    .unwrap();
    let path = root.to_str().unwrap();
    db.execute("INSERT INTO repos VALUES (1, 1, 'app', ?1)", [path]).unwrap();
    db.execute("UPDATE workspaces SET path = ?1", [path]).unwrap();
    let upload = data.join("chat-attachments").join(UPLOAD);
    fs::create_dir_all(&upload).unwrap();
    fs::write(upload.join("a.png"), b"\x89PNG\r\n\x1a\n....").unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conversations_from_before_go_on() {
    let mut world = World::after(earlier).await;
    let info = world.get("/api/info").await.ok();
    let imported = &info["imported"];
    assert_eq!(
        json!([imported["projects"], imported["openTasks"], imported["conversations"]]),
        json!([1, 1, 1]),
        "{info}"
    );
    let anyone = world.receive(world.request(Method::GET, "/api/info", None)).await.ok();
    assert_eq!(anyone.get("imported"), None);

    let chat = "/api/desktop-workspace/tasks/11/sessions/20/chat";
    world.get(chat).await.ok();
    // The original is gone, but messages still mention it.
    let before = world.folder.path().join("data/chat-attachments");
    fs::remove_dir_all(&before).unwrap();
    let text = format!("Look\n\n[a.png](<{}>)", before.join(UPLOAD).join("a.png").display());
    let prompt =
        json!({ "type": "send", "text": text, "queue": false, "deliveryId": base::uuid() });
    world.post(chat, prompt).await.ok();
    let message = loop {
        let page = world.get(chat).await.ok();
        let items = page["items"].as_array().unwrap().clone();
        if items.iter().any(|item| item["text"].as_str().is_some_and(|t| t.starts_with("Echo: "))) {
            break items
                .into_iter()
                .find(|item| item["media"].is_array())
                .expect("a message with a file");
        }
    };
    let launch = &world.agent.launches()[0];
    assert_eq!(launch.saved.as_ref().unwrap().native_id, "from-before");
    let media = &message["media"][0];
    assert_eq!(media["caption"], "a.png", "{message}");
    let (item, id) = (message["id"].as_str().unwrap(), media["id"].as_str().unwrap());
    let shown = world.get(format!("{chat}/media?itemId={item}&mediaId={id}")).await.ok();
    assert_ne!(shown, Value::Null);
    world.close().await;
}
