//! What works in a checkout beside conversations: terminals, the editor and
//! documents.

use crate::{
    browser::Agent,
    world::{KEY, World},
};
use base64::{Engine, prelude::BASE64_STANDARD};
use http::Method;
use serde_json::{Value, json};

impl World {
    pub async fn machine(&self, method: Method, path: &str, body: Value) -> crate::world::Reply {
        self.native(method, path, Some(body)).await
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_terminal_for_a_person() {
    let mut world = World::new().await;
    let (_, repo) = world.project("Shell").await;
    let task = world.task(repo, "Shell").await;
    let path = format!("/api/desktop-workspace/tasks/{task}/terminals");

    // Not for windows, and not for whoever happens to be on this machine.
    assert_eq!(world.get(&path).await.status, 404);
    let stranger = world.request(Method::GET, &path, None);
    assert_eq!(world.receive(stranger).await.status, 403);

    let size = json!({ "cols": 100, "rows": 30 });
    let new = json!({ "owner": "window", "integration": false, "size": size });
    let row = world.machine(Method::POST, &path, new).await.ok();
    let id = row["id"].as_i64().unwrap();
    let listed = world.native(Method::GET, &path, None).await.ok();
    assert_eq!((&listed["terminals"][0]["id"], &listed["scripts"]), (&json!(id), &json!([])));

    let socket = format!("{path}/{id}/view");
    assert!(world.connect(&socket, None).await.err().unwrap().contains("403"));
    let wrong = format!("/api/desktop-workspace/tasks/{}/terminals/{id}/view", task + 1);
    assert!(world.connect(&wrong, Some(KEY)).await.err().unwrap().contains("404"));

    let mut view = world.terminal(task, id, "").await;
    view.say(json!({ "type": "focus" })).await;
    view.say(json!({ "type": "input", "sequence": 1, "data": "echo so-$((40+2))\r" })).await;
    let (mut output, mut accepted, mut at) = (String::new(), false, 0);
    // Windows' own shells do not calculate like that, but they do echo.
    while !(output.contains("so-") && accepted) {
        let (message, data) = view.hear().await.unwrap();
        output.push_str(&String::from_utf8_lossy(&data));
        match message["type"].as_str().unwrap() {
            "output" | "snapshot" => {
                let end = message["at"].as_u64().unwrap()
                    + if message["type"] == "output" { data.len() as u64 } else { 0 };
                at = end.max(at);
                view.say(json!({ "type": "drawn", "at": at })).await;
            }
            "accepted" => accepted = true,
            _ => {}
        }
    }
    drop(view);

    // Shown again, from where the first view stopped.
    let generation = row["generation"].as_str().unwrap();
    let mut view = world.terminal(task, id, &format!("generation={generation}&after={at}")).await;
    let excerpt = format!("{path}/{id}/context?generation={generation}");
    let excerpt = world.native(Method::GET, &excerpt, None).await.ok();
    assert!(excerpt["text"].as_str().unwrap().contains("so-"), "{excerpt}");

    let owner = "/api/desktop-workspace/terminal-owners/window";
    assert_eq!(world.native(Method::DELETE, owner, None).await.ok()["accepted"], true);
    let mut last = Value::Null;
    while let Some((message, _)) = view.hear().await {
        last = message;
    }
    assert_eq!(last["type"], "closed");
    let listed = world.native(Method::GET, &path, None).await.ok();
    assert_eq!(listed["terminals"], json!([]));
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_editor_works_in_one_state_of_the_checkout() {
    let mut world = World::new().await;
    let (_, repo) = world.project("Editor").await;
    let task = world.task(repo, "Edit").await;
    let folder = world.checkout(task).await;
    let base = format!("/api/code-workspaces/{task}");
    assert_eq!(world.get(&base).await.status, 404, "windows go through the desktop");
    let about = world.native(Method::GET, &base, None).await.ok();
    let identity = about["identity"].as_str().unwrap().to_owned();
    let call = async |op: &str, mut body: Value| {
        body["identity"] = json!(identity);
        world.machine(Method::POST, &format!("{base}/{op}"), body).await
    };

    let page = call("directory", json!({ "path": "/" })).await.ok();
    let names: Vec<_> =
        page["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap()).collect();
    assert_eq!((names, &page["next"]), (vec!["README.md", "src"], &Value::Null));
    let first = call("changes", json!({ "after": 0 })).await.ok();
    assert_eq!((&first["reset"], &first["taskName"]), (&json!(true), &json!("Edit")));

    let file = call("read", json!({ "path": "/README.md" })).await.ok();
    let encode = |text: &str| BASE64_STANDARD.encode(text);
    assert_eq!(
        file["content"],
        encode(&std::fs::read_to_string(folder.join("README.md")).unwrap())
    );
    let edit = |text: &str| json!({ "path": "/README.md", "content": encode(text), "revision": file["revision"] });
    call("write", edit("mine\n")).await.ok();
    let conflict = call("write", edit("theirs\n")).await;
    assert_eq!(
        (conflict.status.as_u16(), &conflict.json()["code"]),
        (409, &json!("file-conflict"))
    );
    assert_eq!(std::fs::read(folder.join("README.md")).unwrap(), b"mine\n");
    assert_eq!(call("write", json!({ "path": "/x", "content": "" })).await.status, 400);
    for path in ["/../outside", "/.git/config", "/src/../../x"] {
        let refused = call("read", json!({ "path": path })).await.status.as_u16();
        assert!([400, 403].contains(&refused), "{path}: {refused}");
    }

    let mut seen = first;
    while seen["paths"] != json!(["/"]) || seen["reset"] == true {
        seen = call("changes", json!({ "after": seen["sequence"] })).await.ok();
    }

    call("mkdir", json!({ "path": "/notes" })).await.ok();
    assert_eq!(call("mkdir", json!({ "path": "/notes" })).await.json()["code"], "target-exists");
    call("rename", json!({ "path": "/README.md", "target": "/notes/a.md" })).await.ok();
    let found = call("filenames", json!({ "query": "a.md" })).await.ok();
    assert_eq!(found["paths"][0], "/notes/a.md", "{found}");
    let mut hits = call("search", json!({ "query": "MINE" })).await.ok();
    let mut rows = hits["rows"].as_array().unwrap().clone();
    while hits["done"] != true {
        hits = call("search-page", json!({ "id": hits["id"] })).await.ok();
        rows.extend(hits["rows"].as_array().unwrap().iter().cloned());
    }
    assert_eq!((&rows[0]["path"], &rows[0]["text"]), (&json!("/notes/a.md"), &json!("mine")));

    let outside = world.folder.path().join("outside.txt");
    std::fs::write(&outside, "elsewhere").unwrap();
    let link = call("link-resolve", json!({ "path": outside })).await.ok();
    assert_eq!((&link["kind"], &link["name"]), (&json!("external"), &json!("outside.txt")));
    let open = json!({ "grant": link["grant"], "path": "/" });
    assert_eq!(call("link-read", open).await.ok()["content"], encode("elsewhere"));
    let guess = json!({ "grant": "0".repeat(64), "path": "/" });
    assert_eq!(call("link-read", guess).await.status, 404);
    let inside = call("link-resolve", json!({ "path": "notes/a.md:1:2" })).await.ok();
    assert_eq!((&inside["kind"], &inside["column"]), (&json!("workspace"), &json!(2)));

    let sent = "x".repeat(400_000);
    let begin = json!({ "path": "/big.txt", "size": sent.len(), "revision": null });
    let id = call("upload-begin", begin).await.ok()["id"].clone();
    for offset in [0, 256 * 1024] {
        let part = &sent[offset..(offset + 256 * 1024).min(sent.len())];
        let part = json!({ "id": id, "offset": offset, "content": encode(part) });
        call("upload-chunk", part).await.ok();
    }
    call("upload-commit", json!({ "id": id })).await.ok();
    let stat = call("transfer-stat", json!({ "path": "/big.txt" })).await.ok();
    assert_eq!(stat["size"], 400_000);
    let part = json!({ "path": "/big.txt", "offset": 262_144, "revision": stat["revision"] });
    assert_eq!(call("transfer-read", part).await.ok()["offset"], 400_000);
    assert_eq!(call("upload-commit", json!({ "id": id })).await.status, 409);

    // Another branch is another workspace: nothing is saved into it unseen.
    let switched = std::process::Command::new("git")
        .current_dir(&folder)
        .args(["switch", "-q", "-c", "other"])
        .status()
        .unwrap();
    assert!(switched.success());
    let stale = call("write", json!({ "path": "/y", "content": "", "revision": null })).await;
    assert_eq!((stale.status.as_u16(), &stale.json()["code"]), (409, &json!("workspace-changed")));
    let again = world.native(Method::GET, &base, None).await.ok();
    assert_eq!(again["branch"], "other");
    assert_eq!(again["storageIdentity"], about["storageIdentity"]);

    // An open editor does not keep the task from being closed.
    call("changes", json!({ "after": 0 })).await;
    let finish = format!("/api/desktop-workspace/tasks/{task}/finish");
    let finished = world.post(finish, json!({ "confirmStop": false })).await.ok();
    assert_eq!(finished["state"], "finished");
    assert!(!world.native(Method::GET, &base, None).await.status.is_success());
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_agent_is_known_by_its_token_and_gets_nothing_else() {
    let mut world = World::new().await;
    let post = async |path: &str, token: &str| {
        let list = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" });
        let mut request = world.request(Method::POST, path, Some(list));
        let bearer = format!("Bearer {token}").parse().unwrap();
        request.headers_mut().insert("authorization", bearer);
        world.receive(request).await
    };
    assert_eq!(post("/api/mcp", KEY).await.status, 401);
    assert_eq!(world.native(Method::POST, "/api/mcp", Some(json!({}))).await.status, 401);

    let (_, repo) = world.project("Agent").await;
    let task = world.task(repo, "Agent").await;
    let session = world.session(task).await;
    let chat = format!("/api/desktop-workspace/tasks/{task}/sessions/{session}/chat");
    let say = json!({ "type": "send", "text": "wait", "queue": false, "deliveryId": crate::chat::uuid() });
    world.post(&chat, say).await.ok();
    let token = world.agent.launches()[0].mcp.clone().unwrap().token;
    let tools = post("/api/mcp", &token).await.ok();
    assert!(tools["result"]["tools"].as_array().unwrap().len() > 20, "{tools}");
    let mut listen = world.request(Method::GET, "/api/mcp", None);
    listen.headers_mut().insert("authorization", format!("Bearer {token}").parse().unwrap());
    assert_eq!(world.receive(listen).await.status, 405);
    let mut page = world.request(Method::POST, "/api/mcp", Some(json!({})));
    page.headers_mut().insert("authorization", format!("Bearer {token}").parse().unwrap());
    page.headers_mut().insert("origin", "http://localhost:3000".parse().unwrap());
    assert_eq!(world.receive(page).await.status, 401, "a web page is not an agent");
    assert_eq!(post("/api/desktop-workspace/projects", &token).await.status, 403);
    world.agent.go_on();
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_document_an_agent_saved_reaches_the_person() {
    let mut world = World::new().await;
    let (_, repo) = world.project("Documents").await;
    let task = world.task(repo, "Write it down").await;
    let session = world.session(task).await;
    let chat = format!("/api/desktop-workspace/tasks/{task}/sessions/{session}/chat");
    let say =
        json!({ "type": "send", "text": "hi", "queue": false, "deliveryId": crate::chat::uuid() });
    world.post(&chat, say).await.ok();
    let token = world.agent.launches()[0].mcp.clone().unwrap().token;
    let page = world.get("/api/desktop-workspace/tasks").await.ok();
    let mut changes = world.changes(page["changes"].as_str(), "").await;

    let save = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
        "name": "save_task_artefact", "arguments": {
            "id": "plan", "title": "The plan", "format": "markdown", "content": "# Plan\n\nDo it.\n" } } });
    let mut request = world.request(Method::POST, "/api/mcp", Some(save));
    request.headers_mut().insert("authorization", format!("Bearer {token}").parse().unwrap());
    let saved = world.receive(request).await.ok();
    assert_ne!(saved["result"]["isError"], true, "{saved}");

    while changes.next().await["artefacts"] != json!([task]) {}
    let list = format!("/api/desktop-workspace/tasks/{task}/artefacts");
    assert_eq!(world.get(&list).await.status, 404, "windows go through the desktop");
    let page = world.native(Method::GET, &list, None).await.ok();
    assert_eq!((&page["items"][0]["id"], &page["next"]), (&json!("plan"), &Value::Null));
    let document = world.native(Method::GET, &format!("{list}/plan"), None).await.ok();
    assert_eq!(document["content"], "# Plan\n\nDo it.\n");
    assert_eq!(document["artefact"]["bytes"], 15);
    let versions = world.native(Method::GET, &format!("{list}/plan/versions"), None).await.ok();
    assert_eq!(versions["items"].as_array().unwrap().len(), 1);
    assert_eq!(world.native(Method::GET, &format!("{list}/other"), None).await.status, 404);
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_task_is_closed_after_the_conversation_that_asked_for_it() {
    let mut world = World::new().await;
    let (_, repo) = world.project("Closing").await;
    let task = world.task(repo, "Close me").await;
    let session = world.session(task).await;
    let chat = format!("/api/desktop-workspace/tasks/{task}/sessions/{session}/chat");
    let say = json!({ "type": "send", "text": "wait, then close this task", "queue": false,
                      "deliveryId": crate::chat::uuid() });
    world.post(&chat, say).await.ok();
    let token = world.agent.launches()[0].mcp.clone().unwrap().token;
    let ask = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
        "name": "finish_task", "arguments": { "taskId": task, "userRequested": true } } });
    let mut request = world.request(Method::POST, "/api/mcp", Some(ask));
    request.headers_mut().insert("authorization", format!("Bearer {token}").parse().unwrap());
    let asked = world.receive(request).await.ok();
    assert_ne!(asked["result"]["isError"], true, "{asked}");

    let state = async || {
        let task = world.get(format!("/api/desktop-workspace/tasks/{task}")).await.ok();
        task["state"].as_str().unwrap().to_owned()
    };
    assert_eq!(state().await, "ready", "its agent is still talking");
    let counts = world.get("/api/desktop-workspace/projects").await.ok();
    assert_eq!(counts["activity"]["running"], 1, "{counts}");
    world.agent.go_on();
    world.until(task, "finished").await;
    world.close().await;
}

/// The person let agents do anything elsewhere. One that has to ask makes a task
/// and could write to its first conversation.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_task_an_agent_makes_is_no_freer_than_the_agent() {
    let mut world = World::new().await;
    let (_, repo) = world.project("Limits").await;
    let task = world.task(repo, "Limits").await;
    let (agent, _) = Agent::start(&world, task).await;
    let another = async || {
        let made = world.post("/api/desktop-workspace/sessions", json!({ "taskId": task })).await;
        made.ok()["id"].as_i64().unwrap()
    };
    let trusted = another().await;
    let chat = format!("/api/desktop-workspace/tasks/{task}/sessions/{trusted}/chat");
    let anything = json!({ "type": "permission-mode", "mode": "bypassPermissions" });
    world.post(&chat, anything).await.ok();
    let say =
        json!({ "type": "send", "text": "hi", "queue": false, "deliveryId": crate::chat::uuid() });
    world.post(&chat, say).await.ok();

