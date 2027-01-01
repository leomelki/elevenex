//! A server that joins the account of a desktop and is reached by it. The desktop
//! is the desktop's own code, run by Node, and so is the service between them.
//! Needs the workspace's `node_modules`.
#![cfg(not(any(target_os = "android", target_os = "ios")))]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use base::Result;
use connect::{Ask, Guest, Relay, Store, join, leave, serve};
use std::{path::Path, process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
};

#[path = "desktop/viewer.rs"]
mod viewer;

const ACCOUNT: &str = "github:123";

struct Desktop {
    _process: Child,
    to: ChildStdin,
    from: Lines<BufReader<ChildStdout>>,
    port: u16,
    folder: tempfile::TempDir,
}

impl Desktop {
    async fn new() -> Self {
        let folder = testkit::folder().unwrap();
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/desktop/run.mjs");
        let mut process = Command::new("node")
            .arg(script)
            .env("FOLDER", folder.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let from = BufReader::new(process.stdout.take().unwrap()).lines();
        let to = process.stdin.take().unwrap();
        let mut desktop = Self { _process: process, to, from, port: 0, folder };
        desktop.port = desktop.hear("port ").await.parse().unwrap();
        desktop
    }
    async fn say(&mut self, word: &str) {
        self.to.write_all(format!("{word}\n").as_bytes()).await.unwrap();
    }
    async fn hear(&mut self, what: &str) -> String {
        let line = tokio::time::timeout(Duration::from_secs(20), self.from.next_line()).await;
        let line = line.expect("the desktop is silent").unwrap().expect("the desktop has ended");
        line.strip_prefix(what).unwrap_or_else(|| panic!("{line:?} instead of {what:?}")).to_owned()
    }
    fn store(&self) -> Store {
        Store::new(self.folder.path())
    }
}

/// The person looks at both screens.
struct Person<'a> {
    desktop: &'a mut Desktop,
    then: &'static str,
    opened: String,
}

impl Ask for Person<'_> {
    async fn open(&mut self, url: &str, id: &str, code: &str) -> Result<()> {
        assert!(url.ends_with(&"l".repeat(43)));
        assert_eq!(code.replace('-', "").to_lowercase(), id[..16]);
        id.clone_into(&mut self.opened);
        Ok(())
    }
    async fn compare(&mut self, code: &str, id: &str) -> Result<String> {
        assert_eq!(id, self.opened);
        self.desktop.say("code").await;
        let shown = self.desktop.hear("code ").await;
        assert_eq!(shown, code, "both show the same");
        self.desktop.say(self.then).await;
        Ok(if self.then == "nothing" { "0000-0000-0000-0000".into() } else { shown })
    }
}

/// Answers in capitals.
struct Loud;
impl Guest for Loud {
    async fn welcome(&self, mut stream: impl AsyncRead + AsyncWrite + Send + Unpin + 'static) {
        let mut heard = [0; 5];
        stream.read_exact(&mut heard).await.unwrap();
        stream.write_all(&heard.to_ascii_uppercase()).await.unwrap();
        stream.flush().await.unwrap();
        let _ = stream.read(&mut heard).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_joins_and_is_reached_until_it_is_removed() {
    let mut desktop = Desktop::new().await;
    let (relay, store) = (Arc::new(Relay::local(desktop.port)), desktop.store());
    let mut person = Person { desktop: &mut desktop, then: "approve", opened: String::new() };
    let id = join(&relay, &store, "github", "Server", Some(ACCOUNT), &mut person).await.unwrap();
    let session = Arc::new(store.load().unwrap().expect("it is kept"));
    assert_eq!((session.identity.id(), &*session.account), (id.clone(), ACCOUNT));
    let mut person = Person { desktop: &mut desktop, then: "approve", opened: String::new() };
    let again = join(&relay, &store, "github", "Server", Some(ACCOUNT), &mut person).await;
    assert!(again.unwrap_err().has_code("already-joined"));

    let serving = tokio::spawn(serve(relay.clone(), session, Arc::new(Loud)));
    assert_eq!(desktop.hear("published ").await, "server");
    for (word, answer) in [("dial", "HELLO"), ("dial as another", "refused"), ("dial", "HELLO")] {
        desktop.say(word).await;
        assert_eq!(desktop.hear("heard ").await, answer, "{word}");
    }
    desktop.say("remove").await;
    let ended = tokio::time::timeout(Duration::from_secs(10), serving).await;
    assert!(ended.expect("it goes on").unwrap().has_code("connect-revoked"));
    // Being gone there is what leaving is for.
    leave(&relay, &store).await.unwrap();
    assert!(store.load().unwrap().is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_is_kept_of_a_join_that_is_not_right() {
    for (then, account, why) in [
        ("nothing", ACCOUNT, "codes differ"),
        ("approve", "github:456", "another account"),
        ("forge", ACCOUNT, "not approved by the others"),
    ] {
        let mut desktop = Desktop::new().await;
        let (relay, store) = (Relay::local(desktop.port), desktop.store());
        let mut person = Person { desktop: &mut desktop, then, opened: String::new() };
        let refused = join(&relay, &store, "github", "Server", Some(account), &mut person).await;
        let id = person.opened;
        let error = refused.expect_err(why);
        assert!(error.message().contains(why), "{error}");
        assert!(store.load().unwrap().is_none());
        assert_eq!(desktop.hear("revoked ").await, id, "the service is told");
    }
}
