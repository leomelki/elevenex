//! JSON-RPC over the standard streams of one `agy acp` process, shared by
//! every conversation. Messages are routed by the session they belong to.

use base::{Error, Life, Result};
use parking_lot::Mutex;
use proc::{Child, Lines, StderrTail, write_json_line};
use rustc_hash::FxHashMap;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{pin::pin, sync::Arc, time::Duration};
use tokio::{
    process::{ChildStdin, ChildStdout},
    sync::{mpsc, oneshot},
    time::timeout,
};

const LINE_LIMIT: usize = 64 * 1024 * 1024;
const STOP_LIMIT: Duration = Duration::from_secs(5);
/// How long the agent may take over anything but a prompt.
const REPLY_LIMIT: Duration = Duration::from_secs(30);
/// A conversation this far behind makes the others wait, which bounds memory.
const INBOX: usize = 1024;

/// What the agent sends to one session, in the order it did.
#[derive(Debug)]
pub enum Incoming {
    Update(Value),
    Request {
        id: Value,
        method: String,
        params: Value,
    },
    /// A prompt was answered, which means its turn is over.
    Answer {
        ticket: u64,
        outcome: Result<Value, Fault>,
    },
}
pub type Inbox = mpsc::Receiver<Incoming>;

/// The agent said no.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct Fault {
    #[serde(default)]
    pub code: i64,
    #[serde(default)]
    pub message: String,
}

#[derive(Debug)]
pub enum Failure {
    Fault(Fault),
    /// The process ended or did not answer.
    Lost(Error),
}

/// In words, with a code the engine can act on.
impl From<Failure> for Error {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Lost(error) => error,
            Failure::Fault(Fault { code: -32000, .. }) => {
                Error::unavailable(crate::SIGN_IN).code("signed-out")
            }
            Failure::Fault(Fault { code: -32002, .. }) => {
                let text = "Antigravity no longer has this conversation.";
                Error::not_found(text).code("no-history")
            }
            Failure::Fault(fault) => {
                let text = format!("Antigravity refused: {}", base::clip(&fault.message, 400).text);
                Error::invalid(text).code("agent-refused")
            }
        }
    }
}

pub fn gone() -> Error {
    Error::unavailable("Antigravity stopped unexpectedly.").code("agent-exited")
}

type Reply = oneshot::Sender<Result<Value, Fault>>;
enum Waiting {
    /// The session to route to from the moment the answer arrives. Updates
    /// can follow in the same breath, before the caller has run again.
    Call(Reply, Option<(Option<String>, mpsc::Sender<Incoming>)>),
    Prompt(String),
}

#[derive(Default)]
struct Routes {
    last_id: u64,
    waiting: FxHashMap<u64, Waiting>,
    inboxes: FxHashMap<String, mpsc::Sender<Incoming>>,
    ended: bool,
}

/// Dropping it closes the agent's input, which makes it save and leave.
pub struct Connection {
    output: mpsc::UnboundedSender<Value>,
    routes: Arc<Mutex<Routes>>,
}

impl Connection {
    /// `after` runs once the process is gone.
    pub fn over<F: Future<Output = ()> + Send>(
        mut child: Child,
        life: &Life,
        errors: StderrTail,
        after: impl FnOnce() -> F + Send + 'static,
    ) -> Result<Self> {
        let missing = || Error::internal("Antigravity started without its pipes.");
        let stdin = child.stdin.take().ok_or_else(missing)?;
        let stdout = child.stdout.take().ok_or_else(missing)?;
        life.spawn(errors.drain(child.stderr.take().ok_or_else(missing)?));
        let routes = Arc::<Mutex<Routes>>::default();
        let (output, queued) = mpsc::unbounded_channel();
        // A weak sender: replies from here must not keep the process alive.
        let reply = output.downgrade();
        let route = Router { routes: routes.clone(), reply };
        let life = life.clone();
        life.clone().spawn_graceful(async move {
            let mut reading = pin!(route.read(Lines::new(stdout, LINE_LIMIT)));
            let still_talking = tokio::select! {
                () = write(stdin, queued) => true,
                () = &mut reading => false,
                () = life.until_end() => true,
            };
            route.end();
            // Its input is closed by now. Let it save, and keep reading so that
            // a full pipe cannot hold it up.
            let listen = async {
                if still_talking {
                    reading.await;
                }
                std::future::pending::<()>().await;
            };
            tokio::select! {
                () = listen => {}
                stopped = child.stop(STOP_LIMIT) => if let Err(error) = stopped {
                    tracing::debug!(?error, "Antigravity could not be observed leaving");
                },
            }
            drop(child);
            after().await;
        });
        Ok(Self { output, routes })
    }

