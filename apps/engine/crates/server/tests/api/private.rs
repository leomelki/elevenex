//! The engine on a machine that a desktop reaches through a private channel.
//! Agents of the same user reach it as well, so it proves nothing by itself.

use crate::{
    agent::Echo,
    world::{KEY, World, config},
};
use remote::{Key, Place};
use serde_json::json;
use server::Engine;
use std::path::Path;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[cfg(windows)]
fn private(_: &Path) -> Place {
    Place::Pipe(format!(r"\\.\pipe\elevenex-engine-{}", base::hex_token(16)))
}
#[cfg(unix)]
fn private(folder: &Path) -> Place {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o700)).unwrap();
    Place::Socket(folder.join("engine.sock"))
}

/// The status of each answer to these requests on one connection.
async fn ask(place: &Place, key: &Key, requests: &[(&str, &str)]) -> Vec<String> {
    let mut stream = place.connect(key).await.unwrap().expect("nobody answers");
    for (at, (what, headers)) in requests.iter().enumerate() {
        let last = at + 1 == requests.len();
        let connection = if last { "connection: close\r\n" } else { "" };
        let request = format!("{what} HTTP/1.1\r\nhost: engine\r\n{connection}{headers}\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
    }
    let mut reply = String::new();
    stream.read_to_string(&mut reply).await.unwrap();
    let answers = reply.split("HTTP/1.1 ").skip(1);
    answers.map(|answer| answer[..3].to_owned()).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn whoever_knows_the_key_says_so_once() {
    let folder = testkit::folder().unwrap();
    let mut config = config(&folder.path().join("data"), &Echo::new());
    config.listen = private(folder.path());
    let place = config.listen.clone();
    let engine = Engine::start(config).await.unwrap();
    assert!(engine.address().is_none());

    let key = Key::new(KEY).unwrap();
    assert!(place.connect(&Key::new("f".repeat(64)).unwrap()).await.unwrap().is_none());
    let projects = "GET /api/desktop-workspace/projects";
    // A page that found the way in, and an agent that has to say which it is.
    let asked = [(projects, ""), (projects, "origin: http://localhost\r\n"), ("GET /api/info", "")];
    assert_eq!(ask(&place, &key, &asked).await, ["200", "403", "200"]);
    assert_eq!(ask(&place, &key, &[("POST /api/mcp", "")]).await, ["401"]);
    assert!(engine.close().await);
    assert!(place.connect(&key).await.unwrap().is_none(), "it is gone");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_request_with_the_key_can_become_such_a_connection() {
    let folder = testkit::folder().unwrap();
    let engine = Engine::start(config(&folder.path().join("data"), &Echo::new())).await.unwrap();
    let place = Place::Port(engine.address().unwrap().port());
    assert!(place.connect(&Key::new("f".repeat(64)).unwrap()).await.is_err());
    let projects = ("GET /api/desktop-workspace/projects", "");
    let statuses = ask(&place, &Key::new(KEY).unwrap(), &[projects, projects]).await;
    assert_eq!(statuses, ["200", "200"]);
    assert!(engine.close().await);
}

/// Agents' tools need an address, and on a server other people reach that too.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_port_for_tools_of_agents_has_nothing_else() {
    let mut world = World::new().await;
    let (_, repo) = world.project("Shared").await;
    let task = world.task(repo, "Shared").await;
    let session = world.session(task).await;
    world.close().await;

    let mut config = config(&world.folder.path().join("data"), &world.agent);
    config.listen = private(world.folder.path());
    let place = config.listen.clone();
    let engine = Engine::start(config).await.unwrap();
    let key = Key::new(KEY).unwrap();
    let chat = format!("POST /api/desktop-workspace/tasks/{task}/sessions/{session}/chat");
    let say =
        json!({ "type": "send", "text": "hi", "queue": false, "deliveryId": crate::chat::uuid() });
    let say = say.to_string();
    let body =
        format!("content-type: application/json\r\ncontent-length: {}\r\n\r\n{say}", say.len());
    assert_eq!(ask(&place, &key, &[(&chat, &body)]).await, ["200"]);
    let mcp = world.agent.launches().last().unwrap().mcp.clone().unwrap();
    let address = mcp.url.strip_prefix("http://").unwrap().strip_suffix("/api/mcp").unwrap();

    let with_key = format!("x-elevenex-key: {KEY}\r\n");
    let as_window = format!("origin: {}\r\n", crate::world::ORIGIN);
    let as_agent = format!(
        "authorization: Bearer {}\r\ncontent-type: application/json\r\ncontent-length: 40\r\n\r\n{}",
        mcp.token, r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#
    );
    for (what, headers, status) in [
        ("GET /health", "", "404"),
        ("GET /api/info", "", "404"),
        ("GET /api/desktop-workspace/projects", &*with_key, "404"),
        ("GET /api/server/connection", &*with_key, "404"),
        ("GET /api/client/v1/desktop-workspace/projects", &*as_window, "404"),
        ("POST /api/mcp", &*with_key, "401"),
        ("POST /api/mcp", &*as_agent, "200"),
    ] {
        let mut stream = tokio::net::TcpStream::connect(address).await.unwrap();
        let request =
            format!("{what} HTTP/1.1\r\nhost: engine\r\nconnection: close\r\n{headers}\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).await.unwrap();
        assert_eq!(&reply[9..12], status, "{what} {headers}");
    }
    assert!(engine.close().await);
}
