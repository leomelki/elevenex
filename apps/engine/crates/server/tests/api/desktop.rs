//! The desktop's own client and validators, run by Node against this engine.
//! Needs the workspace's `node_modules`.

use crate::world::{KEY, World};
use std::{path::Path, process::Stdio, time::Duration};

async fn check(remote: bool) {
    let mut world = World::new().await;
    // The check uses the tools of an agent as the agent does, once there is one. One that
    // starts again has another token.
    let (agent, folder) = (world.agent.clone(), world.folder.path().to_owned());
    tokio::spawn(async move {
        let mut told = 0;
        loop {
            for launch in agent.launches().iter().skip(told) {
                let mcp = launch.mcp.as_ref().expect("an agent gets its tools");
                // Whole at once: the check reads it at any moment.
                let (new, token) =
                    (folder.join("token.new"), folder.join(format!("token-{}", launch.session)));
                std::fs::write(&new, &mcp.token).unwrap();
                std::fs::rename(new, token).unwrap();
                told += 1;
            }
            for file in std::fs::read_dir(&folder).unwrap().flatten() {
                let name = file.file_name();
                if let Some(ticket) = name.to_str().and_then(|name| name.strip_prefix("reported-"))
                    && std::fs::remove_file(file.path()).is_ok()
                {
                    agent.reported("", ticket);
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    });
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/desktop/run.mjs");
    let run = tokio::process::Command::new("node")
        .arg(script)
        .env("ENGINE_URL", &world.base)
        .env("ENGINE_KEY", KEY)
        .env("ENGINE_FOLDER", world.folder.path())
        .env("ENGINE_REMOTE", if remote { "1" } else { "0" })
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let done = tokio::time::timeout(Duration::from_secs(120), run).await.expect("two minutes");
    let done = done.unwrap();
    let (out, err) = (String::from_utf8_lossy(&done.stdout), String::from_utf8_lossy(&done.stderr));
    assert!(done.status.success(), "{out}\n{err}");
    println!("{out}");
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_desktop_accepts_every_answer() {
    check(false).await;
}

/// The same with compressed replies.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_desktop_accepts_every_answer_from_afar() {
    check(true).await;
}