    pub fn ended(&self) -> bool {
        self.routes.lock().ended
    }

    fn write(&self, message: Value) {
        // If the agent is gone, whoever waits hears it from the routes.
        let _ = self.output.send(message);
    }
    fn send(&self, method: &str, params: Value, waiting: Waiting) -> Result<u64, Failure> {
        let mut routes = self.routes.lock();
        if routes.ended {
            return Err(Failure::Lost(gone()));
        }
        routes.last_id += 1;
        let id = routes.last_id;
        routes.waiting.insert(id, waiting);
        drop(routes);
        let mut message = json!({ "jsonrpc": "2.0", "id": id, "method": method });
        message["params"] = params;
        self.write(message);
        Ok(id)
    }

    async fn call(
        &self,
        method: &str,
        params: Value,
        session: Option<(Option<String>, mpsc::Sender<Incoming>)>,
    ) -> Result<Value, Failure> {
        let (reply, answer) = oneshot::channel();
        let id = self.send(method, params, Waiting::Call(reply, session))?;
        match timeout(REPLY_LIMIT, answer).await {
            Ok(Ok(outcome)) => outcome.map_err(Failure::Fault),
            Ok(Err(_)) => Err(Failure::Lost(gone())),
            Err(_) => {
                self.routes.lock().waiting.remove(&id);
                let text = "Antigravity did not answer in time.";
                Err(Failure::Lost(Error::timeout(text).code("agent-timeout")))
            }
        }
    }
    pub async fn request(&self, method: &str, params: Value) -> Result<Value, Failure> {
        self.call(method, params, None).await
    }

    /// Create, copy or resume a session and receive what is sent to it.
    pub async fn open(
        &self,
        method: &str,
        params: Value,
    ) -> Result<(String, Value, Inbox), Failure> {
        let (sender, inbox) = mpsc::channel(INBOX);
        // A copy gets an id of its own. Only resuming keeps the one we name.
        let known = (method == "session/resume").then(|| text(&params["sessionId"]));
        let opened = self.call(method, params, Some((known.clone(), sender))).await?;
        let id = known.or_else(|| opened["sessionId"].as_str().map(str::to_owned));
        let missing = || Failure::Lost(Error::internal("Antigravity named no session."));
        Ok((id.ok_or_else(missing)?, opened, inbox))
    }

