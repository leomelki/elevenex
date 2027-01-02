//! The browser of a task, for its agents and for the desktop. What runs in the
//! background here is the script `crates/browser` tests with.

use crate::world::{KEY, World};
use http::Method;
use serde_json::{Value, json};
use std::path::Path;

pub struct Agent {
    token: String,
}

impl Agent {
    pub async fn tools(&self, world: &World) -> Vec<Value> {
        let body = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"});
        let mut request = world.request(Method::POST, "/api/mcp", Some(body));
        request
            .headers_mut()
            .insert("authorization", format!("Bearer {}", self.token).parse().unwrap());
        world.receive(request).await.told()["result"]["tools"].as_array().unwrap().clone()
    }

    pub async fn launched(world: &World, count: usize) -> Self {
        tokio::time::timeout(std::time::Duration::from_secs(20), async {
            loop {
                if let Some(launch) = world.agent.launches().get(count - 1) {
                    return Self { token: launch.mcp.clone().unwrap().token };
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap()
    }

    pub async fn start(world: &World, task: i64) -> (Self, i64) {
        let session = world.session(task).await;
        let chat = format!("/api/desktop-workspace/tasks/{task}/sessions/{session}/chat");
        let say = json!({ "type": "send", "text": "hi", "queue": false, "deliveryId": crate::chat::uuid() });
        world.post(&chat, say).await.ok();
        let token = world.agent.launches().last().unwrap().mcp.clone().unwrap().token;
        (Self { token }, session)
    }
    /// What a tool answers: its data, or why not.
    pub async fn call(&self, world: &World, name: &str, arguments: Value) -> Result<Value, Value> {
        let report = (name == "worker_report" && arguments["status"] != "progress")
            .then(|| arguments["ticket"].as_str().map(str::to_owned))
            .flatten();
        let params = json!({ "name": name, "arguments": arguments });
        let call = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params });
        let mut request = world.request(Method::POST, "/api/mcp", Some(call));
        let bearer = format!("Bearer {}", self.token).parse().unwrap();
        request.headers_mut().insert("authorization", bearer);
        let reply = world.receive(request).await.told();
        let text = reply["result"]["content"][0]["text"].as_str().expect("an answer").to_owned();
        let mut said: Value = serde_json::from_str(&text).unwrap();
        if reply["result"]["isError"] == true {
            Err(said["error"].take())
        } else {
            if let Some(ticket) = report {
                world.agent.reported(&self.token, &ticket);
            }
            Ok(said["data"].take())
        }
    }
}

async fn world() -> World {
    let script = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../browser/tests/browsers/scripted-host.cjs")
        .canonicalize()
        .unwrap();
    // Node does not know Windows' longest way to write a path.
    let script = script.to_str().unwrap().trim_start_matches(r"\\?\").into();
    World::with_browser(browser::Program {
        script,
        node: None,
        ffmpeg: None,
        source: None,
        runtime: None,
        helper: None,
    })
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn agents_have_three_tools_for_it() {
    let mut world = world().await;
    let (_, repo) = world.project("Browser").await;
    let task = world.task(repo, "Browser").await;
    let (agent, session) = Agent::start(&world, task).await;

    let guide = agent.call(&world, "browser_run", json!({})).await.unwrap();
    assert!(guide["guide"].as_str().unwrap().contains("context.newPage()"));
    let said = agent.call(&world, "browser_run", json!({ "code": "say hello" })).await.unwrap();
    assert_eq!(said["value"], "hello");
    assert_eq!((&said["browser"], &said["watched"]), (&json!("background"), &json!(false)));
    let ports = agent.call(&world, "browser_run", json!({ "code": "heard" })).await.unwrap();
    assert!(ports["value"].to_string().contains("start"), "{ports}");

    let asked = agent.call(&world, "browser_run", json!({ "code": "request r1" })).await.unwrap();
    assert_eq!(asked["requests"][0]["sessionId"], session);
    let wait = json!({ "requestId": "r1", "timeoutMs": 9000 });
    let done = agent.call(&world, "browser_wait_user", wait).await.unwrap();
    assert_eq!(done["request"]["status"], "completed");
    assert_eq!(agent.call(&world, "browser_reset", json!({})).await.unwrap()["reset"], true);

    for (name, arguments, code) in [
        ("browser_run", json!({ "code": 1 }), "invalid-arguments"),
        ("browser_run", json!({ "code": "", "timeoutMs": 1 }), "invalid-arguments"),
        ("browser_run", json!({ "taskId": 1 }), "invalid-arguments"),
        ("browser_run", json!({ "code": "crash" }), "browser-crashed"),
        ("browser_wait_user", json!({ "requestId": "nobody's" }), "no-request"),
    ] {
        let refused = agent.call(&world, name, arguments.clone()).await.unwrap_err();
        assert_eq!(refused["code"], code, "{name} {arguments}: {refused}");
    }
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_desktop_does_the_work_while_its_browser_is_open() {
    let mut world = world().await;
    let (_, repo) = world.project("Desk").await;
    let task = world.task(repo, "Desk").await;
    let (agent, session) = Agent::start(&world, task).await;
    let root = format!("/api/desktop-browser/tasks/{task}");

    let about = world.native(Method::GET, &root, None).await.ok();
    assert_eq!(
        (&about["id"], &about["state"], &about["ports"]),
        (&json!(task), &json!("ready"), &json!([]))
    );
    assert_eq!(about["identity"].as_str().unwrap().len(), 64);
    assert_eq!(world.get(&root).await.status, 404, "windows go through the desktop");
    let session_of = |task: i64| format!("/api/desktop-browser/tasks/{task}/sessions/{session}");
    let other = world.task(repo, "Other").await;
    assert!(world.native(Method::GET, &session_of(task), None).await.status.is_success());
    assert_eq!(world.native(Method::GET, &session_of(other), None).await.status, 404);

    let jobs = format!("{root}/jobs?desktop=mine");
    assert!(world.connect(&jobs, None).await.err().unwrap().contains("403"));
    let mut desk = world.connect(&jobs, Some(KEY)).await.unwrap();
    assert_eq!(desk.hear().await.unwrap().0, json!({ "type": "ports", "ports": [] }));
    let (said, ()) = tokio::join!(
        agent.call(&world, "browser_run", json!({ "code": "buy()" })),
        async {
            let (job, _) = desk.hear().await.unwrap();
            assert_eq!(
                (&job["type"], &job["code"], &job["sessionId"]),
                (&json!("run"), &json!("buy()"), &json!(session))
            );
            desk.say(json!({ "type": "done", "id": job["id"], "result": { "sandboxId": "s", "value": 42 } })).await;
        }
    );
    let said = said.unwrap();
    assert_eq!(
        (&said["value"], &said["browser"], &said["watched"]),
        (&json!(42), &json!("desktop"), &Value::Null)
    );

    // Closing the task says goodbye, to whoever waits for that as well.
    let closed = format!("{root}/closed");
    let finish = async {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let path = format!("/api/desktop-workspace/tasks/{task}/finish");
        world.post(path, json!({ "confirmStop": true })).await.ok();
    };
    let (closed, ()) = tokio::join!(world.native(Method::GET, &closed, None), finish);
    assert_eq!(closed.ok()["closed"], true);
    assert_eq!(desk.hear().await, None);
    assert!(world.connect(&jobs, Some(KEY)).await.is_err());
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_desktop_elsewhere_looks_at_the_one_in_the_background() {
    let mut world = world().await;
    let (_, repo) = world.project("View").await;
    let task = world.task(repo, "View").await;
    let root = format!("/api/desktop-browser/runtime/tasks/{task}");
    let state = world.native(Method::GET, &format!("{root}/initial"), None).await.ok();
    assert_eq!(state["taskId"], task);

    let stream = format!("{root}/stream");
    assert!(world.connect(&stream, None).await.err().unwrap().contains("403"));
    let mut first = world.connect(&stream, Some(KEY)).await.unwrap();
    assert_eq!(first.hear().await.unwrap().0, "ports ");
    first.say(json!("hello")).await;
    assert_eq!(first.hear().await.unwrap().0, "echo \"hello\"");
    let mut second = world.connect(&stream, Some(KEY)).await.unwrap();
    assert_eq!(second.hear().await.unwrap().0, "ports ");
    assert_eq!(first.hear().await, None);
    world.close().await;
    assert_eq!(second.hear().await, None);
}
