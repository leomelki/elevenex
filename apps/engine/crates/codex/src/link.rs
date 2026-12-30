//! One connection to an app-server: requests, replies and routing.
//!
//! The protocol is JSON-RPC, one message per line, in both directions. Codex
//! asks us things too, such as whether a command may run.

use crate::{
    account::Account,
    inbox::{Inbox, Message, Topic},
    wire::TurnReply,
};
use base::{Context, Error, Kind, Life, Result};
use bytes::Bytes;
use parking_lot::Mutex;
use proc::{Child, Lines, StderrTail};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json, value::RawValue};
use std::{borrow::Cow, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt},
    sync::{OwnedSemaphorePermit, mpsc, oneshot, watch},
};
use tokio_util::sync::CancellationToken;

/// A page of history is one line. The largest seen is 8 MB.
const LINE_LIMIT: usize = 256 * 1024 * 1024;
const START_LIMIT: Duration = Duration::from_secs(30);
const CALL_LIMIT: Duration = Duration::from_secs(60);
/// Larger replies are parsed away from the async threads.
const LARGE: usize = 256 * 1024;

/// Codex's own code for "too busy, not looked at".
const OVERLOADED: i64 = -32001;
/// JSON-RPC codes for requests that were understood and not carried out.
const REJECTED: [i64; 3] = [-32600, -32601, -32602];

/// Sent often and used by nothing here.
const UNWANTED: &[&str] = &[
    "account/gatewayOAuth/changed",
    "app/list/updated",
    "item/commandExecution/outputDelta",
    "item/fileChange/outputDelta",
    "item/fileChange/patchUpdated",
    "item/mcpToolCall/progress",
    "mcpServer/startupStatus/updated",
    "rawResponse/completed",
    "remoteControl/status/changed",
    "thread/goal/cleared",
    "thread/goal/updated",
    "thread/name/updated",
    "thread/readState/changed",
    "turn/diff/updated",
    "turn/moderationMetadata",
];

/// Why a request has no result.
#[derive(Debug)]
pub enum CallError {
    /// Codex said no. Nothing happened.
    Refused(String),
    /// It was never sent.
    Offline(Error),
    /// It may have been carried out.
    Unsure(Error),
}
impl From<CallError> for Error {
    fn from(error: CallError) -> Self {
        match error {
            CallError::Refused(message) => Error::conflict(message).code("codex-refused"),
            CallError::Offline(error) | CallError::Unsure(error) => error,
        }
    }
}

/// Something to do with a reply before anything after it is read.
#[derive(Clone)]
pub enum Hook {
    None,
    /// The reply names a thread. Its messages go here from now on.
    Adopt(Inbox),
    /// Report the turn the reply names as [`Message::TurnReply`].
    Turn(Inbox),
}

struct Waiting {
    reply: oneshot::Sender<Result<Bytes, Failure>>,
    hook: Hook,
}

#[derive(Default)]
struct State {
    next: u64,
    down: bool,
    waiting: FxHashMap<u64, Waiting>,
    resuming: FxHashSet<String>,
    /// Which conversation a thread belongs to. Subagents share their parent's.
    routes: FxHashMap<String, Inbox>,
}

pub struct Link {
    outbox: mpsc::Sender<Vec<u8>>,
    state: Mutex<State>,
    pub users: watch::Sender<usize>,
    account: Arc<Account>,
    end: CancellationToken,
    gone: CancellationToken,
}

pub struct Pipes {
    pub reader: Box<dyn AsyncRead + Send + Unpin>,
    pub writer: Box<dyn AsyncWrite + Send + Unpin>,
    pub process: Option<Child>,
    pub stderr: StderrTail,
}

#[derive(Deserialize)]
struct Envelope<'a> {
    #[serde(borrow)]
    id: Option<&'a RawValue>,
    #[serde(borrow)]
    method: Option<Cow<'a, str>>,
    #[serde(borrow)]
    params: Option<&'a RawValue>,
    #[serde(borrow)]
    result: Option<&'a RawValue>,
    error: Option<Rejection>,
}
#[derive(Deserialize)]
struct Rejection {
    code: i64,
    message: String,
}

/// Enough of a message to know whose it is.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Address {
    thread_id: Option<String>,
    thread: Option<ThreadAddress>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadAddress {
    id: String,
    parent_thread_id: Option<String>,
}

