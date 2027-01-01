//! Loopback integration with the existing Connect desktop fixture.
use super::*;
use remote::{Key, Place, Wanted};
use std::{
    process::Stdio,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncBufReadExt, BufReader, Lines},
    process::{Child, ChildStdout},
    time::timeout,
};

struct Desktop {
    child: Child,
    lines: Lines<BufReader<ChildStdout>>,
    port: u16,
    _dir: tempfile::TempDir,
}

impl Desktop {
    async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../connect/tests/desktop/run.mjs");
        let mut child = tokio::process::Command::new("node")
            .arg(script)
            .env("FOLDER", dir.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut fixture = Self { child, lines, port: 0, _dir: dir };
        fixture.port = fixture.read().await.strip_prefix("port ").unwrap().parse().unwrap();
        fixture
    }

    async fn read(&mut self) -> String {
        timeout(Duration::from_secs(8), self.lines.next_line()).await.unwrap().unwrap().unwrap()
    }

    async fn say(&mut self, cmd: &str) {
        self.child.stdin.as_mut().unwrap().write_all(format!("{cmd}\n").as_bytes()).await.unwrap();
    }

    async fn command(&mut self, cmd: &str) {
        self.say(cmd).await;
        assert_eq!(self.read().await, "ok");
    }
}

impl Phone {
    fn begin(&self) -> Value {
        self.send(json!({"type":"sign-in","provider":"github","name":"Phone"}));
        let state = self.phase("signing-in");
        assert_eq!(state["code"].as_str().unwrap().len(), 19);
        let handoff = self.next("browser");
        assert!(
            handoff["url"] == format!("https://connect.elevenex.app/auth/start/{}", "l".repeat(43))
        );
        state
    }
}

async fn upgrade(engine: &TcpListener) -> TcpStream {
    let mut socket = engine.accept().await.unwrap().0;
    let start = head(&mut socket).await;
    assert!(start.starts_with("GET /api/server/connection "));
    assert!(start.contains(&format!("x-elevenex-key: {}", "d".repeat(64))));
    socket.write_all(b"HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: elevenex-engine\r\n\r\n").await.unwrap();
    socket
}

async fn bridge(
    listener: &TcpListener,
    engine: &TcpListener,
) -> (tokio::task::JoinHandle<()>, TcpStream) {
    let (input, output) = listener.accept().await.unwrap().0.into_split();
    let place = Place::Port(engine.local_addr().unwrap().port());
    let key = Key::new("d".repeat(64)).unwrap();
    let task = tokio::spawn(remote::run(input, output, Wanted::Running { place, key }));
    let mut control = upgrade(engine).await;
    assert!(head(&mut control).await.starts_with("GET /api/server?as=desktop "));
    let about = json!({"version":"a".repeat(40),"protocol":1,"background":true,"usage":{}});
    control
        .write_all(
            format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: {about}\n\n")
                .as_bytes(),
        )
        .await
        .unwrap();
    (task, control)
}