    /// Write a prompt. The answer arrives in the session's inbox.
    pub fn prompt(&self, session: &str, blocks: Vec<Value>) -> Result<u64, Failure> {
        let mut params = json!({ "sessionId": session });
        params["prompt"] = Value::Array(blocks);
        self.send("session/prompt", params, Waiting::Prompt(session.to_owned()))
    }
    pub fn notify(&self, method: &str, params: Value) {
        self.write(json!({ "jsonrpc": "2.0", "method": method, "params": params }));
    }
    pub fn respond(&self, id: &Value, result: Value) {
        self.write(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
    }
    /// For requests we did not say we support.
    pub fn decline(&self, id: &Value) {
        let error = json!({ "code": -32601, "message": "Not supported." });
        self.write(json!({ "jsonrpc": "2.0", "id": id, "error": error }));
    }
    /// End a session and stop listening to it, without waiting.
    pub fn leave(&self, session: &str) {
        let id = {
            let mut routes = self.routes.lock();
            routes.inboxes.remove(session);
            routes.last_id += 1;
            routes.last_id
        };
        let params = json!({ "sessionId": session });
        self.write(
            json!({ "jsonrpc": "2.0", "id": id, "method": "session/close", "params": params }),
        );
    }
}

pub fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

/// Ends when the connection is dropped, which closes the agent's input.
async fn write(mut stdin: ChildStdin, mut queued: mpsc::UnboundedReceiver<Value>) {
    while let Some(line) = queued.recv().await {
        if write_json_line(&mut stdin, &line).await.is_err() {
            // Reading goes on: the agent may still have something to say.
            return std::future::pending().await;
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Frame {
    id: Option<Value>,
    method: Option<String>,
    params: Value,
    result: Value,
    error: Option<Fault>,
}

struct Router {
    routes: Arc<Mutex<Routes>>,
    reply: mpsc::WeakUnboundedSender<Value>,
}

impl Router {
    async fn read(&self, mut lines: Lines<ChildStdout>) {
        loop {
            let line = match lines.next().await {
                Ok(Some(line)) => line,
                Ok(None) => return,
                Err(error) => return tracing::warn!(?error, "lost Antigravity's output"),
            };
            let frame = if line.len() > 256 * 1024 {
                let read = tokio::task::spawn_blocking(move || serde_json::from_slice(&line));
                match read.await {
                    Ok(frame) => frame,
                    Err(error) => {
                        return tracing::warn!(?error, "could not read Antigravity's output");
                    }
                }
            } else {
                serde_json::from_slice(&line)
            };
            match frame {
                Ok(frame) => self.route(frame).await,
                Err(_) => tracing::debug!("Antigravity wrote a line that is not a message"),
            }
        }
    }

    async fn route(&self, frame: Frame) {
        let Some(method) = frame.method else {
            let Some(id) = frame.id.as_ref().and_then(Value::as_u64) else { return };
            let outcome = match frame.error {
                Some(fault) => Err(fault),
                None => Ok(frame.result),
            };
            return self.answer(id, outcome).await;
        };
        let mut params = frame.params;
        let session = params["sessionId"].as_str().unwrap_or_default();
        let inbox = self.routes.lock().inboxes.get(session).cloned();
        let message = match (frame.id.clone(), method.as_str()) {
            (None, "session/update") => Incoming::Update(params["update"].take()),
            (None, _) => return,
            (Some(id), _) => Incoming::Request { id, method, params },
        };
        let delivered = match inbox {
            Some(inbox) => inbox.send(message).await.is_ok(),
            None => false,
        };
        if let (false, Some(id), Some(reply)) = (delivered, frame.id, self.reply.upgrade()) {
            let error = json!({ "code": -32602, "message": "This session is closed." });
            let _ = reply.send(json!({ "jsonrpc": "2.0", "id": id, "error": error }));
        }
    }

    async fn answer(&self, id: u64, outcome: Result<Value, Fault>) {
        let inbox = {
            let mut routes = self.routes.lock();
            match routes.waiting.remove(&id) {
                None => return,
                Some(Waiting::Call(reply, session)) => {
                    if let (Ok(result), Some((known, inbox))) = (&outcome, session) {
                        let id = known.unwrap_or_else(|| text(&result["sessionId"]));
                        routes.inboxes.insert(id, inbox);
                    }
                    let _ = reply.send(outcome);
                    return;
                }
                Some(Waiting::Prompt(session)) => routes.inboxes.get(&session).cloned(),
            }
        };
        if let Some(inbox) = inbox {
            let _ = inbox.send(Incoming::Answer { ticket: id, outcome }).await;
        }
    }

    /// Everyone waiting finds their channel closed.
    fn end(&self) {
        let mut routes = self.routes.lock();
        *routes = Routes { ended: true, ..Routes::default() };
    }
}
