//! The engine on a machine that a desktop reaches through a private channel.
//! Agents of the same user reach it as well, so it proves nothing by itself.

use crate::{agent::Echo, world::config};
use server::{Engine, Listen};

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_named_pipe_answers_whoever_knows_its_key() {
    use crate::world::KEY;
    use std::{path::Path, process::Stdio};

    let folder = testkit::folder().unwrap();
    let pipe = format!(r"\\.\pipe\elevenex-engine-{}", base::hex_token(16));
    let mut config = config(folder.path(), &Echo::new());
    config.listen = Listen::Pipe(pipe.clone());
    let engine = Engine::start(config).await.unwrap();
    assert!(engine.address().is_none());

    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/desktop/pipe.mjs");
    let run = tokio::process::Command::new("node")
        .arg(script)
        .env("PIPE", &pipe)
        .env("KEY", KEY)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let done = run.await.unwrap();
    assert!(done.status.success(), "{}", String::from_utf8_lossy(&done.stderr));
    assert!(engine.close().await);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_socket_answers_whoever_knows_the_key() {
    use crate::world::KEY;
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let folder = testkit::folder().unwrap();
    std::fs::set_permissions(folder.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let path = folder.path().join("engine.sock");
    let mut config = config(&folder.path().join("data"), &Echo::new());
    config.listen = Listen::Socket(path.clone());
    let engine = Engine::start(config).await.unwrap();

    let ask = async |what: &str, key: &str| {
        let mut stream = tokio::net::UnixStream::connect(&path).await.unwrap();
        let request = format!("{what} HTTP/1.1\r\nhost: engine\r\nconnection: close\r\n{key}\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).await.unwrap();
        reply.split(' ').nth(1).unwrap().to_owned()
    };
    let key = format!("x-elevenex-key: {KEY}\r\n");
    let wrong = format!("x-elevenex-key: {}\r\n", "f".repeat(64));
    assert_eq!(ask("GET /api/info", "").await, "200");
    for what in [
        "GET /api/desktop-workspace/projects",
        "GET /api/desktop-workspace/tasks/1/terminals",
        // What an agent would need to approve its own command.
        "POST /api/desktop-workspace/tasks/1/terminals/1",
        "POST /api/desktop-client/sessions",
        "GET /api/desktop-workspace/tasks/1/terminals/1/view",
    ] {
        assert_eq!(ask(what, "").await, "403", "{what}");
        assert_eq!(ask(what, &wrong).await, "403", "{what}");
        assert_ne!(ask(what, &key).await, "403", "{what}");
    }
    assert_eq!(ask("POST /api/mcp", &key).await, "401");
    assert!(engine.close().await);
}
