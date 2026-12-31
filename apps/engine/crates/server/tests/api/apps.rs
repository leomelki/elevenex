//! Apps of a task, for its agents and for the desktop. The helper here is the
//! script `crates/apps` tests with.

use crate::{
    browser::Agent,
    world::{KEY, World},
};
use http::Method;
use serde_json::{Value, json};
use std::path::Path;

pub(super) async fn program() -> ::apps::Program {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../apps/tests/helper.mjs");
    let script = script.canonicalize().unwrap();
    // Node does not know Windows' longest way to write a path.
    let script = script.to_str().unwrap().trim_start_matches(r"\\?\").to_owned();
    let helper = proc::Environment::current().find("node").await.expect("these tests need Node.js");
    let system = ::apps::System::Windows;
    ::apps::Program { system, helper, before: vec![script.into()], ffmpeg: None }
}

async fn world() -> World {
    World::with_apps(program().await).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn agents_start_apps_and_follow_them() {
    let mut world = world().await;
    let (_, repo) = world.project("Apps").await;
    let task = world.task(repo, "Apps").await;
    let (agent, session) = Agent::start(&world, task).await;

    let start = |id: &str, act: &str| json!({ "requestId": id, "argv": ["node", act] });
    let row = agent.call(&world, "start_app", start("a", "stay")).await.unwrap();
    assert_eq!(
        (&row["state"], &row["window"], &row["name"]),
        (&json!("running"), &json!(true), &json!("node stay")),
        "{row}"
    );
    let id = row["app"].as_str().unwrap();
    assert_eq!(row["link"], format!("[Open app](elevenex-app:{id})"));
    let again = agent.call(&world, "start_app", start("a", "stay")).await.unwrap();
    assert_eq!(again["app"], id);

    let output = json!({ "app": id, "cursor": 0, "waitSeconds": 20 });
    let printed = agent.call(&world, "read_app_output", output).await.unwrap();
    assert_eq!(printed["text"], format!("run {id}\n"));
    let seen = json!({ "app": id, "picture": true });
    assert_eq!(agent.call(&world, "get_app", seen).await.unwrap()["noPicture"], Value::Null);

    let listed = world.native(Method::GET, &apps(task, ""), None).await.ok();
    assert_eq!(
        (&listed["apps"][0]["id"], &listed["apps"][0]["sessionId"]),
        (&json!(id), &json!(session))
    );
    // One that breaks brings along what it printed.
    let broken = agent.call(&world, "start_app", start("b", "exit:4")).await.unwrap();
    assert_eq!((&broken["state"], &broken["exitCode"]), (&json!("exited"), &json!(4)));
    assert!(broken["output"].as_str().unwrap().starts_with("run "), "{broken}");

    let stopped = agent.call(&world, "stop_app", json!({ "app": id })).await.unwrap();
    assert_eq!((&stopped["state"], &stopped["link"]), (&json!("stopped"), &Value::Null));
    let all = agent.call(&world, "list_apps", json!({})).await.unwrap();
    assert_eq!(all["apps"].as_array().unwrap().len(), 2);

    let other = world.task(repo, "Other").await;
    let (stranger, _) = Agent::start(&world, other).await;
    for (who, name, arguments, code) in [
        (&agent, "start_app", json!({ "requestId": "c" }), "invalid-arguments"),
        (&agent, "start_app", json!({ "requestId": "c", "argv": "x" }), "invalid-arguments"),
        (&agent, "start_app", start("a", "else"), "request-reused"),
        (&agent, "start_app", json!({ "requestId": "d", "argv": ["x"], "cwd": ".." }), "failed"),
        (
            &agent,
            "get_app",
            json!({ "app": id, "waitSeconds": 900, "waitFor": "end" }),
            "invalid-arguments",
        ),
        (&stranger, "get_app", json!({ "app": id }), "unknown-app"),
        (&stranger, "stop_app", json!({ "app": id }), "unknown-app"),
    ] {
        match who.call(&world, name, arguments.clone()).await {
            Err(refused) => assert_eq!(refused["code"], code, "{name} {arguments}: {refused}"),
            Ok(row) => assert_eq!(row["state"], code, "{name} {arguments}: {row}"),
        }
    }
    world.close().await;
}

fn apps(task: i64, rest: &str) -> String {
    format!("/api/desktop-workspace/tasks/{task}/apps{rest}")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_person_allows_looks_and_acts() {
    let mut world = world().await;
    let (_, repo) = world.project("Apps").await;
    let task = world.task(repo, "Apps").await;
    let (agent, _) = Agent::start(&world, task).await;
    assert_eq!(world.get(apps(task, "")).await.status, 404, "windows go through the desktop");

    // The machine is not ready at first.
    let blocked = json!({ "requestId": "a", "argv": ["node", "blocked"], "name": "Mine" });
    let row = agent.call(&world, "start_app", blocked).await.unwrap();
    assert_eq!(row["state"], "asking");
    assert!(row["problem"].as_str().unwrap().contains("Sign in to Windows"), "{row}");
    let id = row["app"].as_str().unwrap();
    let act = async |what: &str| {
        world.machine(Method::POST, &apps(task, &format!("/{id}")), json!({ "type": what })).await
    };
    assert_eq!(act("again").await.json()["code"], "still-running");
    act("allow").await.ok();
    let until = json!({ "app": id, "waitFor": "window" });
    assert_eq!(agent.call(&world, "get_app", until).await.unwrap()["state"], "running");
    assert_eq!(act("allow").await.json()["code"], "already-decided");
    assert_eq!(act("explode").await.status, 400);

    let view = apps(task, &format!("/{id}/view"));
    assert!(world.connect(&view, None).await.err().unwrap().contains("403"));
    let mut eyes = world.connect(&view, Some(KEY)).await.unwrap();
    assert_eq!(eyes.hear().await.unwrap().0, json!({ "sight": "starting" }));
    let (_, picture) = eyes.hear().await.unwrap();
    assert_eq!(picture[..13], [0, 0, 0, 1, 0, 0, 0, 1, 2, 128, 1, 224, 1]);
    assert_eq!(eyes.hear().await.unwrap().0, json!({ "sight": "live" }));
    eyes.say(json!({ "seen": 1 })).await;
    let text = json!({ "kind": "text", "text": "hi" });
    eyes.say(json!({ "scene": 1, "input": text })).await;
    let output = apps(task, &format!("/{id}/output?after=0"));
    loop {
        let printed = world.native(Method::GET, &output, None).await.ok();
        if printed["text"].as_str().unwrap().contains("text 1 00680069") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }

    // Finishing the task ends the app, and whoever looks hears of it.
    let path = format!("/api/desktop-workspace/tasks/{task}/finish");
    world.post(path, json!({ "confirmStop": true })).await.ok();
    while eyes.hear().await.is_some() {}
    let listed = world.native(Method::GET, &apps(task, ""), None).await.ok();
    assert_eq!(listed["apps"][0]["state"], "stopped");
    act("again").await.status.is_client_error().then_some(()).expect("the task is closed");
    world.close().await;
}
