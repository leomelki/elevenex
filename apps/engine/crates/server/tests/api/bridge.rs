//! Desktops of different versions on one machine, with the real program.

use serde_json::{Value, json};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{Child, ChildStdin, ChildStdout, Command},
};

const PATIENCE: Duration = Duration::from_secs(30);
const NEWS: u8 = 0;
const ORDER: u8 = 1;
const OPEN: u8 = 2;
const DATA: u8 = 4;
const END: u8 = 5;
const CLOSE: u8 = 6;
const ARRIVED: u8 = 8;

/// A machine that desktops reach, with nothing on it.
struct Machine {
    folder: tempfile::TempDir,
}

/// The desktop's end of a bridge, as simple as it can be: one thing at a time.
struct Desktop {
    bridge: Child,
    to: ChildStdin,
    from: ChildStdout,
    channels: u32,
}

impl Machine {
    fn new() -> Self {
        Self { folder: testkit::folder().unwrap() }
    }
    fn home(&self) -> PathBuf {
        self.folder.path().join(if cfg!(windows) { "Elevenex/server" } else { ".elevenex/server" })
    }
    /// What the desktop's script does.
    fn install(&self, version: &str) -> PathBuf {
        let folder = self.home().join("engines").join(version);
        let program = folder.join(remote::PROGRAM);
        if !program.exists() {
            std::fs::create_dir_all(&folder).unwrap();
            testkit::put_program(env!("CARGO_BIN_EXE_elevenex-engine"), &program).unwrap();
        }
        program
    }
    async fn connect(&self, version: &str, how: &[&str]) -> Desktop {
        let mut bridge = Command::new(self.install(version))
            .arg("bridge")
            .args(how)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let (to, from) = (bridge.stdin.take().unwrap(), bridge.stdout.take().unwrap());
        Desktop { bridge, to, from, channels: 0 }
    }
}

