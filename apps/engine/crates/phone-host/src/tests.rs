//! Disposable loopback WebView and duplex engine. No accounts, keys or external services.
#![allow(clippy::unwrap_used)] // Test fixture failures should stop at the failing wire assertion.
use super::*;
mod export_tests;
mod viewers;
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt, stream};
use http::{HeaderMap, StatusCode, request::Builder};
use http_body_util::{BodyExt, Full};
use tokio::net::TcpStream;
use tokio_tungstenite::{
    WebSocketStream, client_async,
    tungstenite::{
        Message, client::IntoClientRequest, handshake::derive_accept_key, protocol::Role,
    },
};

const SESSION: &str = "/api/desktop-client/sessions";
const TASK: &str = "api/desktop-workspace/tasks/4";
const ID: &str = "10234567-89ab-4def-b012-3456789abcde";
const PAGE: &str = "api/desktop-browser/runtime/tasks/4";
fn terminal() -> Value {
    json!({"id":2,"taskId":4,"generation":ID,"title":"Shell","status":"running","alive":true,"cwd":"/task","services":[],"canRerun":false,"integration":"active","unread":false,"owner":"must stay private"})
}
fn browser() -> Value {
    json!({"taskId":4,"tabs":[],"active":null,"picked":null,"picking":false,"revision":1,"ports":[],"privacy":"content-withheld","webAuthnRequest":"private"})
}
struct Call {
    path: String,
    method: http::Method,
    headers: HeaderMap,
    body: Value,
}
type BrowserPeer = WebSocketStream<TokioIo<hyper::upgrade::Upgraded>>;
#[derive(Default)]
struct Fixture {
    browser_peer: Mutex<Option<tokio::sync::oneshot::Sender<BrowserPeer>>>,
    calls: Mutex<Vec<Call>>,
    report: Mutex<Option<Value>>,
    report_waiting: tokio::sync::Notify,
    report_release: tokio::sync::Notify,
    inputs: Mutex<Vec<Value>>,
    jobs: TaskTracker,
    delay_grant: AtomicBool,
    grant_waiting: tokio::sync::Notify,
    grant_release: tokio::sync::Notify,
    invalid_expiry: AtomicBool,
}
impl Fixture {
    fn connect(self: &Arc<Self>) -> io::Result<tokio::io::DuplexStream> {
        let (client, server) = tokio::io::duplex(8192);
        let fixture = self.clone();
        self.jobs.spawn(async move {
            let service = service_fn(move |request| fixture.clone().answer(request));
            let _ = http1::Builder::new()
                .serve_connection(TokioIo::new(server), service)
                .with_upgrades()
                .await;
        });
        Ok(client)
    }
    async fn answer(self: Arc<Self>, mut req: Request<Incoming>) -> io::Result<Reply> {
        let path = req.uri().to_string();
        let method = req.method().clone();
        let headers = req.headers().clone();
        let upgrade =
            if headers.contains_key("upgrade") { Some(hyper::upgrade::on(&mut req)) } else { None };
        let body = req.into_body().collect().await.unwrap().to_bytes();
        let body =
            if body.is_empty() { Value::Null } else { serde_json::from_slice(&body).unwrap() };
        self.calls.lock().push(Call {
            path: path.clone(),
            method: method.clone(),
            headers: headers.clone(),
            body,
        });
        if let Some(upgrade) = upgrade {
            let seen = self.clone();
            self.jobs.spawn(async move {
                let stream = TokioIo::new(upgrade.await.unwrap());
                let mut ws = WebSocketStream::from_raw_socket(stream, Role::Server, None).await;
                if path.contains("desktop-browser")
                    && let Some(peer) = seen.browser_peer.lock().take()
                {
                    let _ = peer.send(ws);
                    return;
                }
                while let Some(Ok(Message::Text(data))) = ws.next().await {
                    let input: Value = serde_json::from_str(&data).unwrap();
                    seen.inputs.lock().push(input.clone());
                    let reply = if path.contains("terminals") {
                        let row =
                            json!({"type":"row","row":terminal(),"owner":"hidden"}).to_string();
                        Message::binary(
                            [&(row.len() as u32).to_le_bytes()[..], row.as_bytes()].concat(),
                        )
                    } else if path.contains("apps") {
                        Message::text(r#"{"sight":"live","private":true}"#)
                    } else {
                        Message::text(json!({"id":input["id"],"result":browser()}).to_string())
                    };
                    if ws.send(reply).await.is_err() {
                        break;
                    }
                }
            });
            return Ok(Response::builder()
                .status(101)
                .header("upgrade", "websocket")
                .header("connection", "Upgrade")
                .header(
                    "sec-websocket-accept",
                    derive_accept_key(headers["sec-websocket-key"].as_bytes()),
                )
                .body(Body::empty())
                .unwrap());
        }
        let mut status = 200;
        let value = match path.as_str() {
            SESSION if method == "POST" => {
                let n = self
                    .calls
                    .lock()
                    .iter()
                    .filter(|c| c.path == SESSION && c.method == "POST")
                    .count();
                if self.delay_grant.swap(false, Ordering::AcqRel) {
                    self.grant_waiting.notify_one();
                    self.grant_release.notified().await;
                }
                let lifetime =
                    if self.invalid_expiry.load(Ordering::Acquire) { 30_000 } else { 900_000 };
                json!({"token":format!("{n:064x}"),"expiresAt":jiff::Timestamp::now().as_millisecond()+lifetime})
            }
            SESSION => {
                status = 204;
                Value::Null
            }
            "/api/client/v1/info" => {
                json!({"backendSha":"b".repeat(40),"machineId":"private","imported":{}})
            }
            "/api/client/v1/desktop-workspace/events?task=4" => {
                let events =
                    stream::iter([Ok::<_, io::Error>(Bytes::from_static(b"id: 5\ndata: {}\n\n"))])
                        .chain(stream::pending());
                return Ok(Response::builder()
                    .header("content-type", "text/event-stream")
                    .body(Body::from_stream(events))
                    .unwrap());
            }
            "/api/client/v1/desktop-workspace/projects/1" => {
                status = 403;
                json!({"code":"denied","message":"Access denied.","token":"hidden"})
            }
            "/api/client/v1/desktop-workspace/projects/2" => {
                status = 307;
                Value::Null
            }
            "/api/client/v1/desktop-workspace/projects/3" => {
                status = 401;
                Value::Null
            }
            "/api/client/v1/desktop-workspace/tasks" => {
                return Err(io::Error::other("lost after dispatch"));
            }
            "/api/code-workspaces/4/read" => {
                json!({"revision":"a".repeat(64),"content":"SGk=","extra":"private"})
            }
            "/api/code-workspaces/4/write" => json!({"revision":"c".repeat(64)}),
            "/api/code-workspaces/4" => json!({"taskId":8}),
            "/api/desktop-workspace/tasks/4/terminals" => terminal(),
            "/api/desktop-workspace/tasks/4/terminals/3" => {
                status = 409;
                json!({"code":"stale-terminal","message":"This terminal was started anew."})
            }
            "/api/desktop-workspace/tasks/4/apps" => json!({"apps":[]}),
            "/api/desktop-workspace/tasks/4/artefacts/pinned?revision=7" => {
                if self.report.lock().is_none() {
                    self.report_waiting.notify_one();
                    self.report_release.notified().await;
                }
                self.report.lock().take().unwrap()
            }
            "/api/desktop-workspace/tasks/4/artefacts/notes?revision=2" => json!({"artefact":{
                "taskId":4,"id":"notes","revision":2,"entry":true,"format":"html","title":"Notes","folder":[],"parts":[],"bytes":8,
                "publishedAt":"2026-01-01T00:00:00.000Z","sessionId":null,"files":["private"]},"content":"<b>x</b>"}),
            "/api/desktop-browser/runtime/tasks/4/initial" => browser(),
            _ => json!({"accepted":true}),
        };
        Ok(Response::builder()
            .status(status)
            .header("content-type", "application/json")
            .header("location", "https://invalid.example")
            .header("set-cookie", "private=1")
            .header("access-control-allow-origin", "*")
            .body(if status == 204 { Body::empty() } else { Body::from(value.to_string()) })
            .unwrap())
    }
}
struct Phone {
    authority: CancellationToken,
    host: PhoneHost,
    launch: Launch,
    address: String,
    doc: String,
    engine: Arc<Fixture>,
}
impl Phone {
    async fn start(dir: &tempfile::TempDir, account: &str) -> Self {
        let engine = Arc::new(Fixture::default());
        let workspace = Workspace {
            account_id: account.into(),
            machine_id: "trusted-machine".into(),
            name: "Work".into(),
            backend_sha: "b".repeat(40),
            data_dir: dir.path().to_owned(),
        };
        let authority = CancellationToken::new();
        let source = engine.clone();
        let (host, launch) = PhoneHost::start(workspace, authority.clone(), move || {
            std::future::ready(source.connect())
        })
        .await
        .unwrap();
        let address =
            launch.url.strip_prefix("http://").unwrap().strip_suffix("/phone/").unwrap().to_owned();
        assert!(address.starts_with("127.0.0.1:"));
        assert!(validate::hex(&launch.header_value, 64));
        Self { authority, host, launch, address, doc: String::new(), engine }
    }
    fn request(&self, method: &str, path: &str) -> Builder {
        Request::builder()
            .method(method)
            .uri(path)
            .header("host", &self.address)
            .header("user-agent", USER_AGENT_SUFFIX)
    }
    fn api(&self, method: &str, path: &str) -> Builder {
        let req = self
            .request(method, path)
            .header("x-elevenex-phone", "1")
            .header("x-elevenex-document", &self.doc);
        if method == "GET" { req } else { req.header("origin", format!("http://{}", self.address)) }
    }
    async fn send(&self, mut req: Builder, value: Option<Value>) -> Response<Incoming> {
        let io = TcpStream::connect(&self.address).await.unwrap();
        let (mut client, driver) =
            hyper::client::conn::http1::handshake(TokioIo::new(io)).await.unwrap();
        self.engine.jobs.spawn(async move {
            let _ = driver.await;
        });
        let data = if let Some(v) = value {
            req = req.header("content-type", "application/json");
            Bytes::from(v.to_string())
        } else {
            Bytes::new()
        };
        let res = timeout(
            Duration::from_secs(5),
            client.send_request(req.body(Full::new(data)).unwrap()),
        )
        .await
        .unwrap()
        .unwrap();
        for header in ["set-cookie", "access-control-allow-origin", "location"] {
            assert!(!res.headers().contains_key(header));
        }
        assert_eq!(res.headers()["cache-control"], "no-store");
        res
    }
    async fn call(&self, method: &str, path: &str, body: Option<Value>, status: u16) -> Value {
        let res = self.send(self.api(method, path), body).await;
        assert_eq!(res.status(), status, "{method} {path}");
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        if bytes.is_empty() { Value::Null } else { serde_json::from_slice(&bytes).unwrap() }
    }
    async fn launch(&mut self) {
        let req = self.request("GET", "/phone/").header(LAUNCH_HEADER, &self.launch.header_value);
        let res = self.send(req, None).await;
        assert_eq!(res.status(), 200);
        let csp = res.headers()["content-security-policy"].to_str().unwrap().to_owned();
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let html = std::str::from_utf8(&bytes).unwrap();
        assert!(
            !html.contains(&self.launch.header_value) && !html.contains("__ELEVENEX_PHONE_NONCE__")
        );
        let doc = html
            .split("name=\"elevenex-connect\" content=\"")
            .nth(1)
            .unwrap()
            .split('"')
            .next()
            .unwrap();
        assert!(validate::hex(doc, 64) && doc != self.launch.header_value);
        assert!(
            csp.contains(&format!("ws://{}", self.address))
                && !csp.contains("unsafe")
                && !csp.contains(doc)
        );
        let nonce = csp.split("'nonce-").nth(1).unwrap().split('\'').next().unwrap();
        assert!(html.contains(nonce));
        self.doc = doc.into();
        if let Some((_, main)) = html.split_once("<script src=\"main-") {
            let chunk = main.split('"').next().unwrap();
            let path = format!("/main-{chunk}");
            let asset = self.send(self.request("GET", &path), None).await;
            assert_eq!(asset.status(), 200);
            assert!(
                asset.headers()["content-type"].to_str().unwrap().starts_with("text/javascript")
            );
            assert!(!asset.into_body().collect().await.unwrap().to_bytes().is_empty());
        }
    }
    async fn open(&self) -> String {
        let lease = self.call("POST", "/phone/open", Some(json!({})), 200).await;
        assert_eq!(lease["scope"]["environment"]["kind"], "remote");
        assert_eq!(lease["scope"]["environment"]["hostId"], lease["machineId"]);
        assert!(!lease.to_string().contains("trusted-machine"));
        validate::id(&lease["scope"]["id"]).unwrap().into()
    }
    async fn close(&self) {
        timeout(Duration::from_secs(3), self.host.close()).await.unwrap();
        self.engine.jobs.close();
        timeout(Duration::from_secs(3), self.engine.jobs.wait()).await.unwrap();
    }
}

#[tokio::test]
async fn terminal_close_forwards_only_the_reviewed_generation() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "a").await;
    p.launch().await;
    let scope = p.open().await;
    let path = format!("/phone/{scope}/{TASK}/terminals");
    let one = format!("{path}/2");
    for bad in [
        json!({"type":"close"}),
        json!({"type":"close","generation":"bad"}),
        json!({"type":"close","generation":ID,"owner":ID}),
        json!({"type":"close","generation":ID,"taskId":8}),
    ] {
        p.call("POST", &one, Some(bad), 400).await;
    }
    let close = json!({"type":"close","generation":ID});
    let stale = p.call("POST", &format!("{path}/3"), Some(close.clone()), 409).await;
    assert_eq!(stale["code"], "stale-terminal");
    assert_eq!(p.call("POST", &one, Some(close.clone()), 200).await, json!({"accepted":true}));
    p.close().await;
    let calls = p.engine.calls.lock();
    let actions: Vec<_> = calls.iter().filter(|c| c.path.contains("/terminal")).collect();
    assert_eq!(actions.len(), 2);
    for (call, id) in actions.iter().zip([3, 2]) {
        assert_eq!(call.path, format!("/{TASK}/terminals/{id}"));
        assert_eq!(call.method, "POST");
        assert_eq!(call.body, close);
    }
}