impl Link {
    /// Connect and introduce ourselves. Dropping the future ends the process.
    pub async fn open(life: &Life, pipes: Pipes, account: Arc<Account>) -> Result<Arc<Self>> {
        let Pipes { reader, mut writer, process, stderr } = pipes;
        let (outbox, mut outgoing) = mpsc::channel::<Vec<u8>>(256);
        let link = Arc::new(Self {
            outbox,
            state: Mutex::default(),
            users: watch::Sender::new(0),
            account,
            end: life.token().child_token(),
            gone: CancellationToken::new(),
        });
        let unfinished = link.end.clone().drop_guard();

        let end = link.end.clone();
        life.spawn_graceful(async move {
            let write = async {
                while let Some(line) = outgoing.recv().await {
                    writer.write_all(&line).await?;
                    writer.flush().await?;
                }
                std::io::Result::Ok(())
            };
            // Dropping the writer is how Codex is asked to leave. If writing
            // fails the process is gone, and the reader will notice.
            let _ = end.run_until_cancelled(write).await;
        });
        let reading = link.clone();
        life.spawn_graceful(async move { reading.read(reader, process, stderr).await });

        let client = json!({
            "clientInfo": {
                "name": "elevenex",
                "title": "Elevenex",
                "version": env!("CARGO_PKG_VERSION"),
            },
            "capabilities": {
                "experimentalApi": true,
                "optOutNotificationMethods": UNWANTED,
            },
        });
        let _: Value = link
            .call_with("initialize", client, Hook::None, START_LIMIT)
            .await
            .map_err(|error| {
                Error::unavailable("Codex could not be started.")
                    .code("codex-start")
                    .source_error(Error::from(error))
            })?;
        link.send(&json!({ "method": "initialized" })).await?;
        unfinished.disarm();
        Ok(link)
    }

    pub fn is_down(&self) -> bool {
        self.end.is_cancelled() || self.state.lock().down
    }
    pub async fn gone(&self) {
        self.gone.cancelled().await;
    }
    pub async fn stop(&self) {
        self.end.cancel();
        self.gone.cancelled().await;
    }

    // Requests

