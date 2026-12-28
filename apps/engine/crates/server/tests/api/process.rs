//! The binary as the desktop starts it.

use crate::world::{KEY, World};
use http::Method;
use serde_json::{Value, json};
use std::{net::TcpListener, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
};

const PATIENCE: Duration = Duration::from_secs(20);

async fn start(orders: Value) -> Child {
    let mut engine = Command::new(env!("CARGO_BIN_EXE_elevenex-engine"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let orders = format!("{orders}\n");
    engine.stdin.as_mut().unwrap().write_all(orders.as_bytes()).await.unwrap();
    engine
}
fn orders(data: &Path) -> Value {
    json!({ "data": data, "key": KEY, "listen": { "port": 0 } })
}

/// The one line that says that the engine can be used.
async fn ready(engine: &mut Child) -> Value {
    let mut line = String::new();
    let mut out = BufReader::new(engine.stdout.as_mut().unwrap());
    let read = tokio::time::timeout(PATIENCE, out.read_line(&mut line));
    read.await.expect("the engine did not start").unwrap();
    serde_json::from_str(&line).expect(&line)
}

/// How a start that has to fail explains itself.
async fn refusal(orders: Value) -> String {
    let mut engine = start(orders).await;
    // Its input stays open: that must not keep it.
    let _input = engine.stdin.take();
    let ended = tokio::time::timeout(PATIENCE, engine.wait_with_output());
    let ended = ended.await.expect("it goes on running").unwrap();
    assert!(!ended.status.success());
    assert!(ended.stdout.is_empty());
    String::from_utf8(ended.stderr).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_binary_belongs_to_whoever_started_it() {
    let mut world = World::new().await;
    world.close().await;
    let data = world.folder.path().join("data");
    let mut engine = start(orders(&data)).await;
    let first = ready(&mut engine).await;
    assert_eq!(first["version"].as_str().unwrap().len(), 40);

    assert!(refusal(orders(&data)).await.contains("already using"));
    // One that is on its way out is waited for.
    drop(engine.stdin.take());
    let mut next = start(orders(&data)).await;
    ready(&mut next).await;
    assert!(engine.wait().await.unwrap().success());
    let mut engine = next;

    let taken = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut other = orders(&world.folder.path().join("other"));
    other["listen"]["port"] = taken.local_addr().unwrap().port().into();
    assert!(refusal(other).await.contains("cannot listen"));
    assert!(refusal(json!({ "key": KEY })).await.contains("did not understand"));

    // Killed, it leaves nothing behind that keeps the next one out.
    engine.start_kill().unwrap();
    engine.wait().await.unwrap();
    let mut engine = start(orders(&data)).await;
    // It answers as soon as it says so.
    let port = ready(&mut engine).await["port"].as_u64().unwrap();
    world.base = format!("http://127.0.0.1:{port}");
    world.token = world.open(json!({ "role": "workspace" })).await;

    let (_, repo) = world.project("Secrets").await;
    let task = world.task(repo, "Secrets").await;
    let path = format!("/api/desktop-workspace/tasks/{task}/terminals");
    let new = json!({ "integration": false, "size": { "cols": 200, "rows": 100 } });
    let row = world.native(Method::POST, &path, Some(new)).await.ok();
    let (id, generation) = (row["id"].as_i64().unwrap(), row["generation"].as_str().unwrap());
    let mut view = world.terminal(task, id, "").await;
    let show = if cfg!(windows) { "node -p \"JSON.stringify(process.env)\"" } else { "env" };
    view.say(json!({ "type": "input", "sequence": 1, "data": format!("{show}\r") })).await;
    view.say(json!({ "type": "input", "sequence": 2, "data": "echo do\"\"ne\r" })).await;
    let mut text = String::new();
    while !text.contains("PATH") || !text.contains("done") {
        let (message, data) = view.hear().await.unwrap();
        text.push_str(&String::from_utf8_lossy(&data));
        if message["type"] == "output" {
            let at = message["at"].as_u64().unwrap() + data.len() as u64;
            view.say(json!({ "type": "drawn", "at": at })).await;
        } else if message["type"] == "snapshot" {
            view.say(json!({ "type": "drawn", "at": message["at"] })).await;
        }
    }
    assert!(!text.contains(KEY), "{text}");
    let excerpt = format!("{path}/{id}/context?generation={generation}");
    world.native(Method::GET, &excerpt, None).await.ok();

    // The owner is gone.
    drop(engine.stdin.take());
    let ended = tokio::time::timeout(Duration::from_secs(5), engine.wait()).await;
    assert!(ended.expect("5 seconds are over").unwrap().success());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_that_is_to_stay_outlives_whoever_started_it() {
    let folder = testkit::folder().unwrap();
    let mut orders = orders(folder.path());
    orders["stay"] = true.into();
    let mut engine = start(orders).await;
    ready(&mut engine).await;
    drop(engine.stdin.take());
    let ended = tokio::time::timeout(Duration::from_millis(500), engine.wait()).await;
    assert!(ended.is_err(), "it left with its owner");
    engine.kill().await.unwrap();
}