#[tokio::test]
async fn one_launch_no_cookies_no_cross_origin_or_pairing() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "a").await;
    for req in [
        p.request("GET", "/phone/"),
        p.request("GET", "/phone/").header(LAUNCH_HEADER, "f".repeat(64)),
        p.request("GET", "/phone/?secret=1").header(LAUNCH_HEADER, &p.launch.header_value),
        Request::get("/phone/")
            .header("host", &p.address)
            .header(LAUNCH_HEADER, &p.launch.header_value),
    ] {
        assert_eq!(p.send(req, None).await.status(), 403);
    }
    p.launch().await;
    for req in [
        p.request("GET", "/phone/").header(LAUNCH_HEADER, &p.launch.header_value),
        p.request("GET", "/phone/device").header("x-elevenex-phone", "1"),
        p.api("GET", "/phone/device").header("origin", "http://localhost"),
        p.api("GET", "/phone/device").header("host", "evil.example"),
        p.api("GET", "/phone/device").header("x-elevenex-document", &p.doc),
        p.api("GET", "/phone/device").header("cookie", "a=b"),
        p.api("GET", "/phone/device").header("x-elevenex-key", "secret"),
        p.api("GET", "/phone/machines"),
        p.api("OPTIONS", "/phone/open"),
        p.request("POST", "/phone/open")
            .header("x-elevenex-phone", "1")
            .header("x-elevenex-document", &p.doc),
    ] {
        assert_eq!(p.send(req, None).await.status(), 403);
    }
    p.call("POST", "/phone/pair", Some(json!({})), 403).await;
    for path in ["/index.html", "/phone/", "/main.js", "/api/info", "/phone/../index.html"] {
        assert!(p.send(p.request("GET", path), None).await.status().is_client_error());
    }
    assert!(p.engine.calls.lock().is_empty());
    p.close().await;
}