impl Desktop {
    async fn send(&mut self, kind: u8, channel: u32, body: &[u8]) {
        let mut frame = vec![kind];
        frame.extend(channel.to_be_bytes());
        frame.extend((body.len() as u32).to_be_bytes());
        frame.extend(body);
        self.to.write_all(&frame).await.unwrap();
    }
    async fn receive(&mut self) -> Option<(u8, u32, Vec<u8>)> {
        let read = async {
            let kind = self.from.read_u8().await.ok()?;
            let channel = self.from.read_u32().await.ok()?;
            let mut body = vec![0; self.from.read_u32().await.ok()? as usize];
            self.from.read_exact(&mut body).await.ok()?;
            Some((kind, channel, body))
        };
        let frame = tokio::time::timeout(PATIENCE, read).await.expect("the bridge is silent")?;
        if frame.0 == DATA {
            let arrived = (frame.2.len() as u32).to_be_bytes();
            self.send(ARRIVED, 0, &arrived).await;
        }
        Some(frame)
    }
    async fn news(&mut self) -> Value {
        let (kind, _, body) = self.receive().await.expect("the bridge has ended");
        assert_eq!(kind, NEWS);
        serde_json::from_slice(&body).unwrap()
    }
    async fn ready(&mut self) -> Value {
        let news = self.news().await;
        assert_eq!(news["news"], "ready", "{news}");
        news
    }
    async fn order(&mut self, order: &str) {
        self.send(ORDER, 0, json!({ "order": order }).to_string().as_bytes()).await;
    }
    /// Everything that `target` says to `words`, or `None` if it is not there.
    async fn talk(&mut self, target: &str, words: &str) -> Option<String> {
        self.channels += 1;
        let channel = self.channels;
        self.send(OPEN, channel, target.as_bytes()).await;
        self.send(DATA, channel, words.as_bytes()).await;
        // HTTP takes this for a caller that lost interest.
        if target != "engine" {
            self.send(END, channel, b"").await;
        }
        let mut heard = Vec::new();
        loop {
            match self.receive().await.expect("the bridge has ended") {
                (DATA, from, body) if from == channel => heard.extend(body),
                (END, from, _) if from == channel => {
                    return Some(String::from_utf8(heard).unwrap());
                }
                (CLOSE, from, _) if from == channel => return None,
                _ => {}
            }
        }
    }
    async fn ask(&mut self, what: &str, body: &str) -> String {
        let length = body.len();
        let words = format!(
            "{what} HTTP/1.1\r\nhost: engine\r\nconnection: close\r\n\
             content-type: application/json\r\ncontent-length: {length}\r\n\r\n{body}"
        );
        self.talk("engine", &words).await.unwrap()
    }
    async fn machine(&mut self) -> String {
        let info = self.ask("GET /api/info", "").await;
        let info: Value = serde_json::from_str(info.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        info["machineId"].as_str().unwrap().to_owned()
    }
    async fn leave(self) {
        let Self { mut bridge, to, .. } = self;
        drop(to);
        let ended = tokio::time::timeout(PATIENCE, bridge.wait()).await;
        assert!(ended.expect("the bridge stays").unwrap().success());
    }
    /// Stop the engine, which also ends the bridge.
    async fn stop(mut self) {
        assert!(self.ask("POST /api/server/stop", r#"{"anyway":true}"#).await.contains(" 200 "));
        while self.receive().await.is_some() {}
        self.leave().await;
    }
}

fn version(protocol: u32, built: u64, digit: char) -> String {
    format!("{protocol}-{built}-{}", digit.to_string().repeat(16))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn replacing_a_node_server_waits_for_approval_and_imports_its_projects() {
    let machine = Machine::new();
    let root = machine.home().with_file_name("desktop-remote");
    let revision = "a".repeat(40);
    let target = if cfg!(windows) { "windows-x64" } else { "linux-arm64" };
    let runtime = root.join("runtimes").join(format!("runtime-{revision}-{target}"));
    let node = runtime.join("backend").join("node").join(if cfg!(windows) {
        "node.exe"
    } else {
        "bin/node"
    });
    let script = root.join("clients").join("b".repeat(64)).join("runtime.js");
    std::fs::create_dir_all(node.parent().unwrap()).unwrap();
    std::fs::create_dir_all(script.parent().unwrap()).unwrap();
    std::fs::create_dir_all(root.join("data")).unwrap();
    let installed = Command::new("node").args(["-p", "process.execPath"]).output().await.unwrap();
    assert!(installed.status.success());
    testkit::put_program(String::from_utf8(installed.stdout).unwrap().trim(), &node).unwrap();
    // Keep a real WAL database open until the bridge stops this supervisor.
    std::fs::write(&script, r#"
        const db = new (require('node:sqlite').DatabaseSync)('data/elevenex.db');
        db.exec("PRAGMA journal_mode=WAL; CREATE TABLE projects (id INTEGER, name TEXT); INSERT INTO projects VALUES (7, 'Before')");
        setInterval(() => db.isOpen, 1000);
        process.stdout.write('open');
    "#).unwrap();
    let mut previous = Command::new(node)
        .arg(script)
        .arg(if cfg!(windows) { "daemon" } else { "handoff" })
        .arg(&root)
        .arg(runtime)
        .arg(revision)
        .current_dir(&root)
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut output = previous.stdout.take().unwrap();
    tokio::time::timeout(PATIENCE, output.read_exact(&mut [0; 4])).await.unwrap().unwrap();
    let version = version(remote::PROTOCOL, 10, 'a');
    for cancel in [true, false] {
        let mut desktop = machine.connect(&version, &[]).await;
        let news = desktop.news().await;
        assert_eq!(news["news"], "waiting", "{news}");
        assert_eq!(news["earlier"], true);
        assert!(previous.try_wait().unwrap().is_none());
        if cancel {
            desktop.leave().await;
            assert!(previous.try_wait().unwrap().is_none());
            continue;
        }
        desktop.order("update").await;
        desktop.ready().await;
        desktop.stop().await;
    }
    tokio::time::timeout(PATIENCE, previous.wait()).await.unwrap().unwrap();
    let db = store::Connection::open(machine.home().join("data/engine.db")).unwrap();
    let name: String =
        db.query_row("SELECT name FROM project WHERE id=7", [], |row| row.get(0)).unwrap();
    assert_eq!(name, "Before");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unknown_database_owner_is_never_an_update_target() {
    let machine = Machine::new();
    let data = machine.home().with_file_name("desktop-remote").join("data");
    std::fs::create_dir_all(&data).unwrap();
    let db = store::Connection::open(data.join("elevenex.db")).unwrap();
    db.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE projects (id INTEGER, name TEXT)")
        .unwrap();
    let mut desktop = machine.connect(&version(remote::PROTOCOL, 10, 'a'), &[]).await;
    let news = desktop.news().await;
    assert_eq!(news["news"], "failed", "{news}");
    assert!(news["message"].as_str().unwrap().contains("desktop-remote/data/elevenex.db"));
    db.execute("INSERT INTO projects VALUES (7, 'Still open')", []).unwrap();
    desktop.leave().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_engine_goes_on_without_its_desktops() {
    let machine = Machine::new();
    let version = version(remote::PROTOCOL, 10, 'a');
    // Both find that there is none, and one is started.
    let (mut first, mut second) =
        tokio::join!(machine.connect(&version, &[]), machine.connect(&version, &[]));
    let (ready, _) = tokio::join!(first.ready(), second.ready());
    assert_eq!(ready["protocol"], remote::PROTOCOL);
    let id = first.machine().await;
    assert_eq!(second.machine().await, id);
    let stop = r#"{"anyway":false}"#;
    assert!(first.ask("POST /api/server/stop", stop).await.contains("in-use"));
    first.leave().await;
    second.leave().await;

    // It still runs: a new one would have to be told where its data is.
    let mut later = machine.connect(&version, &[]).await;
    later.ready().await;
    assert_eq!(later.machine().await, id);

    // The desktop also reaches what tasks started, and nothing else around.
    let served = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = served.local_addr().unwrap().port();
    let serving = tokio::spawn(async move {
        let (mut stream, _) = served.accept().await.unwrap();
        let mut heard = String::new();
        stream.read_to_string(&mut heard).await.unwrap();
        stream.write_all(heard.to_uppercase().as_bytes()).await.unwrap();
    });
    let local = format!("local 127.0.0.1:{port}");
    assert_eq!(later.talk(&local, "hello").await.unwrap(), "HELLO");
    serving.await.unwrap();
    for closed in [&local, &format!("web localhost:{port}"), "local 10.0.0.1:80", "else"] {
        assert_eq!(later.talk(closed, "hello").await, None, "{closed}");
    }
    later.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn versions_take_turns_without_getting_in_each_others_way() {
    let machine = Machine::new();
    let own = remote::PROTOCOL;
    let (old, new) = (version(own, 10, 'a'), version(own, 20, 'b'));
    let mut one = machine.connect(&old, &[]).await;
    one.ready().await;
    // The newer one uses what is there while the other does.
    let mut two = machine.connect(&new, &[]).await;
    two.ready().await;
    assert_eq!(first_engine(&mut two).await, old);

    // In development only the one that was just built will do.
    let mut exact = machine.connect(&new, &["--exact"]).await;
    let waiting = exact.news().await;
    assert_eq!(waiting["news"], "waiting");
    assert!(waiting["usage"]["desktops"].as_u64().unwrap() >= 2, "{waiting}");
    one.leave().await;
    two.leave().await;
    // Nobody uses the old one any more, so it makes place.
    loop {
        let news = exact.news().await;
        if news["news"] == "ready" {
            break;
        }
        assert_eq!(news["news"], "waiting");
    }
    assert_eq!(first_engine(&mut exact).await, new);
    drop(exact);

    // And never for an older one, which uses the new one.
    let mut one = machine.connect(&old, &[]).await;
    one.ready().await;
    assert_eq!(first_engine(&mut one).await, new);
    drop(one);

    // A person does not want to wait.
    let mut one = machine.connect(&new, &[]).await;
    one.ready().await;
    let newest = version(own, 30, 'c');
    let mut two = machine.connect(&newest, &["--exact"]).await;
    assert_eq!(two.news().await["news"], "waiting");
    two.order("update").await;
    while one.receive().await.is_some() {}
    while two.news().await["news"] != "ready" {}
    assert_eq!(first_engine(&mut two).await, newest);
    drop(two);

    // Whoever cannot talk to it is told so.
    let mut foreign = machine.connect(&version(own + 1, 5, 'd'), &[]).await;
    let news = foreign.news().await;
    assert_eq!((&news["news"], &news["code"]), (&json!("failed"), &json!("too-old")), "{news}");
    foreign.leave().await;
    let mut last = machine.connect(&newest, &[]).await;
    last.ready().await;
    last.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn packaged_ssh_waits_without_holding_a_lease_and_updates_as_soon_as_free() {
    let machine = Machine::new();
    let old = version(remote::PROTOCOL, 10, 'a');
    let new = version(remote::PROTOCOL, 20, 'b');
    let mut existing = machine.connect(&old, &[]).await;
    existing.ready().await;
    let id = existing.machine().await;

    let mut waiting = machine.connect(&new, &["--prefer-update"]).await;
    let news = waiting.news().await;
    assert_eq!(news["news"], "waiting", "{news}");
    assert_eq!(news["canJoin"], true);
    assert_eq!(news["usage"]["desktops"], 1);
    assert_eq!(first_engine(&mut existing).await, old);

    // Both clients can wait without blocking one another. Cancelling one
    // connection must not stop the old server or cancel the other's upgrade.
    let mut cancelled = machine.connect(&new, &["--prefer-update"]).await;
    assert_eq!(cancelled.news().await["usage"]["desktops"], 1);
    cancelled.leave().await;
    assert_eq!(existing.machine().await, id);
    existing.leave().await;
    waiting.ready().await;
    assert_eq!(first_engine(&mut waiting).await, new);
    assert_eq!(waiting.machine().await, id);
    waiting.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn joining_an_older_engine_is_an_explicit_one_connection_choice() {
    let machine = Machine::new();
    let old = version(remote::PROTOCOL, 10, 'a');
    let new = version(remote::PROTOCOL, 20, 'b');
    let mut existing = machine.connect(&old, &[]).await;
    existing.ready().await;
    let mut joining = machine.connect(&new, &["--prefer-update"]).await;
    assert_eq!(joining.news().await["canJoin"], true);
    joining.order("join").await;
    joining.ready().await;
    assert_eq!(first_engine(&mut joining).await, old);
    assert_eq!(first_engine(&mut existing).await, old);
    joining.leave().await;
    existing.leave().await;

    let mut next = machine.connect(&new, &["--prefer-update"]).await;
    while next.news().await["news"] == "waiting" {}
    assert_eq!(first_engine(&mut next).await, new);
    let mut older = machine.connect(&old, &["--prefer-update"]).await;
    older.ready().await;
    assert_eq!(first_engine(&mut older).await, new);
    older.leave().await;
    next.stop().await;
}

/// The engine that a desktop is connected to. The question never ends, so the
/// first event has to do.
async fn first_engine(desktop: &mut Desktop) -> String {
    desktop.channels += 1;
    let channel = desktop.channels;
    desktop.send(OPEN, channel, b"engine").await;
    let ask = "GET /api/server?as=onlooker HTTP/1.1\r\nhost: engine\r\n\r\n";
    desktop.send(DATA, channel, ask.as_bytes()).await;
    let mut heard = String::new();
    while !heard.contains("\"usage\"") {
        if let Some((DATA, _, body)) = desktop.receive().await {
            heard.push_str(&String::from_utf8_lossy(&body));
        }
    }
    desktop.send(CLOSE, channel, b"").await;
    heard.split("\"engine\":\"").nth(1).unwrap().split('"').next().unwrap().to_owned()
}