async fn web(launch: &Value, path: &str, proof: &str, body: &str) -> String {
    let port = launch["port"].as_u64().unwrap() as u16;
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let host = format!("127.0.0.1:{port}");
    let auth = if path.is_empty() {
        format!("X-Elevenex-Launch: {}", launch["launch"].as_str().unwrap())
    } else {
        format!("X-Elevenex-Document: {proof}\r\nX-Elevenex-Phone: 1\r\nOrigin: http://{host}")
    };
    let method = if body.is_empty() { "GET" } else { "POST" };
    stream.write_all(format!("{method} /phone/{path} HTTP/1.1\r\nHost: {host}\r\nUser-Agent: Native ElevenexPhone/1 ElevenexConnect/1\r\n{auth}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
    let mut text = String::new();
    stream.read_to_string(&mut text).await.unwrap();
    text
}

async fn document(launch: &Value) -> String {
    let html = web(launch, "", "", "").await;
    assert!(html.starts_with("HTTP/1.1 200"));
    assert!(!html.contains(launch["launch"].as_str().unwrap()) && !html.contains(&"t".repeat(43)));
    assert!(web(launch, "", "", "").await.starts_with("HTTP/1.1 403"));
    html.split_once("name=\"elevenex-connect\" content=\"").unwrap().1[..64].to_owned()
}

async fn integrated() {
    let mut desktop = Desktop::new().await;
    let dir = tempfile::tempdir().unwrap();
    let phone = Phone::local(dir.path(), desktop.port, None);
    phone.phase("signed-out");
    let first = phone.begin();
    let initial = phone.next("store");
    let viewer = Viewer::restore(initial["value"].as_str().unwrap().as_bytes()).unwrap();
    assert_eq!(first["code"], connect::comparison(&viewer.session().identity.id()));
    let host = viewer.session().root.clone();
    let open = json!({"type":"open","id":host});
    let future_ack = c"{\"type\":\"stored\",\"id\":123,\"ok\":true}";
    assert_eq!(unsafe { ex_mobile_send(phone.0, future_ack.as_ptr()) }, 0);
    phone.send(open.clone());
    assert!(phone.next("closed")["error"].is_string());
    assert!(receive(phone.0, 100).is_none());
    phone.ack(&initial, true);
    let pending = phone.phase("pending");
    assert_eq!(pending["devices"].as_array().unwrap().len(), 1);
    desktop.say("code").await;
    assert_eq!(format!("code {}", pending["code"].as_str().unwrap()), desktop.read().await);
    phone.send(json!({"type":"confirm","code":"wrong"}));
    assert!(phone.phase("pending")["error"].is_string());
    phone.send(json!({"type":"confirm","code":pending["code"]}));
    let confirmed = phone.next("store");
    phone.ack(&initial, true);
    assert!(receive(phone.0, 100).is_none());
    phone.ack(&confirmed, true);
    assert_eq!(phone.phase("pending")["confirmed"], true);
    phone.send(open.clone());
    phone.next("closed");
    drop(phone);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let engine = TcpListener::bind("127.0.0.1:0").await.unwrap();
    desktop.say("approve").await;
    let share = format!("bridge {}", listener.local_addr().unwrap().port());
    desktop.command(&share).await;
    desktop.command("another").await;
    let phone = Phone::local(dir.path(), desktop.port, confirmed["value"].as_str());
    let state = phone.phase("online");
    assert_eq!(state["devices"][0]["host"], "desktop");
    let other = &state["devices"][2];
    phone.send(json!({"type":"approve","id":other["id"],"code":"wrong"}));
    assert!(phone.phase("online")["error"].is_string());
    phone.send(json!({"type":"approve","id":other["id"],"code":other["code"]}));
    assert_eq!(phone.phase("online")["devices"][2]["pending"], false);
    phone.send(json!({"type":"revoke","id":other["id"],"code":other["code"]}));
    assert!(desktop.read().await.starts_with("revoked "));
    let revoked = phone.next("store");
    phone.ack(&revoked, true);
    assert_eq!(phone.phase("online")["devices"].as_array().unwrap().len(), 2);
    drop(phone);
    let phone = Phone::local(dir.path(), desktop.port, revoked["value"].as_str());
    assert_eq!(phone.phase("online")["devices"].as_array().unwrap().len(), 2);

    desktop.command("wrong host").await;
    phone.send(open.clone());
    assert!(phone.next("closed")["error"].is_string());
    desktop.command("wrong viewer").await;
    phone.send(open.clone());
    assert!(phone.next("closed")["error"].is_string());
    desktop.command("correct").await;
    phone.send(open.clone());
    let (mut abandoned, _) = listener.accept().await.unwrap();
    phone.send(json!({"type":"disconnect"}));
    phone.next("closed");
    assert_eq!(abandoned.read(&mut [0]).await.unwrap(), 0);

    phone.send(open.clone());
    let (task, _control) = bridge(&listener, &engine).await;
    let launch = phone.next("workspace");
    assert_eq!(launch["id"], host);
    let proof = document(&launch).await;
    let issue = async {
        let mut grant = upgrade(&engine).await;
        let request = head(&mut grant).await;
        assert!(request.starts_with("POST /api/desktop-client/sessions "));
        let size = request
            .split_once("content-length: ")
            .unwrap()
            .1
            .lines()
            .next()
            .unwrap()
            .parse::<usize>()
            .unwrap();
        let mut body = vec![0; size];
        grant.read_exact(&mut body).await.unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["role"], "workspace");
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
        reply(&mut grant, &json!({"token":"f".repeat(64),"expiresAt":now+600_000})).await;
    };
    let (lease, ()) = tokio::join!(web(&launch, "open", &proof, "{}"), issue);
    assert!(lease.starts_with("HTTP/1.1 200") && lease.contains(&"a".repeat(40)));
    assert!(!lease.contains(&"f".repeat(64)) && !lease.contains(&host));
    let draft = r#"{"revision":0,"values":{"draft":"hello"}}"#;
    assert!(web(&launch, "device", &proof, draft).await.contains("\"revision\":1"));
    phone.send(json!({"type":"disconnect"}));
    phone.next("closed");
    let mut cleanup = upgrade(&engine).await;
    assert!(head(&mut cleanup).await.starts_with("DELETE /api/desktop-client/sessions "));
    reply(&mut cleanup, &json!({})).await;
    task.await.unwrap();
    assert!(
        TcpStream::connect(("127.0.0.1", launch["port"].as_u64().unwrap() as u16)).await.is_err()
    );

    phone.send(open);
    let (task, _control) = bridge(&listener, &engine).await;
    let again = phone.next("workspace");
    assert!(again["launch"] != launch["launch"]);
    let proof = document(&again).await;
    assert!(web(&again, "device", &proof, "").await.contains("\"draft\":\"hello\""));
    desktop.say("unshare").await;
    phone.next("closed");
    assert!(phone.phase("online")["devices"][0]["host"].is_null());
    task.await.unwrap();

    desktop.command(&share).await;
    phone.send(json!({"type":"refresh"}));
    assert_eq!(phone.phase("online")["devices"][0]["host"], "desktop");
    phone.send(json!({"type":"open","id":host}));
    let (task, _control) = bridge(&listener, &engine).await;
    let last = phone.next("workspace");
    desktop.say("remove").await;
    assert_eq!(phone.next("closed")["id"], host);
    let clear = phone.next("store");
    assert!(clear.get("value").unwrap().is_null());
    phone.ack(&clear, true);
    phone.phase("signed-out");
    task.await.unwrap();
    assert!(
        TcpStream::connect(("127.0.0.1", last["port"].as_u64().unwrap() as u16)).await.is_err()
    );
    assert!(dir.path().read_dir().unwrap().next().is_none());
    desktop.child.kill().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Needs pnpm install and pnpm phone:build"]
async fn desktop_to_workspace() {
    timeout(Duration::from_secs(45), integrated()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Needs workspace esbuild and Node"]
async fn cancel_and_fail_closed() {
    let mut desktop = Desktop::new().await;
    desktop.command("first").await;
    let dir = tempfile::tempdir().unwrap();
    let phone = Phone::local(dir.path(), desktop.port, None);
    phone.phase("signed-out");
    let cancelled = phone.begin();
    phone.send(json!({"type":"sign-out"}));
    phone.phase("signed-out");
    assert!(phone.begin()["code"] != cancelled["code"]);
    let superseded = phone.next("store");
    phone.send(json!({"type":"sign-out"}));
    phone.ack(&superseded, true);
    let clear = phone.next("store");
    assert!(clear.get("value").unwrap().is_null());
    assert!(desktop.read().await.starts_with("revoked "));
    assert!(receive(phone.0, 100).is_none());
    phone.ack(&clear, true);
    phone.phase("signed-out");
    phone.begin();
    let write = phone.next("store");
    phone.ack(&write, false);
    let clear = phone.next("store");
    assert!(clear.get("value").unwrap().is_null());
    phone.ack(&clear, true);
    assert!(desktop.read().await.starts_with("revoked "));
    assert!(phone.phase("signed-out")["error"].is_string());
    desktop.child.kill().await.unwrap();
}