#[tokio::test]
async fn late_grant_revoked_without_disturbing_replacement() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "a").await;
    p.launch().await;
    p.engine.delay_grant.store(true, Ordering::Release);
    let opening = p.call("POST", "/phone/open", Some(json!({})), 409);
    let rotate = async {
        p.engine.grant_waiting.notified().await;
        let fresh = p.open().await;
        p.engine.grant_release.notify_one();
        p.call("GET", &format!("/phone/{fresh}/api/info"), None, 200).await;
    };
    timeout(Duration::from_secs(5), async { tokio::join!(opening, rotate) }).await.unwrap();
    p.close().await;
    let calls = p.engine.calls.lock();
    for n in [1, 2] {
        assert_eq!(
            calls
                .iter()
                .filter(|c| c.method == "DELETE"
                    && c.headers["x-elevenex-client-token"] == format!("{n:064x}"))
                .count(),
            1
        );
    }
}

#[tokio::test]
async fn invalid_grant_and_oversize_upload_never_reach_a_domain_route() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "a").await;
    p.launch().await;
    let mut tcp = TcpStream::connect(&p.address).await.unwrap();
    let headers = format!(
        "POST /phone/device HTTP/1.1\r\nHost: {0}\r\nOrigin: http://{0}\r\nUser-Agent: {USER_AGENT_SUFFIX}\r\nX-Elevenex-Phone: 1\r\nX-Elevenex-Document: {1}\r\nContent-Type: application/json\r\nContent-Length: {2}\r\n\r\n",
        p.address,
        p.doc,
        device::MAX + 1
    );
    tcp.write_all(headers.as_bytes()).await.unwrap();
    let mut status = [0; 12];
    timeout(Duration::from_secs(2), tcp.read_exact(&mut status)).await.unwrap().unwrap();
    assert_eq!(&status, b"HTTP/1.1 413");
    p.engine.invalid_expiry.store(true, Ordering::Release);
    p.call("POST", "/phone/open", Some(json!({})), 503).await;
    p.close().await;
    let calls = p.engine.calls.lock();
    assert_eq!(calls.len(), 2);
    assert!(calls.iter().all(|c| c.path == SESSION));
    assert_eq!(calls[1].method, "DELETE");
}

