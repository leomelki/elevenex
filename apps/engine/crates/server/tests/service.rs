//! A server that a desktop adds to its account over SSH: the real program, the
//! real bridge and engine, and the desktop's own code at the other end. Only the
//! service between them and systemd are stand-ins. Needs the workspace's
//! `node_modules`, or a bundle of the desktop's part in `CONNECT_DESKTOP`.
#![cfg(target_os = "linux")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::{
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
};

struct Talking {
    process: Child,
    to: ChildStdin,
    from: Lines<BufReader<ChildStdout>>,
}

impl Talking {
    fn start(command: &mut Command) -> Self {
        let mut process = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let from = BufReader::new(process.stdout.take().unwrap()).lines();
        Self { to: process.stdin.take().unwrap(), from, process }
    }
    async fn say(&mut self, word: &str) {
        self.to.write_all(format!("{word}\n").as_bytes()).await.unwrap();
    }
    async fn hear(&mut self, what: &str) -> String {
        let line = tokio::time::timeout(Duration::from_secs(20), self.from.next_line()).await;
        let line = line.expect("nobody says anything").unwrap().expect("it has ended");
        line.strip_prefix(what).unwrap_or_else(|| panic!("{line:?} instead of {what:?}")).to_owned()
    }
    async fn hear_json(&mut self, kind: &str) -> serde_json::Value {
        let said: serde_json::Value = serde_json::from_str(&self.hear("").await).unwrap();
        assert_eq!(said["type"], kind, "{said}");
        said
    }
}

fn program() -> PathBuf {
    // Cargo builds examples beside the tests.
    let tests = std::env::current_exe().unwrap();
    let found = tests.ancestors().map(|folder| folder.join("examples/connect-local"));
    found.into_iter().find(|path| path.is_file()).expect("cargo build -p server --examples")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_desktop_adds_the_server_and_works_with_it() {
    let folder = testkit::folder().unwrap();
    let (home, bin) = (folder.path().join("home"), folder.path().join("bin"));
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&bin).unwrap();
    let systemctl = bin.join("systemctl");
    let calls = folder.path().join("calls");
    std::fs::write(&systemctl, format!("#!/bin/sh\necho \"$*\" >> '{}'\n", calls.display()))
        .unwrap();
    std::fs::set_permissions(&systemctl, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
    // What the desktop's installer left. It is newer than the program that runs.
    let engine =
        home.join(".elevenex/server/engines/1-9000000000-aaaaaaaaaaaaaaaa/elevenex-engine");
    std::fs::create_dir_all(engine.parent().unwrap()).unwrap();
    testkit::put_program(env!("CARGO_BIN_EXE_elevenex-engine"), &engine).unwrap();

    let mut node = Command::new("node");
    match std::env::var_os("CONNECT_DESKTOP") {
        Some(bundle) => node.arg(bundle),
        None => {
            node.arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../connect/tests/desktop/run.mjs"))
        }
    };
    let mut desktop = Talking::start(node.env("FOLDER", folder.path()).env("GREETING", "engine"));
    let port = desktop.hear("port ").await;
    let connect = |arguments: &[&str]| {
        let mut command = Command::new(program());
        command.arg0("connect").args(arguments).env("CONNECT_PORT", &port);
        command.env("HOME", &home).env("PATH", &path);
        command
    };

    let mut server = Talking::start(&mut connect(&["enroll", "--from-desktop"]));
    server.say(r#"{"account":"github:123"}"#).await;
    let id = server.hear_json("open").await["id"].as_str().unwrap().to_owned();
    let code = server.hear_json("confirm").await["code"].as_str().unwrap().to_owned();
    desktop.say("code").await;
    assert_eq!(desktop.hear("code ").await, code);
    desktop.say("approve").await;
    server.say(&code).await;
    assert_eq!(server.hear_json("ready").await["id"], id.as_str());
    assert!(server.process.wait().await.unwrap().success());
    let unit = home.join(".elevenex/server/connect/elevenex-connect.service");
    let started = std::fs::read_to_string(&calls).unwrap();
    assert_eq!(
        started,
        format!(
            "--user show-environment\n--user enable {}\n--user daemon-reload\n--user restart elevenex-connect.service\n",
            unit.display()
        )
    );
    let unit = std::fs::read_to_string(unit).unwrap();
    let current = home.join(".elevenex/server/current");
    assert!(
        unit.contains(&format!(
            "ExecStart=\"{}/elevenex-engine\" connect serve",
            current.display()
        )),
        "{unit}"
    );
    assert_eq!(std::fs::read_link(current).unwrap(), engine.parent().unwrap());

    // What systemd does now.
    let mut service = connect(&["serve"]).kill_on_drop(true).spawn().unwrap();
    assert_eq!(desktop.hear("published ").await, "server");
    desktop.say("dial").await;
    assert_eq!(desktop.hear("heard ").await, "ready", "the bridge of the engine answers");
    // One service at a time, and one account.
    assert!(!connect(&["serve"]).stderr(Stdio::null()).status().await.unwrap().success());
    let mut again = Talking::start(&mut connect(&["enroll", "--from-desktop"]));
    again.say(r#"{"account":"github:123"}"#).await;
    assert!(again.hear_json("failed").await["message"].as_str().unwrap().contains("already"));

    desktop.say("remove").await;
    let ended = tokio::time::timeout(Duration::from_secs(10), service.wait()).await;
    assert!(ended.expect("it goes on").unwrap().success(), "systemd would start it again");
    assert!(!home.join(".elevenex/server/connect/identity").exists());
    // The engine has no reason to stay.
    let stop = Command::new("pkill").arg("-f").arg(engine.to_str().unwrap()).status().await;
    assert!(stop.unwrap().success());
}
