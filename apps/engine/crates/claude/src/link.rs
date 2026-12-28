//! The two pipes to a running Claude Code: lines out, and which request an
//! answer belongs to.

use base::{Error, Life, Result};
use harness::Json;
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};
use tokio::{
    io::AsyncWriteExt,
    process::ChildStdin,
    sync::{mpsc, oneshot},
};

/// Every request is answered at once, before any work it starts.
const PATIENCE: Duration = Duration::from_secs(30);

pub struct Link {
    lines: mpsc::Sender<Outgoing>,
    waiting: Mutex<Waiting>,
    next: AtomicU64,
}

enum Outgoing {
    Line(Vec<u8>, oneshot::Sender<()>),
    /// Close stdin, which asks Claude Code to leave.
    End,
}

#[derive(Default)]
struct Waiting {
    ended: bool,
    requests: FxHashMap<String, Waiter>,
}
enum Waiter {
    Caller(oneshot::Sender<Reply>),
    Reader(Topic),
}

/// Requests the reader makes for itself and handles in order with the rest.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Topic {
    Context,
    Plan,
    Schedule,
    Applied,
}

pub type Reply = std::result::Result<Json, Refusal>;
#[derive(Debug)]
pub struct Refusal {
    pub message: String,
    pub code: Option<String>,
}

/// The line was not handed over completely, so it had no effect.
#[derive(Debug)]
pub struct NotSent;

impl Link {
    pub fn new(mut stdin: ChildStdin, life: &Life) -> Self {
        let (lines, mut queue) = mpsc::channel(64);
        // A task of its own, so that a caller giving up cannot leave half a
        // line in the pipe.
        life.spawn(async move {
            while let Some(Outgoing::Line(line, written)) = queue.recv().await {
                if stdin.write_all(&line).await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
                let _ = written.send(());
            }
        });
        Self { lines, waiting: Mutex::default(), next: AtomicU64::new(1) }
    }

    pub async fn write(&self, message: &impl Serialize) -> std::result::Result<(), NotSent> {
        let (written, done) = oneshot::channel();
        let line = line(message).ok_or(NotSent)?;
        self.lines.send(Outgoing::Line(line, written)).await.map_err(|_| NotSent)?;
        done.await.map_err(|_| NotSent)
    }

    /// Ask for something and wait for the answer.
    pub async fn ask(&self, request: Value) -> Result<Json> {
        match self.reply(request, PATIENCE).await? {
            Ok(answer) => Ok(answer),
            Err(refusal) => {
                let kind = match refusal.code.as_deref() {
                    Some("not_found") => base::Kind::NotFound,
                    _ => base::Kind::Invalid,
                };
                let message = base::clip(&refusal.message, 600).text.to_owned();
                Err(Error::new(kind, message).code("agent-refused"))
            }
        }
    }

    async fn reply(&self, request: Value, patience: Duration) -> Result<Reply> {
        let (answered, answer) = oneshot::channel();
        let id = self.expect(Waiter::Caller(answered)).ok_or_else(stopped)?;
        // Forgets the request when the caller gives up.
        let _forget = Forget { link: self, id: &id };
        self.write(&envelope(&id, request)).await.map_err(|NotSent| stopped())?;
        match tokio::time::timeout(patience, answer).await {
            Ok(Ok(reply)) => Ok(reply),
            Ok(Err(_)) => Err(stopped()),
            Err(_) => {
                Err(Error::timeout("Claude Code did not answer in time.").code("agent-silent"))
            }
        }
    }

    /// Ask without waiting; the reader gets the answer. Skipped when the pipe
    /// is busy, since everything asked this way is asked again later.
    pub fn ask_for(&self, topic: Topic, request: Value) {
        let Some(id) = self.expect(Waiter::Reader(topic)) else { return };
        let sent = line(&envelope(&id, request)).is_some_and(|line| {
            self.lines.try_send(Outgoing::Line(line, oneshot::channel().0)).is_ok()
        });
        if !sent {
            self.waiting.lock().requests.remove(&id);
        }
    }

    fn expect(&self, waiter: Waiter) -> Option<String> {
        let id = format!("engine-{}", self.next.fetch_add(1, Ordering::Relaxed));
        let mut waiting = self.waiting.lock();
        if waiting.ended {
            return None;
        }
        waiting.requests.insert(id.clone(), waiter);
        Some(id)
    }

    /// Hand an answer to whoever waits for it. Returned when that is the reader.
    pub fn answered(&self, id: &str, reply: Reply) -> Option<(Topic, Reply)> {
        match self.waiting.lock().requests.remove(id)? {
            Waiter::Caller(caller) => {
                let _ = caller.send(reply);
                None
            }
            Waiter::Reader(topic) => Some((topic, reply)),
        }
    }

    /// Ask it to leave.
    pub async fn finish(&self) {
        let _ = self.lines.send(Outgoing::End).await;
    }
    /// It left. Everyone waiting is told.
    pub fn ended(&self) {
        let mut waiting = self.waiting.lock();
        waiting.ended = true;
        waiting.requests.clear();
    }
}

struct Forget<'a> {
    link: &'a Link,
    id: &'a str,
}
impl Drop for Forget<'_> {
    fn drop(&mut self) {
        self.link.waiting.lock().requests.remove(self.id);
    }
}

pub fn stopped() -> Error {
    Error::unavailable("Claude Code is no longer running.").code("agent-stopped")
}

fn envelope(id: &str, request: Value) -> Value {
    json!({ "type": "control_request", "request_id": id, "request": request })
}
fn line(message: &impl Serialize) -> Option<Vec<u8>> {
    let mut line = serde_json::to_vec(message).ok()?;
    line.push(b'\n');
    Some(line)
}