#[tokio::test]
async fn scoped_snapshots_atomic_revision_and_restart() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "a").await;
    p.launch().await;
    let path = "/phone/device";
    let blank = json!({"revision":0,"values":{}});
    assert_eq!(p.call("GET", path, None, 200).await, blank);
    let next = json!({"revision":0,"values":{"draft":"one\n☀","nav":"chat"}});
    assert_eq!(p.call("POST", path, Some(next), 200).await, json!({"revision":1}));
    p.call("POST", path, Some(blank.clone()), 409).await;
    p.call("POST", path, Some(json!({"revision":1,"values":{"a":1}})), 400).await;
    p.call("POST", path, Some(json!({"revision":1,"values":{("k".repeat(1025)):"v"}})), 400).await;
    let values: serde_json::Map<String, Value> =
        (0..129).map(|i| (i.to_string(), json!(""))).collect();
    p.call("POST", path, Some(json!({"revision":1,"values":values})), 400).await;
    p.close().await;
    for account in ["other", "a"] {
        let mut p = Phone::start(&dir, account).await;
        p.launch().await;
        let actual = p.call("GET", path, None, 200).await;
        if account == "a" {
            assert_eq!(actual["revision"], 1);
            assert_eq!(actual["values"]["draft"], "one\n☀");
        } else {
            assert_eq!(actual, blank);
        }
        assert!(p.engine.calls.lock().is_empty());
        p.close().await;
    }
}

