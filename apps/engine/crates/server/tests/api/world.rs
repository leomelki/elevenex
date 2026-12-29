//! A whole engine in this process, and a client for it that knows only HTTP.

use crate::agent::Echo;
use bytes::Bytes;
use http::{Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::TokioExecutor,
};
use remote::{Key, Place};
use serde_json::{Value, json};
use server::{Config, Engine};
use std::{
    io::Read,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::Duration,
};

pub const KEY: &str = "abababababababababababababababababababababababababababababababab";
pub const SCOPE: &str = "c3e76403-9401-4f34-9296-855fce42f122";
pub const ORIGIN: &str = "app://elevenex";

pub struct World {
    pub engine: Option<Engine>,
    pub agent: Arc<Echo>,
    pub base: String,
    http: Client<HttpConnector, Full<Bytes>>,
    pub token: String,
    pub folder: tempfile::TempDir,
}

pub struct Reply {
    pub status: StatusCode,
    pub headers: http::HeaderMap,
    pub body: Bytes,
}
impl Reply {
    #[track_caller]
    pub fn json(&self) -> Value {
        let text = String::from_utf8_lossy(&self.body);
        serde_json::from_slice(&self.body).unwrap_or_else(|_| panic!("{}: {text}", self.status))
    }
    /// The body, which has to be a success.
    #[track_caller]
    pub fn ok(&self) -> Value {
        assert!(
            self.status.is_success(),
            "{}: {}",
            self.status,
            String::from_utf8_lossy(&self.body)
        );
        self.json()
    }
}

pub fn config(data: &Path, agent: &Arc<Echo>) -> Config {
    Config {
        data: data.to_owned(),
        listen: Place::Port(0),
        key: Key::new(KEY).unwrap(),
        engine: None,
        background: false,
        version: "1234567890".repeat(4),
        browser: None,
        apps: None,
        agents: Some(vec![agent.clone()]),
        environment: Some(proc::Environment::current()),
    }
}

impl World {
    pub async fn with_inbox() -> Self {
        Self::start(|config| config.agents.as_mut().unwrap().push(Echo::managed())).await
    }

    pub async fn new() -> Self {
        Self::start(|_| {}).await
    }
    pub async fn with_installed_agents() -> Self {
        Self::start(|config| config.agents = None).await
    }
    pub async fn with_browser(program: browser::Program) -> Self {
        Self::start(|config| config.browser = Some(program)).await
    }
    pub async fn with_apps(program: apps::Program) -> Self {
        Self::start(|config| config.apps = Some(program)).await
    }
    /// On a data folder in which `earlier` has left something.
    pub async fn after(earlier: impl FnOnce(&Path)) -> Self {
        Self::start(|config| {
            std::fs::create_dir_all(&config.data).unwrap();
            earlier(&config.data);
        })
        .await
    }
    async fn start(change: impl FnOnce(&mut Config)) -> Self {
        let folder = testkit::folder().unwrap();
        let agent = Echo::new();
        let mut config = config(&folder.path().join("data"), &agent);
        change(&mut config);
        let engine = Engine::start(config).await.unwrap();
        let mut world = Self {
            base: format!("http://{}", engine.address().unwrap()),
            engine: Some(engine),
            agent,
            http: Client::builder(TokioExecutor::new()).build_http(),
            token: String::new(),
            folder,
        };
        world.token = world.open(json!({ "role": "workspace" })).await;
        world
    }

    /// Close the engine, which has to be clean.
    pub async fn close(&mut self) {
        assert!(self.engine.take().unwrap().close().await, "something had to be cut off");
    }
    pub async fn restart(&mut self) {
        self.close().await;
        let data = self.folder.path().join("data");
        let engine = Engine::start(config(&data, &self.agent)).await.unwrap();
        self.base = format!("http://{}", engine.address().unwrap());
        self.engine = Some(engine);
        self.token = self.open(json!({ "role": "workspace" })).await;
    }

    /// A credential for a window.
    pub async fn open(&self, role: Value) -> String {
        let mut body = json!({ "scopeId": SCOPE });
        body.as_object_mut().unwrap().extend(role.as_object().unwrap().clone());
        let reply = self.native(Method::POST, "/api/desktop-client/sessions", Some(body)).await;
        reply.ok()["token"].as_str().unwrap().to_owned()
    }

    pub async fn send(&self, request: Request<Full<Bytes>>) -> Response<Incoming> {
        tokio::time::timeout(Duration::from_secs(60), self.http.request(request))
            .await
            .expect("no answer in a minute")
            .unwrap()
    }
    pub async fn receive(&self, request: Request<Full<Bytes>>) -> Reply {
        let response = self.send(request).await;
        let (parts, body) = response.into_parts();
        let body = body.collect().await.unwrap().to_bytes();
        Reply { status: parts.status, headers: parts.headers, body }
    }

