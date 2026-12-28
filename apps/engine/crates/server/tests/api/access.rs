use crate::{
    agent::Echo,
    world::{KEY, ORIGIN, SCOPE, World, config},
};
use http::{Method, StatusCode};
use serde_json::json;
use server::Engine;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};

/// Wait for authentication before ending the credential, without racing a sleep.
async fn begin(world: &World, route: &str, headers: &str, body: &str) -> TcpStream {
    let address = world.engine.as_ref().unwrap().address().unwrap();
    let mut stream = TcpStream::connect(address).await.unwrap();
    let head = format!(
        "{route} HTTP/1.1\r\nHost: {address}\r\n{headers}\r\nExpect: 100-continue\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await.unwrap();
    let mut ready = [0; 25];
    tokio::time::timeout(std::time::Duration::from_secs(5), stream.read_exact(&mut ready))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&ready, b"HTTP/1.1 100 Continue\r\n\r\n");
    stream
}

async fn finish(mut stream: TcpStream, body: &str) -> String {
    stream.write_all(body.as_bytes()).await.unwrap();
    let mut response = String::new();
    tokio::time::timeout(std::time::Duration::from_secs(5), stream.read_to_string(&mut response))
        .await
        .unwrap()
        .unwrap();
    response
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn revoking_a_window_during_upload_prevents_the_change() {
    let mut world = World::new().await;
    let (project, _) = world.project("Original").await;
    let path = format!("PATCH /api/client/v1/desktop-workspace/projects/{project}");
    let headers = format!(
        "Origin: {ORIGIN}\r\nX-Elevenex-Client-Scope: {SCOPE}\r\nX-Elevenex-Client-Token: {}",
        world.token
    );
    let body = r#"{"name":"Changed"}"#;
    let stream = begin(&world, &path, &headers, body).await;
    let mut end = world.native_request(Method::DELETE, "/api/desktop-client/sessions", None);
    end.headers_mut().insert("x-elevenex-client-token", world.token.parse().unwrap());
    assert_eq!(world.receive(end).await.status, 204);
    let response = finish(stream, body).await;
    world.restart().await;
    let saved = world.get(format!("/api/desktop-workspace/projects/{project}")).await.ok();
    assert_eq!(saved["project"]["name"], "Original");
    assert!(response.starts_with("HTTP/1.1 403"), "{response}");
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stopping_an_agent_during_upload_prevents_the_call() {
    let mut world = World::new().await;
    let (_, repo) = world.project("Upload").await;
    let task = world.task(repo, "Task").await;
    let session = world.session(task).await;
    let path = format!("/api/desktop-workspace/tasks/{task}/sessions/{session}");
    let send =
        json!({"type":"send", "text":"wait", "queue":false, "deliveryId": crate::chat::uuid()});
    world.post(format!("{path}/chat"), send).await.ok();
    let token = world.agent.launches()[0].mcp.clone().unwrap().token;
    let headers = format!("Authorization: Bearer {token}");
    let body = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
    let stream = begin(&world, "POST /api/mcp", &headers, body).await;
    world.post(format!("{path}/archive"), json!({"confirmStop":true})).await.ok();
    let response = finish(stream, body).await;
    assert!(response.starts_with("HTTP/1.1 403"), "{response}");
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn says_that_it_is_there_and_more_to_those_it_knows() {
    let mut world = World::new().await;
    let anyone = world.receive(world.request(Method::GET, "/api/info", None)).await;
    assert_eq!(anyone.ok(), json!({ "backendSha": "1234567890".repeat(4) }));
    assert_eq!(anyone.headers["cache-control"], "no-store");
    let health = world.receive(world.request(Method::GET, "/health", None)).await;
    assert_eq!(health.status, StatusCode::NO_CONTENT);

    let native = world.native(Method::GET, "/api/info", None).await.ok();
    assert!(native["machineId"].is_string());
    let window = world.get("/api/info").await;
    assert_eq!(window.ok(), native);
    assert_eq!(window.headers["access-control-allow-origin"], ORIGIN);
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_engine_per_data_folder_and_the_same_machine_after_a_restart() {
    let mut world = World::new().await;
    let machine = world.native(Method::GET, "/api/info", None).await.ok()["machineId"].clone();
    let second = Engine::start(config(&world.folder.path().join("data"), &Echo::new())).await;
    let error = second.err().expect("a second engine must not start");
    assert!(error.has_code("data-in-use"), "{error:?}");
    world.restart().await;
    let again = world.native(Method::GET, "/api/info", None).await.ok()["machineId"].clone();
    assert_eq!(machine, again);
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn windows_need_their_origin_token_and_scope() {
    let mut world = World::new().await;
    let status = async |change: &dyn Fn(&mut http::HeaderMap)| {
        let mut request = world.window_request(&world.token, Method::GET, "/api/info", None);
        change(request.headers_mut());
        world.receive(request).await.status
    };
    let set = |name: &'static str, value: &'static str| {
        move |headers: &mut http::HeaderMap| {
            headers.insert(name, value.parse().unwrap());
        }
    };
    assert_eq!(status(&|_| {}).await, 200);
    assert_eq!(status(&set("origin", "null")).await, 403);
    assert_eq!(status(&|headers| drop(headers.remove("origin"))).await, 403);
    assert_eq!(status(&set("x-elevenex-client-token", KEY)).await, 401);
    assert_eq!(status(&set("x-elevenex-client-scope", "stale")).await, 403);
    // The desktop's own key is worth nothing to a page.
    assert_eq!(
        status(&|headers| {
            headers.remove("x-elevenex-client-token");
            headers.insert("x-elevenex-key", KEY.parse().unwrap());
        })
        .await,
        401
    );

    let mut request = world.native_request(Method::DELETE, "/api/desktop-client/sessions", None);
    request.headers_mut().insert("x-elevenex-client-token", world.token.parse().unwrap());
    assert_eq!(world.receive(request).await.status, 204);
    assert_eq!(status(&|_| {}).await, 401);
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_the_desktop_itself_opens_windows() {
    let mut world = World::new().await;
    let body = json!({ "scopeId": SCOPE, "role": "workspace" });
    let path = "/api/desktop-client/sessions";
    let stranger = world.request(Method::POST, path, Some(body.clone()));
    assert_eq!(world.receive(stranger).await.status, 403);
    for (name, value) in [("origin", ORIGIN), ("sec-fetch-site", "same-origin")] {
        let mut page = world.native_request(Method::POST, path, Some(body.clone()));
        page.headers_mut().insert(name, value.parse().unwrap());
        assert_eq!(world.receive(page).await.status, 403, "{name}");
    }
    let window = world.window_request(&world.token, Method::POST, path, Some(body));
    assert_eq!(world.receive(window).await.status, 404);
    let odd = json!({ "scopeId": "x", "role": "workspace" });
    assert_eq!(world.native(Method::POST, path, Some(odd)).await.status, 400);
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn preflights_name_what_is_allowed() {
    let mut world = World::new().await;
    let ask = async |path: &str, names: &str| {
        let mut request = world.request(Method::OPTIONS, path, None);
        let headers = request.headers_mut();
        headers.insert("origin", ORIGIN.parse().unwrap());
        headers.insert("access-control-request-method", "GET".parse().unwrap());
        headers.insert("access-control-request-headers", names.parse().unwrap());
        world.receive(request).await
    };
    let known = "X-Elevenex-Client-Token, X-Elevenex-Client-Scope";
    let reply = ask("/api/client/v1/info", known).await;
    assert_eq!(reply.status, 204);
    assert_eq!(reply.headers["access-control-allow-origin"], ORIGIN);
    assert_eq!(ask("/api/client/v1/info", "X-Elevenex-Key").await.status, 403);
    assert_eq!(ask("/api/client/v1/mcp", known).await.status, 404);
    world.close().await;
}