#[tokio::test]
async fn overlapping_hosts_compare_and_publish_once() {
    let dir = tempfile::tempdir().unwrap();
    let mut left = Phone::start(&dir, "same-account").await;
    let mut right = Phone::start(&dir, "same-account").await;
    left.launch().await;
    right.launch().await;
    assert_ne!(left.doc, right.doc);
    let path = "/phone/device";
    let (a, b) = tokio::join!(
        left.send(left.api("POST", path), Some(json!({"revision":0,"values":{"draft":"left"}}))),
        right.send(right.api("POST", path), Some(json!({"revision":0,"values":{"draft":"right"}})))
    );
    let mut results = [a.status().as_u16(), b.status().as_u16()];
    results.sort();
    assert_eq!(results, [200, 409]);
    let expected = if a.status() == 200 { "left" } else { "right" };
    for phone in [&left, &right] {
        let current = phone.call("GET", path, None, 200).await;
        assert_eq!(current, json!({"revision":1,"values":{"draft":expected}}));
        phone.close().await;
    }
    let entries = std::fs::read_dir(dir.path()).unwrap().collect::<io::Result<Vec<_>>>().unwrap();
    assert_eq!(entries.len(), 2);
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        assert!(
            name.starts_with("phone-")
                && !name.contains("same-account")
                && !name.contains("trusted-machine")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(entry.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        }
    }
}