    pub fn request(&self, method: Method, path: &str, body: Option<Value>) -> Request<Full<Bytes>> {
        let mut request = Request::builder().method(method).uri(format!("{}{path}", self.base));
        if body.is_some() {
            request = request.header("content-type", "application/json");
        }
        request.body(body.map_or_else(Bytes::new, |body| body.to_string().into()).into()).unwrap()
    }
    pub fn native_request(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Request<Full<Bytes>> {
        let mut request = self.request(method, path, body);
        request.headers_mut().insert("x-elevenex-key", KEY.parse().unwrap());
        request
    }
    pub fn window_request(
        &self,
        token: &str,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Request<Full<Bytes>> {
        let path = path.replacen("/api/", "/api/client/v1/", 1);
        let mut request = self.request(method, &path, body);
        let headers = request.headers_mut();
        headers.insert("origin", ORIGIN.parse().unwrap());
        headers.insert("x-elevenex-client-token", token.parse().unwrap());
        headers.insert("x-elevenex-client-scope", SCOPE.parse().unwrap());
        request
    }
    pub async fn native(&self, method: Method, path: &str, body: Option<Value>) -> Reply {
        self.receive(self.native_request(method, path, body)).await
    }

    pub async fn get(&self, path: impl AsRef<str>) -> Reply {
        self.receive(self.window_request(&self.token, Method::GET, path.as_ref(), None)).await
    }
    pub async fn post(&self, path: impl AsRef<str>, body: Value) -> Reply {
        self.receive(self.window_request(&self.token, Method::POST, path.as_ref(), Some(body)))
            .await
    }
}

/// A test that failed has not closed the engine. Give what it runs a moment to
/// end, or the runtime waits for the output of a program that never stops.
impl Drop for World {
    fn drop(&mut self) {
        if self.engine.take().is_some() {
            std::thread::sleep(Duration::from_millis(300));
        }
    }
}

fn git(folder: &Path, args: &[&str]) {
    let done = Command::new("git")
        .current_dir(folder)
        .args(["-c", "user.name=Test", "-c", "user.email=test@example.com"])
        .args(["-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main"])
        .args(args)
        .output()
        .unwrap();
    assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
}

impl World {
    /// A repository with one commit and an identity to commit with.
    pub fn repository(&self, name: &str) -> PathBuf {
        let folder = self.folder.path().join(name);
        std::fs::create_dir_all(folder.join("src")).unwrap();
        std::fs::write(folder.join("README.md"), "# Example\n").unwrap();
        std::fs::write(folder.join("src/main.rs"), "fn main() {}\n").unwrap();
        git(&folder, &["init", "-q"]);
        git(&folder, &["config", "user.name", "Test"]);
        git(&folder, &["config", "user.email", "test@example.com"]);
        git(&folder, &["config", "commit.gpgsign", "false"]);
        git(&folder, &["add", "."]);
        git(&folder, &["commit", "-q", "-m", "Begin"]);
        folder
    }
}

pub fn unpack(packed: &[u8]) -> Vec<u8> {
    let mut plain = Vec::new();
    // A stream that is still open has no end yet.
    let _ = flate2::read::GzDecoder::new(packed).read_to_end(&mut plain);
    plain
}

/// A server-sent event stream.
pub struct Events {
    body: Incoming,
    gzip: bool,
    received: Vec<u8>,
    used: usize,
    pub last_id: Option<String>,
}

impl Events {
    pub fn new(response: Response<Incoming>, gzip: bool) -> Self {
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["content-type"], "text/event-stream; charset=utf-8");
        assert_eq!(response.headers().contains_key("content-encoding"), gzip);
        Self { body: response.into_body(), gzip, received: vec![], used: 0, last_id: None }
    }

    /// The data of the next event.
    pub async fn next(&mut self) -> Value {
        loop {
            let plain = if self.gzip { unpack(&self.received) } else { self.received.clone() };
            let text = String::from_utf8(plain[self.used..].to_vec()).unwrap();
            if let Some(end) = text.find("\n\n") {
                self.used += end + 2;
                let event = &text[..end];
                if event.starts_with(':') {
                    continue;
                }
                let field = |name: &str| {
                    event.lines().find_map(|line| line.strip_prefix(name)).unwrap().to_owned()
                };
                self.last_id = Some(field("id: "));
                let update: Value = serde_json::from_str(&field("data: ")).unwrap();
                if field("event: ") == "chat" {
                    assert_eq!(update["page"]["cursor"].as_str(), self.last_id.as_deref());
                } else {
                    assert_eq!(field("event: "), "change");
                }
                return update;
            }
            let frame = tokio::time::timeout(Duration::from_secs(30), self.body.frame());
            let frame = frame.await.expect("nothing for 30 seconds").expect("the stream ended");
            self.received.extend_from_slice(&frame.unwrap().into_data().unwrap());
        }
    }

    /// How the stream ends, whatever comes before that.
    pub async fn is_cut(&mut self) -> bool {
        let end = async {
            loop {
                match self.body.frame().await {
                    None => return false,
                    Some(Err(_)) => return true,
                    Some(Ok(_)) => {}
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(10), end).await.expect("the stream stays open")
    }
}