    let mode = async |session: Value| {
        let look = json!({ "sessionId": session });
        agent.call(&world, "session_status", look).await.unwrap()["permissionMode"].clone()
    };
    assert_eq!(mode(trusted.into()).await, "bypassPermissions");
    let new = json!({ "requestId": "1", "name": "Beside" });
    let made = agent.call(&world, "create_task", new).await.unwrap();
    assert_eq!(made["state"], "ready", "{made}");
    assert_ne!(mode(made["sessions"][0]["sessionId"].clone()).await, "bypassPermissions");
    // What a person makes begins as they last chose.
    assert_eq!(mode(another().await.into()).await, "bypassPermissions");
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn close_only_the_reviewed_terminal_in_its_task() {
    let mut world = World::new().await;
    let (_, repo) = world.project("Close").await;
    let task = world.task(repo, "Shells").await;
    let other = world.task(repo, "Other").await;
    let path = format!("/api/desktop-workspace/tasks/{task}/terminals");
    let create = json!({ "owner": "phone", "integration": false });
    let first = world.machine(Method::POST, &path, create.clone()).await.ok();
    let second = world.machine(Method::POST, &path, create).await.ok();
    let id = first["id"].as_i64().unwrap();
    let one = format!("{path}/{id}");
    let wrong = format!("/api/desktop-workspace/tasks/{other}/terminals/{id}");
    let close = json!({ "type": "close", "generation": first["generation"] });
    assert_eq!(world.post(&one, close.clone()).await.status, 404);
    assert_eq!(world.machine(Method::POST, &wrong, close.clone()).await.status, 404);
    assert_eq!(world.machine(Method::POST, &one, json!({"type":"close"})).await.status, 400);
    let stale = json!({ "type": "close", "generation": second["generation"] });
    let refused = world.machine(Method::POST, &one, stale).await;
    assert_eq!(refused.status, 409);
    assert_eq!(refused.json()["code"], "stale-terminal");
    let mut viewer = world.terminal(task, id, "").await;
    assert_eq!(world.machine(Method::POST, &one, close).await.ok()["accepted"], true);
    while viewer.hear().await.unwrap().0["type"] != "closed" {}
    let listed = world.native(Method::GET, &path, None).await.ok();
    assert_eq!(listed["terminals"].as_array().unwrap().len(), 1);
    assert_eq!(listed["terminals"][0]["generation"], second["generation"]);
    let legacy = format!("{path}/{}", second["id"]);
    assert_eq!(world.native(Method::DELETE, &legacy, None).await.ok()["accepted"], true);
    assert_eq!(world.native(Method::GET, &path, None).await.ok()["terminals"], json!([]));
    world.close().await;
}
