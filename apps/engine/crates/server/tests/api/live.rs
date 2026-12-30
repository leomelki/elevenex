//! The whole way with an installed agent: HTTP, engine, agent, its call of one
//! of our tools over HTTP, and the answer on the stream. Costs one short prompt
//! per agent, so it runs only when asked for:
//! `cargo test -p server --test api live -- --ignored --nocapture`

use crate::{chat::uuid, world::World};
use serde_json::{Value, json};

async fn ask(provider: &str, model: &str, mode: &str) {
    let mut world = World::with_installed_agents().await;
    let (_, repo) = world.project("Live").await;
    let task = world.task(repo, "Say OK").await;
    let session = world.session(task).await;
    let chat = format!("/api/desktop-workspace/tasks/{task}/sessions/{session}/chat");
    let page = world.get(format!("{chat}?opening=1")).await.ok();
    let now = &page["state"]["provider"];
    if now != provider {
        let choose = json!({ "type": "provider", "provider": provider, "expectedProvider": now });
        world.post(&chat, choose).await.ok();
    }
    let catalog = world.get(format!("{chat}/catalog?provider={provider}&refresh=1")).await.ok();
    let models = catalog["models"].as_array().unwrap().iter();
    let ids: Vec<_> =
        models.filter_map(|model| model["id"].as_str().or(model["value"].as_str())).collect();
    let cheap = ids.iter().find(|id| id.contains(model)).unwrap_or_else(|| panic!("{ids:?}"));
    world.post(&chat, json!({ "type": "model", "model": cheap })).await.ok();
    world.post(&chat, json!({ "type": "permission-mode", "mode": mode })).await.ok();

    let mut events = world.follow(&format!("{chat}/events"), None, false).await;
    let text = "Call the tool list_projects once, then reply with only the name of the project.";
    let send = json!({ "type": "send", "text": text, "queue": false, "deliveryId": uuid() });
    world.post(&chat, send).await.ok();
    let turn = loop {
        events.next().await;
        let page = world.get(format!("{chat}?opening=1&summarizeCompleted=1")).await.ok();
        let rows = page["items"].as_array().unwrap();
        if let Some(turn) = rows.iter().find_map(|row| row.get("completedTurn")) {
            break turn.clone();
        }
    };
    println!("{provider} {cheap}: {}", turn["reply"][0]["text"]);
    assert!(turn["reply"][0]["text"].as_str().unwrap().contains("Live"), "{turn}");
    assert_ne!(turn["counts"], Value::Null, "no tool was called: {turn}");
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "spends a prompt"]
async fn live_claude() {
    ask("claude", "haiku", "bypassPermissions").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "spends a prompt"]
async fn live_codex() {
    ask("codex", "5.6-luna", "bypassPermissions").await;
}