    pub async fn call<T: DeserializeOwned + Send + 'static>(
        &self,
        method: &'static str,
        params: Value,
    ) -> Result<T, CallError> {
        self.call_with(method, params, Hook::None, CALL_LIMIT).await
    }

    /// The hook runs exactly once unless this future is dropped, so a caller
    /// that uses one must see it through.
    pub async fn call_with<T: DeserializeOwned + Send + 'static>(
        &self,
        method: &'static str,
        params: Value,
        hook: Hook,
        limit: Duration,
    ) -> Result<T, CallError> {
        let mut pause = Duration::from_millis(50);
        let reply = loop {
            let reply = self.once(method, &params, &hook, limit).await;
            // An unsubscribe can finish before the thread actually closes.
            // Only retry a definite refusal, never an uncertain delivery.
            let retry = match &reply {
                Err(Failure::Overloaded) => true,
                Err(Failure::Call(CallError::Refused(message))) if method == "thread/resume" => {
                    message.ends_with("is closing; retry thread/resume after the thread is closed")
                }
                _ => false,
            };
            if !retry || pause > Duration::from_secs(1) {
                break reply;
            }
            tokio::time::sleep(pause).await;
            pause *= 2;
        };
        let reply = reply.map_err(|failure| {
            if let Hook::Turn(inbox) = &hook {
                inbox.push(Message::TurnReply(None));
            }
            match failure {
                Failure::Call(error) => error,
                Failure::Overloaded => CallError::Offline(
                    Error::unavailable("Codex is busy. Try again in a moment.").code("codex-busy"),
                ),
            }
        })?;
        parse_reply(reply).await.map_err(CallError::Unsure)
    }

    async fn once(
        &self,
        method: &'static str,
        params: &Value,
        hook: &Hook,
        limit: Duration,
    ) -> Result<Bytes, Failure> {
        let (reply, answer) = oneshot::channel();
        let id = {
            let mut state = self.state.lock();
            if state.down {
                return Err(Failure::Call(CallError::Offline(stopped())));
            }
            state.next += 1;
            let id = state.next;
            state.waiting.insert(id, Waiting { reply, hook: hook.clone() });
            id
        };
        let _listed = Listed { link: self, id };
        let work = async {
            let sent = self.send(&json!({ "id": id, "method": method, "params": params })).await;
            sent.map_err(|error| Failure::Call(CallError::Offline(error)))?;
            answer.await.unwrap_or_else(|_| Err(Failure::Call(CallError::Unsure(stopped()))))
        };
        tokio::time::timeout(limit, work).await.unwrap_or_else(|_| {
            let late = Error::timeout("Codex did not answer in time.").code("codex-timeout");
            Err(Failure::Call(CallError::Unsure(late)))
        })
    }

    async fn send(&self, message: &Value) -> Result<()> {
        let mut line = serde_json::to_vec(message)?;
        line.push(b'\n');
        self.outbox.send(line).await.map_err(|_| stopped())
    }

    /// Answer something Codex asked.
    pub async fn answer(&self, id: &RawValue, result: Value) -> Result<()> {
        self.send(&json!({ "id": id, "result": result })).await
    }
    pub async fn decline(&self, id: &RawValue, message: &str) {
        let error = json!({ "code": -32601, "message": message });
        let _ = self.send(&json!({ "id": id, "error": error })).await;
    }

    // Routing

    /// Reserve the id without receiving the previous instance's closing
    /// notifications. Adopt installs the live route as it reads the reply.
    pub fn reserve(self: &Arc<Self>, thread: &str) -> Result<impl Drop + use<>> {
        struct Reservation(Arc<Link>, String);
        impl Drop for Reservation {
            fn drop(&mut self) {
                self.0.state.lock().resuming.remove(&self.1);
            }
        }
        let mut state = self.state.lock();
        if state.routes.get(thread).is_some_and(|inbox| !inbox.is_closed())
            || !state.resuming.insert(thread.to_owned())
        {
            return Err(Error::conflict("This conversation is already open.").code("already-open"));
        }
        Ok(Reservation(self.clone(), thread.to_owned()))
    }
    pub fn unroute(&self, inbox: &Inbox) {
        self.state.lock().routes.retain(|_, other| !other.same(inbox));
    }

    async fn read(
        self: Arc<Self>,
        reader: Box<dyn AsyncRead + Send + Unpin>,
        process: Option<Child>,
        stderr: StderrTail,
    ) {
        let mut lines = Lines::new(reader, LINE_LIMIT);
        let pump = async {
            loop {
                match lines.next().await {
                    Ok(Some(line)) => self.receive(line).await,
                    Ok(None) => break "Codex stopped unexpectedly.",
                    Err(error) => {
                        tracing::error!(?error, "lost the connection to Codex");
                        break "The connection to Codex was lost.";
                    }
                }
            }
        };
        let reason = self.end.run_until_cancelled(pump).await;
        if let Some(reason) = reason {
            tracing::error!(reason, stderr = stderr.text(), "the Codex app-server is gone");
        }
        self.end.cancel();
        let last = State { down: true, ..State::default() };
        let state = std::mem::replace(&mut *self.state.lock(), last);
        for inbox in state.routes.into_values() {
            inbox.push(Message::Down(reason.unwrap_or("Codex was stopped.")));
        }
        // Dropping the entries fails their callers.
        drop(state.waiting);
        if let Some(mut process) = process {
            let _ = process.stop(Duration::from_secs(3)).await;
        }
        self.gone.cancel();
    }

    async fn receive(&self, line: Bytes) {
        let message: Envelope<'_> = match serde_json::from_slice(&line) {
            Ok(message) => message,
            Err(error) => {
                tracing::warn!(%error, "Codex wrote something that is not a message");
                return;
            }
        };
        let part = |raw: Option<&RawValue>| match raw {
            Some(raw) => line.slice_ref(raw.get().as_bytes()),
            None => Bytes::from_static(b"null"),
        };
        match (message.id, message.method) {
            (Some(id), Some(method)) => self.asked(id, &method, part(message.params)).await,
            (None, Some(method)) => self.notified(&method, part(message.params)).await,
            (Some(id), None) => self.replied(id, part(message.result), message.error),
            (None, None) => {}
        }
    }

    fn replied(&self, id: &RawValue, result: Bytes, error: Option<Rejection>) {
        let waiting = id.get().parse().ok().and_then(|id| self.state.lock().waiting.remove(&id));
        let Some(Waiting { reply, hook }) = waiting else { return };
        let outcome = match error {
            None => {
                self.hooked(hook, &result);
                Ok(result)
            }
            Some(Rejection { code: OVERLOADED, .. }) => Err(Failure::Overloaded),
            Some(Rejection { code, message }) if REJECTED.contains(&code) => {
                Err(Failure::Call(CallError::Refused(message)))
            }
            Some(Rejection { code, message }) => {
                tracing::warn!(code, message, "Codex failed a request");
                let error = Error::internal(message).code("codex-failed");
                Err(Failure::Call(CallError::Unsure(error)))
            }
        };
        let _ = reply.send(outcome);
    }

    fn hooked(&self, hook: Hook, result: &[u8]) {
        match hook {
            Hook::None => {}
            Hook::Adopt(inbox) => {
                let address: Address = serde_json::from_slice(result).unwrap_or_default();
                if let Some(thread) = address.thread {
                    let mut state = self.state.lock();
                    if state.routes.get(&thread.id).is_none_or(Inbox::is_closed) {
                        state.routes.insert(thread.id, inbox);
                    }
                }
            }
            Hook::Turn(inbox) => {
                let turn = serde_json::from_slice::<TurnReply>(result).ok();
                inbox.push(Message::TurnReply(turn.map(|reply| reply.turn.id)));
            }
        }
    }

    async fn notified(&self, method: &str, params: Bytes) {
        let Some(topic) = Topic::of(method) else {
            self.account.notified(method, &params);
            return;
        };
        let address: Address = serde_json::from_slice(&params).unwrap_or_default();
        let (thread, parent) = match address.thread {
            Some(thread) => (thread.id, thread.parent_thread_id),
            None => (address.thread_id.unwrap_or_default(), None),
        };
        let inbox = {
            let mut state = self.state.lock();
            // A subagent's messages can follow the news of it immediately, so
            // its route has to exist before the next line is read.
            if matches!(topic, Topic::ItemStarted | Topic::ItemCompleted)
                && let Some(inbox) = state.routes.get(&thread).cloned()
            {
                for child in mentioned_agents(&params) {
                    state.routes.entry(child).or_insert_with(|| inbox.clone());
                }
            }
            if let Some(inbox) = parent.and_then(|parent| state.routes.get(&parent).cloned()) {
                state.routes.entry(thread.clone()).or_insert(inbox);
            }
            state.routes.get(&thread).cloned()
        };
        let Some(inbox) = inbox else { return };
        self.deliver(inbox, params, |params, room| Message::Note { topic, params, _room: room })
            .await;
    }

    async fn asked(&self, id: &RawValue, method: &str, params: Bytes) {
        let address: Address = serde_json::from_slice(&params).unwrap_or_default();
        let thread = address.thread_id.unwrap_or_default();
        let inbox = self.state.lock().routes.get(&thread).cloned();
        let Some(inbox) = inbox else {
            tracing::warn!(method, "Codex asked something nobody here can answer");
            return self.decline(id, "Elevenex cannot answer this request.").await;
        };
        let (own, method) = (id.to_owned(), Box::from(method));
        let ask = |params, room| Message::Ask { id: own, method, params, _room: room };
        if !self.deliver(inbox, params, ask).await {
            self.decline(id, "This conversation is closed.").await;
        }
    }

    async fn deliver(
        &self,
        inbox: Inbox,
        params: Bytes,
        message: impl FnOnce(Bytes, OwnedSemaphorePermit) -> Message,
    ) -> bool {
        let delivered = inbox.deliver(params, message).await;
        if !delivered {
            self.unroute(&inbox);
        }
        delivered
    }
}