#[test]
fn scoped_portable_routes_preserve_method_and_query_boundaries() {
    for (method, path, q) in [
        ("GET", "tasks/4/review/file", Some("path=src%2Fmain.rs&revision=r1&offset=0")),
        ("GET", "tasks/4/sessions/2/chat/events", Some("known=3")),
        ("GET", "tasks/4/sessions/2/chat/delivery/10234567-89ab-4def-b012-3456789abcde", None),
        ("GET", "branches", Some("repoId=2&limit=100&includeRemote=true")),
        ("POST", "tasks/4/sessions/2/chat/attachments", None),
        ("POST", "tasks/4/git", None),
        ("PATCH", "tasks/4/stage", None),
        ("POST", "leads", None),
    ] {
        let route = format!("api/desktop-workspace/{path}");
        assert!(routes::portable(method, &route, q).unwrap());
        assert!(!routes::portable("DELETE", &route, None).unwrap());
        assert!(!routes::portable(method, &route, Some("unknown=1")).unwrap_or(false));
    }
}

#[tokio::test]
async fn threads_are_read_only_scoped_and_preserve_the_search_and_cursor() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "a").await;
    p.launch().await;
    let scope = p.open().await;
    let base = format!("/phone/{scope}/api/desktop-workspace/threads");
    let pages = ["all", "running", "attention", "unread", "archived"]
        .map(|view| format!("view={view}&query=fix%20%26%20test&limit=20&cursor=next%2Fpage"));
    for query in pages.into_iter().chain([
        "view=all&ids=13.29.401".to_owned(),
        "ids=9007199254740991.7.6.5.4.3.2.1&view=all".to_owned(),
        "view=all&ids=1".to_owned(),
    ]) {
        p.call("GET", &format!("{base}?{query}"), None, 200).await;
        let calls = p.engine.calls.lock();
        let call = calls.last().unwrap();
        assert_eq!(call.path, format!("/api/client/v1/desktop-workspace/threads?{query}"));
        assert_eq!(call.method, "GET");
        assert_eq!(call.headers["x-elevenex-client-scope"], scope);
        assert_eq!(call.headers["origin"], "app://elevenex");
        assert!(call.headers.contains_key("x-elevenex-client-token"));
    }
    let before = p.engine.calls.lock().len();
    for query in [
        "view=",
        "view=other",
        "view=all&view=running",
        "cursor=x&cursor=y",
        "query=x&query=y",
        "limit=10&limit=20",
        "task=1",
        "projectId=1",
        "ids=1",
        "view=all&ids=",
        "view=all&ids=1&ids=2",
        "view=all&ids=1.2.1",
        "view=all&ids=1.2.3.4.5.6.7.8.9",
        "view=all&ids=9007199254740992",
        "view=all&ids=0",
        "view=all&ids=1.02",
        "view=all&ids=-2",
        "view=all&ids=+1",
        "view=all&ids=1e2",
        "view=all&ids=1..2",
        "view=all&ids=.2",
        "view=all&ids=1.",
        "view=all&ids=1,2",
        "view=all&ids=1%2E2",
        "ids=%31&view=all",
        "view=running&ids=1",
        "view=attention&ids=1",
        "view=unread&ids=1",
        "view=archived&ids=1",
        "view=all&ids=1&limit=1",
        "view=all&query=&ids=1",
        "ids=1&cursor=x&view=all",
        "view=all&ids=1&task=2",
    ] {
        p.call("GET", &format!("{base}?{query}"), None, 400).await;
    }
    for method in ["POST", "PATCH", "DELETE"] {
        p.call(method, &base, None, 403).await;
        p.call(method, &format!("{base}?view=all&ids=1"), None, 403).await;
    }
    assert_eq!(p.engine.calls.lock().len(), before);
    let next = p.open().await;
    assert_ne!(scope, next);
    p.call("GET", &format!("{base}?view=all&ids=1"), None, 409).await;
    p.close().await;
}

