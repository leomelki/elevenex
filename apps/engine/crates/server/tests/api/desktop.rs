//! The desktop's own client and validators, run by Node against this engine.
//! Needs the workspace's `node_modules`.

use crate::world::{KEY, World};
use serde_json::json;
use std::{path::Path, process::Stdio, time::Duration};

async fn check(remote: bool) {
    let mut world = World::new().await;
    // The check saves documents as the agent does, once there is one.
    let (agent, token) = (world.agent.clone(), world.folder.path().join("agent-token"));
    tokio::spawn(async move {
        loop {
            if let Some(launch) = agent.launches().first() {
                let mcp = launch.mcp.as_ref().expect("an agent gets its tools");
                return std::fs::write(token, &mcp.token).unwrap();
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

struct PhoneFixture {
    world: World,
    repo: i64,
    task: i64,
    session: i64,
    app: String,
}

/// Both phone trials use the same local checkout, Echo, real browser host and
/// deterministic app helper. The agent's MCP credential stays in this process.
async fn phone_fixture() -> PhoneFixture {
    use crate::browser::Agent;

    let apps = crate::apps::program().await;
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let script = root.join("browser-host/dist/main.cjs").canonicalize().unwrap();
    let script = script.to_str().unwrap().trim_start_matches(r"\\?\").into();
    let world = World::start(move |config| {
        config.browser = Some(browser::Program {
            script,
            node: Some(apps.helper.clone()),
            ffmpeg: None,
            source: None,
            runtime: None,
            helper: None,
        });
        config.apps = Some(apps);
    })
    .await;
    let (_, repo) = world.project("Phone").await;
    let task = world.task(repo, "Existing").await;
    let (agent, session) = Agent::start(&world, task).await;
    let document = json!({"id":"plan","title":"Plan","format":"text","content":"On the phone"});
    agent.call(&world, "save_task_artefact", document).await.unwrap();
    let app = json!({"requestId":"trial-app","argv":["node","stay"]});
    let run = agent.call(&world, "start_app", app).await.unwrap();
    let app = run["app"].as_str().unwrap().to_owned();
    PhoneFixture { world, repo, task, session, app }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "node scripts/phone-host-test.mjs builds the desktop and browser host first"]
async fn paired_phone() {
    let PhoneFixture { mut world, repo, task, .. } = phone_fixture().await;
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    // Use real bridge framing on the child's private pipes, without SSH,
    // enrolling a device or exposing a listening transport to another host.
    let mut node = tokio::process::Command::new("node")
        .args([
            "--test",
            "--experimental-test-isolation=none",
            "--test-reporter=spec",
            "--test-reporter-destination=stderr",
        ])
        .arg(root.join("desktop/test/phone-engine.cjs"))
        .env("PHONE_TEST_ENGINE", &world.base)
        .env("PHONE_TEST_KEY", KEY)
        .env("PHONE_TEST_REPO", repo.to_string())
        .env("PHONE_TEST_TASK", task.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let wanted = remote::Wanted::Running {
        place: remote::Place::Port(world.engine.as_ref().unwrap().address().unwrap().port()),
        key: remote::Key::new(KEY).unwrap(),
    };
    let bridge = remote::run(node.stdout.take().unwrap(), node.stdin.take().unwrap(), wanted);
    let run = async { tokio::join!(node.wait_with_output(), bridge).0 };
    let result = tokio::time::timeout(Duration::from_secs(120), run).await;
    world.close().await;
    let done = result.expect("two minutes").unwrap();
    let report = String::from_utf8_lossy(&done.stderr);
    assert!(done.status.success(), "{report}");
    println!("{report}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "node scripts/phone-client-test.mjs builds the production phone and isolates Electron"]
async fn paired_phone_client() {
    use http::Method;
    use tokio::io::{AsyncBufReadExt, BufReader};

    let electron = std::env::var_os("PHONE_TEST_ELECTRON").expect("use phone-client-test.mjs");
    let PhoneFixture { mut world, task, session, app, .. } = phone_fixture().await;
    let path = format!("/api/desktop-workspace/tasks/{task}");
    let branch = world.get(&path).await.ok()["branchName"].clone();
    let brief = "Start a second conversation";
    let first = "wait then edit in the first task";
    let second = "wait for the second task";
    let work = json!({
        "first": { "task":task, "session":session, "prompt":first },
        "second": { "brief":brief, "prompt":second },
        "branch":branch, "app":app
    });
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let profile = world.folder.path().join("electron");
    let mut child = tokio::process::Command::new(electron)
        .arg(root.join("desktop/test/phone-client.cjs"))
        .arg(format!("--user-data-dir={}", profile.display()))
        .env_remove("ELECTRON_RUN_AS_NODE")
        .env("PHONE_TEST_ENGINE", &world.base)
        .env("PHONE_TEST_KEY", KEY)
        .env("PHONE_TEST_WORK", work.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    // Hold both Echo turns after their initial fragment until the UI has
    // observed them. This pipe is private to the test process and Electron main.
    let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut released = false;
    let run = async {
        while let Some(line) = output.next_line().await? {
            if line == "ECHO_CONTINUE" && !released {
                released = true;
                // A second project arrives while both conversations are active.
                // Planning a task there must not add another agent prompt.
                world.project("Tablet").await;
                world.agent.go_on();
                world.agent.go_on();
                continue;
            }
            println!("{line}");
        }
        child.wait().await
    };
    let result = tokio::time::timeout(Duration::from_secs(120), run).await;
    if !matches!(result, Ok(Ok(_))) {
        let _ = child.kill().await;
    }
    let remaining = world.native(Method::GET, &format!("{path}/terminals"), None).await;
    world.close().await;
    assert!(result.expect("phone client timed out").unwrap().success());
    assert!(released, "the phone never saw both streaming turns");
    assert_eq!(remaining.ok()["terminals"], json!([]), "a phone terminal outlived revocation");
    // Deliberately leave follow-up drafts in the UI. Only explicit sends may
    // reach Echo, exactly once each, after the fixture's initial greeting.
    let prompts = world.agent.prompts();
    let texts: Vec<_> = prompts.iter().map(|text| session::Envelope::decode(text).text).collect();
    assert_eq!(texts, ["hi", brief, first, second]);
}
