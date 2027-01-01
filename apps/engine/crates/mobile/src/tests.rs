//! Host-only. No production entry point can supply a relay or fixture.
#![allow(clippy::unwrap_used)] // Stop each disposable trial at its first failed assertion.
use super::*;
use futures_util::SinkExt;
use serde_json::{Value, json};
use std::{
    ffi::CStr,
    io::{self, BufRead, IsTerminal, Read, Write},
    path::Path,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
use tokio_tungstenite::{
    accept_async,
    tungstenite::{Message, protocol::Role},
};
mod login;
mod trial;

struct Phone(u64);
impl Drop for Phone {
    fn drop(&mut self) {
        ex_mobile_close(self.0);
    }
}
impl Phone {
    fn local(profile: &Path, port: u16, saved: Option<&str>) -> Self {
        let restored = saved.map(|s| Viewer::restore(s.as_bytes()).unwrap());
        Self(start(profile.to_owned(), restored, Relay::local(port)).unwrap())
    }
    fn send(&self, command: Value) {
        let text = CString::new(command.to_string()).unwrap();
        assert_eq!(unsafe { ex_mobile_send(self.0, text.as_ptr()) }, 1);
    }
    fn next(&self, kind: &str) -> Value {
        let event = receive(self.0, 8000).unwrap();
        assert_eq!(event["type"], kind);
        if kind != "store" {
            assert!(!event.to_string().contains(&"t".repeat(43)));
        }
        event
    }
    fn phase(&self, phase: &str) -> Value {
        let mut state = self.next("state");
        if phase != "offline" && state["phase"] == "offline" {
            state = self.next("state");
        }
        assert_eq!(state["phase"], phase);
        state
    }
    fn ack(&self, write: &Value, ok: bool) {
        self.send(json!({"type":"stored","id":write["id"],"ok":ok}));
    }
}

fn receive(handle: u64, ms: u32) -> Option<Value> {
    let raw = ex_mobile_next(handle, ms);
    if raw.is_null() {
        return None;
    }
    let value = unsafe { serde_json::from_slice(CStr::from_ptr(raw).to_bytes()) };
    unsafe { ex_mobile_free(raw) };
    Some(value.unwrap())
}

#[test]
#[ignore = "Use private pipes and a disposable loopback relay. See docs/phone-connect.md."]
fn local_driver() {
    assert!(!io::stdin().is_terminal() && !io::stdout().is_terminal());
    let port = std::env::var("ELEVENEX_TEST_RELAY_PORT").unwrap().parse().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let phone = Phone::local(dir.path(), port, None);
    let handle = phone.0;
    let output = thread::spawn(move || {
        let mut out = io::stdout().lock();
        while let Some(event) = receive(handle, u32::MAX) {
            // Private protocol pipe only. Store and launch must never go to logs.
            if writeln!(out, "{event}").and_then(|_| out.flush()).is_err() {
                break;
            }
        }
    });
    let mut input = io::stdin().lock();
    loop {
        let mut line = Vec::new();
        if input.by_ref().take((COMMAND_LIMIT + 1) as u64).read_until(b'\n', &mut line).unwrap()
            == 0
        {
            break;
        }
        assert_eq!(line.pop(), Some(b'\n'));
        let text = CString::new(line).unwrap();
        assert_eq!(unsafe { ex_mobile_send(handle, text.as_ptr()) }, 1);
    }
    drop(phone);
    output.join().unwrap();
}

#[tokio::test(start_paused = true)]
async fn watch_changes_do_not_extend_the_ping_deadline() {
    use tokio_tungstenite::WebSocketStream;
    let (a, b) = tokio::io::duplex(8192);
    let socket = connect::Socket::from_raw_socket(Box::new(a), Role::Client, None).await;
    let mut watch = watch::Watch::new(socket);
    let mut server = WebSocketStream::from_raw_socket(b, Role::Server, None).await;
    tokio::time::advance(Duration::from_secs(50)).await;
    server.send(Message::Ping(Default::default())).await.unwrap();
    let changed = Message::text(r#"{"kind":"changed"}"#);
    server.send(changed.clone()).await.unwrap();
    assert!(watch.changed().await.is_some());
    tokio::time::advance(Duration::from_secs(50)).await;
    server.send(changed).await.unwrap();
    assert!(watch.changed().await.is_some());
    let at = tokio::time::Instant::now();
    assert!(watch.changed().await.is_none());
    assert_eq!(at.elapsed(), Duration::from_secs(10));
}

fn restored() -> (String, String) {
    let identity = connect::Identity::new().unwrap();
    let id = identity.id();
    let session = connect::Session {
        identity,
        token: "t".repeat(43),
        account: "github:123".into(),
        root: id.clone(),
    };
    (json!({"session":session,"confirmed":true,"revoked":[]}).to_string(), id)
}

async fn head(stream: &mut TcpStream) -> String {
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"\r\n\r\n") {
        assert!(bytes.len() < 8192);
        bytes.push(stream.read_u8().await.unwrap());
    }
    String::from_utf8(bytes).unwrap()
}

async fn reply(stream: &mut TcpStream, body: &Value) {
    let body = body.to_string();
    stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn watch_loss_cancels_stale_directory_and_revocation_erases_only_this_enrollment() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let profile = tempfile::tempdir().unwrap();
    let (saved, id) = restored();
    let own = profile.path().join(format!("phone-{id}"));
    std::fs::create_dir(&own).unwrap();
    let other = profile.path().join("unrelated");
    std::fs::create_dir(&other).unwrap();
    let phone = Phone::local(profile.path(), listener.local_addr().unwrap().port(), Some(&saved));
    let accept = || async {
        tokio::time::timeout(Duration::from_secs(5), listener.accept()).await.unwrap().unwrap().0
    };
    phone.phase("offline");
    let mut watch = accept_async(accept().await).await.unwrap();
    let mut stale = accept().await;
    assert!(head(&mut stale).await.starts_with("GET /v1/devices "));
    watch.close(None).await.unwrap();
    let offline = phone.phase("offline");
    assert_eq!(offline["devices"], json!([]));
    phone.send(json!({"type":"refresh"}));
    let mut watch = accept_async(accept().await).await.unwrap();
    let mut directory = accept().await;
    assert!(head(&mut directory).await.contains(&format!("Bearer {}", "t".repeat(43))));
    let rows = json!({"account":"github:123","devices":[
        {"id":id,"name":"Phone\u{202e}","pending":false,"online":true}
    ]});
    reply(&mut directory, &rows).await;
    let state = phone.phase("online");
    assert_eq!(state["devices"][0]["name"], "Unnamed device");
    assert!(state["devices"][0]["host"].is_null());
    assert_eq!(state["devices"][0]["online"], false);
    watch.send(Message::text(r#"{"kind":"changed"}"#)).await.unwrap();
    let mut denied = accept().await;
    let _ = head(&mut denied).await;
    denied.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n").await.unwrap();
    let clear = phone.next("store");
    assert!(clear.get("value").unwrap().is_null());
    phone.ack(&clear, true);
    phone.phase("signed-out");
    assert!(!own.exists() && other.exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_erase_is_terminal_and_close_interrupts_a_silent_watch_upgrade() {
    tokio::time::timeout(Duration::from_secs(10), silent_watch_and_erase()).await.unwrap();
}

async fn silent_watch_and_erase() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let profile = tempfile::tempdir().unwrap();
    let (saved, _) = restored();
    let port = listener.local_addr().unwrap().port();
    let phone = Phone::local(profile.path(), port, Some(&saved));
    phone.phase("offline");
    let (mut upgrade, _) = listener.accept().await.unwrap();
    assert!(head(&mut upgrade).await.starts_with("GET /v1/watch "));
    drop(phone);
    assert_eq!(upgrade.read(&mut [0]).await.unwrap(), 0);
    let phone = Phone::local(profile.path(), port, Some(&saved));
    phone.phase("offline");
    let (mut upgrade, _) = listener.accept().await.unwrap();
    let _ = head(&mut upgrade).await;
    phone.send(json!({"type":"sign-out"}));
    let clear = phone.next("store");
    assert!(clear.get("value").unwrap().is_null());
    phone.ack(&clear, false);
    let (mut logout, _) = listener.accept().await.unwrap();
    assert!(head(&mut logout).await.starts_with("POST /v1/revoke "));
    reply(&mut logout, &json!({})).await;
    assert!(phone.phase("signed-out")["error"].is_string());
    assert!(receive(phone.0, 50).is_none());
}