/// Removes a request nobody waits for any more.
struct Listed<'a> {
    link: &'a Link,
    id: u64,
}
impl Drop for Listed<'_> {
    fn drop(&mut self) {
        self.link.state.lock().waiting.remove(&self.id);
    }
}

#[derive(Debug)]
enum Failure {
    Call(CallError),
    Overloaded,
}

fn stopped() -> Error {
    Error::unavailable("Codex is not running any more. Try again.").code("codex-stopped")
}

async fn parse_reply<T: DeserializeOwned + Send + 'static>(reply: Bytes) -> Result<T> {
    let large = reply.len() > LARGE;
    let parse = move || serde_json::from_slice(&reply);
    let parsed = if large {
        tokio::task::spawn_blocking(parse)
            .await
            .context(Kind::Internal, "Reading a reply from Codex failed.")?
    } else {
        parse()
    };
    parsed.context(
        Kind::Internal,
        "Codex answered in a way this version of Elevenex does not understand.",
    )
}

/// Threads an item says were started by its own.
fn mentioned_agents(params: &[u8]) -> Vec<String> {
    #[derive(Deserialize)]
    struct Params {
        item: Mention,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Mention {
        agent_thread_id: Option<String>,
        receiver_thread_ids: Option<Vec<String>>,
    }
    let names = |key: &[u8]| memchr::memmem::find(params, key).is_some();
    if !names(b"\"agentThreadId\"") && !names(b"\"receiverThreadIds\"") {
        return Vec::new();
    }
    let Ok(Params { item }) = serde_json::from_slice(params) else { return Vec::new() };
    item.agent_thread_id.into_iter().chain(item.receiver_thread_ids.into_iter().flatten()).collect()
}