#[tokio::test]
async fn portable_sse_cursor_refusals_rotation_no_replay() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "a").await;
    p.launch().await;
    let scope = p.open().await;
    let base = format!("/phone/{scope}/api/desktop-workspace");
    let info = p.call("GET", &format!("/phone/{scope}/api/info"), None, 200).await;
    assert_eq!(info["backendSha"], "b".repeat(40));
    assert!(info.get("imported").is_none());
    for path in [
        "projects?bad=1",
        "projects?limit=1&limit=2",
        "projects/01",
        "tasks/1/../projects",
        "tasks/%31",
    ] {
        p.call("GET", &format!("{base}/{path}"), None, 400).await;
    }
    for path in [
        "api/server",
        "api/desktop-client/sessions",
        "api/desktop-workspace/tasks/1/sessions/2/projects",
        "api/code-workspaces/4/link-resolve",
    ] {
        p.call("POST", &format!("/phone/{scope}/{path}"), Some(json!({})), 403).await;
    }
    assert_eq!(p.engine.calls.lock().len(), 2);
    let denied = p.call("GET", &format!("{base}/projects/1"), None, 403).await;
    assert_eq!(denied, json!({"code":"denied","message":"Access denied."}));
    p.call("GET", &format!("{base}/projects/2"), None, 503).await;
    p.call("POST", &format!("{base}/tasks"), Some(json!({"name":"one"})), 503).await;
    let req = p
        .api("GET", &format!("{base}/events?task=4"))
        .header("accept", "text/event-stream")
        .header("last-event-id", "abc:4");
    let mut data = p.send(req, None).await.into_body();
    assert_eq!(data.frame().await.unwrap().unwrap().into_data().unwrap(), "id: 5\ndata: {}\n\n");
    let next = p.open().await;
    assert_ne!(scope, next);
    assert!(!matches!(timeout(Duration::from_secs(2), data.frame()).await.unwrap(), Some(Ok(_))));
    assert_eq!(
        p.call("POST", &format!("/phone/{scope}/close"), Some(json!({})), 409).await["code"],
        "stale-scope"
    );
    p.call("GET", &format!("/phone/{next}/api/desktop-workspace/projects/3"), None, 409).await;
    p.call("GET", &format!("/phone/{next}/api/info"), None, 409).await;
    p.close().await;
    let calls = p.engine.calls.lock();
    assert_eq!(calls[0].body, json!({"scopeId":scope,"role":"workspace"}));
    assert_eq!(calls.iter().filter(|c| c.path.ends_with("/tasks")).count(), 1);
    let stream = calls.iter().find(|c| c.path.ends_with("events?task=4")).unwrap();
    assert_eq!(stream.headers["last-event-id"], "abc:4");
    assert_eq!(stream.headers["origin"], "app://elevenex");
    assert_eq!(stream.headers["x-elevenex-client-scope"], scope);
    assert_eq!(stream.headers["x-elevenex-client-token"], format!("{:064x}", 1));
    assert_eq!(calls.iter().filter(|c| c.path == SESSION && c.method == "DELETE").count(), 2);
    for call in calls.iter() {
        assert!(
            !call.headers.contains_key("x-elevenex-document")
                && !call.headers.contains_key("authorization")
        );
    }
}
