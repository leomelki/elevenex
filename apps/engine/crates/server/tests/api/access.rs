use crate::{
    agent::Echo,
    world::{KEY, ORIGIN, SCOPE, World, config},
};
use http::{Method, StatusCode};
use serde_json::json;
use server::Engine;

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
