//! One run of the host: its pipes, what was asked of it and who looks at it.
//!
//! Both directions carry `u32 length | u8 kind | rest`, numbers big-endian:
//! kind 0 is JSON between the two programs, kinds 1 and 2 are text and bytes of
//! a viewer, after its number as a `u32`. `channel.ts` is the other end.

use crate::view::{Packet, Packets};
use base::{Context, Error, Kind, Result, SessionId, TaskId};
use bytes::{Buf, Bytes, BytesMut};
use parking_lot::Mutex;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::{path::Path, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout},
    sync::{Notify, OwnedSemaphorePermit, mpsc, oneshot},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

const LARGEST: usize = 16 << 20;
const CONTROL: u8 = 0;
const TEXT: u8 = 1;
const BINARY: u8 = 2;

/// What the host is told.
#[derive(Serialize)]
#[serde(tag = "do", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub(crate) enum Order<'a> {
    Start {
        data: &'a Path,
        own_ports: &'a [u16],
        #[serde(skip_serializing_if = "Option::is_none")]
        ffmpeg: Option<&'a Path>,
        /// Libraries and fonts for Chromium, where the machine has none.
        #[serde(skip_serializing_if = "Option::is_none")]
        runtime: Option<&'a Path>,
        #[serde(skip_serializing_if = "Option::is_none")]
        helper: Option<&'a Path>,
    },
    State {
        task: TaskId,
        ports: &'a [u16],
    },
    Run {
        task: TaskId,
        session: SessionId,
        code: &'a str,
        timeout_ms: u64,
    },
    Reset {
        task: TaskId,
        session: SessionId,
    },
    View {
        task: TaskId,
        ports: &'a [u16],
        viewer: u32,
    },
    Close {
        task: TaskId,
    },
    Ports {
        task: TaskId,
        ports: &'a [u16],
    },
    Cancel {
        id: u64,
    },
    Leave {
        viewer: u32,
    },
    Drained {
        viewer: u32,
        bytes: usize,
    },
    Answer {
        ask: u64,
        open: bool,
    },
}

#[derive(Serialize)]
struct Numbered<'a> {
    id: u64,
    #[serde(flatten)]
    order: Order<'a>,
}

/// What the host says. Which fields there are says what it is about.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Said {
    ready: Option<String>,
    /// The answer to an order.
    id: Option<u64>,
    ok: Option<Box<RawValue>>,
    error: Option<Refusal>,
    /// The browser runs, and now the code does.
    began: Option<u64>,
    task: Option<TaskId>,
    open: Option<bool>,
    requests: Option<Vec<crate::Request>>,
    /// Whether this conversation may have a page of the task.
    ask: Option<u64>,
    session: Option<SessionId>,
    /// The host wants nothing more to do with this viewer.
    ended: Option<u32>,
}
#[derive(Deserialize)]
struct Refusal {
    code: String,
    message: String,
}

/// Whoever started the host hears this from it.
pub(crate) trait Listener: Send + Sync + 'static {
    fn requests(&self, task: TaskId, requests: Vec<crate::Request>);
    fn closed(&self, task: TaskId);
    fn ask(&self, process: &Process, ask: u64, task: TaskId, session: SessionId);
}

pub(crate) type Reply = Result<Box<RawValue>>;

struct Waiting {
    answer: oneshot::Sender<Reply>,
    began: Option<oneshot::Sender<()>>,
}

#[derive(Default)]
struct Live {
    /// Nothing can be asked any more.
    over: bool,
    last: u64,
    last_viewer: u32,
    waiting: FxHashMap<u64, Waiting>,
    viewers: FxHashMap<u32, Arc<Packets>>,
    /// Tasks that have a browser here.
    open: FxHashSet<TaskId>,
}

struct Outgoing {
    bytes: Vec<u8>,
    /// Room that is free again once this was written.
    _room: Option<OwnedSemaphorePermit>,
}

struct Shared {
    out: mpsc::UnboundedSender<Outgoing>,
    live: Mutex<Live>,
    stirred: Notify,
    ready: CancellationToken,
    gone: CancellationToken,
    exit: Mutex<Option<i32>>,
}

/// Cheap to clone.
#[derive(Clone)]
pub(crate) struct Process(Arc<Shared>);

/// The process ended before it said how something went.
pub(crate) fn crashed() -> Error {
    Error::unavailable("The browser stopped unexpectedly. What was being done in it may have happened or not; look at the page before doing it again.")
        .code("browser-crashed")
}

impl Process {
    /// Pipes of a host that is about to run, and the future that serves them.
    pub fn new() -> (Self, Pump) {
        let (out, queue) = mpsc::unbounded_channel();
        let shared = Shared {
            out,
            live: Mutex::default(),
            stirred: Notify::new(),
            ready: CancellationToken::new(),
            gone: CancellationToken::new(),
            exit: Mutex::default(),
        };
        let process = Self(Arc::new(shared));
        (process.clone(), Pump { process, queue })
    }

    pub async fn until_ready(&self) {
        self.0.ready.cancelled().await;
    }
    /// Nothing of it is left on this machine. Says how it exited, if known.
    pub async fn until_gone(&self) -> Option<i32> {
        self.0.gone.cancelled().await;
        *self.0.exit.lock()
    }
    pub fn is_over(&self) -> bool {
        self.0.live.lock().over
    }
    pub fn is_open(&self, task: TaskId) -> bool {
        self.0.live.lock().open.contains(&task)
    }

    /// `None` if it is ending: another one has to be started.
    pub fn ask(&self, order: Order<'_>) -> Result<Option<Asking>> {
        let mut live = self.0.live.lock();
        if live.over { Ok(None) } else { self.send(&mut live, order).map(Some) }
    }
    /// The same for a new viewer, who gets the returned number.
    pub fn view(
        &self,
        task: TaskId,
        ports: &[u16],
        packets: Arc<Packets>,
    ) -> Result<Option<(u32, Asking)>> {
        let mut live = self.0.live.lock();
        if live.over {
            return Ok(None);
        }
        live.last_viewer += 1;
        let viewer = live.last_viewer;
        let asking = self.send(&mut live, Order::View { task, ports, viewer })?;
        live.viewers.insert(viewer, packets);
        Ok(Some((viewer, asking)))
    }
    fn send(&self, live: &mut Live, order: Order<'_>) -> Result<Asking> {
        live.last += 1;
        let id = live.last;
        let bytes = control(&Numbered { id, order })?;
        let ((answer, answered), (begins, began)) = (oneshot::channel(), oneshot::channel());
        live.waiting.insert(id, Waiting { answer, began: Some(begins) });
        self.write(bytes, None);
        Ok(Asking { process: self.clone(), id, answered, began })
    }
    /// Something that needs no answer. Lost if the host is gone, like the rest.
    pub fn tell(&self, order: Order<'_>) {
        match control(&order) {
            Ok(bytes) => self.write(bytes, None),
            Err(error) => tracing::error!(?error, "an order for the browser host was not sent"),
        }
    }
    fn write(&self, bytes: Vec<u8>, room: Option<OwnedSemaphorePermit>) {
        // Whoever waits for an answer hears of the end by itself.
        let _ = self.0.out.send(Outgoing { bytes, _room: room });
    }

    pub fn remove_viewer(&self, viewer: u32) {
        self.0.live.lock().viewers.remove(&viewer);
        self.0.stirred.notify_one();
    }
    pub fn say(&self, viewer: u32, text: &str, room: OwnedSemaphorePermit) {
        let mut bytes = Vec::with_capacity(9 + text.len());
        frame(&mut bytes, TEXT, &[&viewer.to_be_bytes(), text.as_bytes()]);
        self.write(bytes, Some(room));
    }

    fn receive(&self, mut body: Bytes, listener: &dyn Listener) -> Result<()> {
        let garbled = || Error::internal("The browser host sent something unknown.");
        let kind = body.try_get_u8().map_err(|_| garbled())?;
        if kind != CONTROL {
            let viewer = body.try_get_u32().map_err(|_| garbled())?;
            let packet = match kind {
                TEXT => Packet::Text(String::from_utf8(body.to_vec()).map_err(|_| garbled())?),
                BINARY => Packet::Binary(body),
                _ => return Err(garbled()),
            };
            // One that has left may still be sent what was on its way.
            let packets = self.0.live.lock().viewers.get(&viewer).cloned();
            if packets.is_some_and(|packets| !packets.push(packet)) {
                self.end_viewer(viewer);
            }
            return Ok(());
        }
        let said: Said = serde_json::from_slice(&body)?;
        if said.ready.is_some() {
            self.0.ready.cancel();
        }
        if let Some(id) = said.began {
            let mut live = self.0.live.lock();
            if let Some(begins) = live.waiting.get_mut(&id).and_then(|call| call.began.take()) {
                let _ = begins.send(());
            }
        }
        if let Some(id) = said.id {
            let waiting = self.0.live.lock().waiting.remove(&id);
            self.0.stirred.notify_one();
            let reply = match (said.ok, said.error) {
                (_, Some(Refusal { code, message })) => {
                    let kind = match code.as_str() {
                        "too-many-browsers" | "browser-closed" => Kind::Conflict,
                        "browser-unavailable" => Kind::Unavailable,
                        _ => Kind::Internal,
                    };
                    Err(Error::new(kind, message).code(code))
                }
                (Some(ok), None) => Ok(ok),
                (None, None) => serde_json::value::to_raw_value(&()).map_err(Error::from),
            };
            if let Some(waiting) = waiting {
                let _ = waiting.answer.send(reply);
            }
        }
        if let Some(task) = said.task {
            if let (Some(ask), Some(session)) = (said.ask, said.session) {
                listener.ask(self, ask, task, session);
            }
            if let Some(requests) = said.requests {
                listener.requests(task, requests);
            }
            if let Some(open) = said.open {
                let mut live = self.0.live.lock();
                if open {
                    live.open.insert(task);
                } else {
                    live.open.remove(&task);
                    drop(live);
                    self.0.stirred.notify_one();
                    listener.closed(task);
                }
            }
        }
        if let Some(viewer) = said.ended {
            self.end_viewer(viewer);
        }
        Ok(())
    }

    fn end_viewer(&self, viewer: u32) {
        let packets = self.0.live.lock().viewers.remove(&viewer);
        if let Some(packets) = packets {
            packets.end();
        }
        self.0.stirred.notify_one();
    }

    /// Returns when there has been nothing to do for `limit`. From then on
    /// nothing can be asked.
    pub async fn until_unused(&self, limit: Duration) {
        let mut since = None;
        loop {
            {
                let mut live = self.0.live.lock();
                let unused =
                    live.waiting.is_empty() && live.viewers.is_empty() && live.open.is_empty();
                since = unused.then(|| since.unwrap_or_else(Instant::now));
                if since.is_some_and(|since| since.elapsed() >= limit) {
                    live.over = true;
                    return;
                }
            }
            tokio::select! {
                () = self.0.stirred.notified() => {}
                () = tokio::time::sleep_until(since.unwrap_or_else(Instant::now) + limit), if since.is_some() => {}
            }
        }
    }

    /// Nothing more comes from it. `gone` follows once its processes are.
    pub fn end(&self, listener: &dyn Listener) {
        let (waiting, viewers, open) = {
            let mut live = self.0.live.lock();
            live.over = true;
            (
                std::mem::take(&mut live.waiting),
                std::mem::take(&mut live.viewers),
                std::mem::take(&mut live.open),
            )
        };
        waiting.into_values().for_each(|waiting| drop(waiting.answer.send(Err(crashed()))));
        viewers.into_values().for_each(|packets| packets.end());
        open.into_iter().for_each(|task| listener.closed(task));
    }
    pub fn mark_gone(&self, exit: Option<i32>) {
        *self.0.exit.lock() = exit;
        self.0.gone.cancel();
    }
}

/// An order that is being carried out. Dropping it calls it off.
pub(crate) struct Asking {
    process: Process,
    id: u64,
    answered: oneshot::Receiver<Reply>,
    began: oneshot::Receiver<()>,
}

impl Asking {
    pub async fn answer(mut self) -> Reply {
        (&mut self.answered).await.unwrap_or_else(|_| Err(crashed()))
    }
    /// For orders that say when they begin. The first limit is for that, the
    /// second for the rest.
    pub async fn answer_within(mut self, start: Duration, rest: Duration) -> Reply {
        let stuck = |what: &'static str| Error::timeout(what).code("browser-stuck");
        tokio::select! {
            answer = &mut self.answered => return answer.unwrap_or_else(|_| Err(crashed())),
            Ok(()) = &mut self.began => {}
            () = tokio::time::sleep(start) => {
                return Err(stuck("The browser did not start in time. Try again in a moment."));
            }
        }
        tokio::time::timeout(rest, self.answer()).await.unwrap_or_else(|_| {
            Err(stuck("The browser did not say how the code ended. It may have done its work or not; look at the page before running it again."))
        })
    }
}

impl Drop for Asking {
    fn drop(&mut self) {
        // Whatever was answered is no longer listed.
        if self.process.0.live.lock().waiting.remove(&self.id).is_some() {
            self.process.tell(Order::Cancel { id: self.id });
            self.process.0.stirred.notify_one();
        }
    }
}

/// Moves bytes for as long as the host runs.
pub(crate) struct Pump {
    process: Process,
    queue: mpsc::UnboundedReceiver<Outgoing>,
}

impl Pump {
    /// Ends with what went wrong, or when the host has closed its output.
    pub async fn run(
        mut self,
        mut stdin: ChildStdin,
        stdout: ChildStdout,
        listener: Arc<dyn Listener>,
    ) -> Result<()> {
        const LOST: &str = "The connection to the browser host was lost.";
        let write = async {
            while let Some(message) = self.queue.recv().await {
                stdin.write_all(&message.bytes).await.context(Kind::Unavailable, LOST)?;
            }
            Ok(())
        };
        let process = self.process.clone();
        let read = async {
            let mut stdout = BufReader::with_capacity(64 * 1024, stdout);
            loop {
                let Ok(length) = stdout.read_u32().await else { return Ok(()) };
                let length = length as usize;
                if !(1..=LARGEST).contains(&length) {
                    return Err(Error::internal("The browser host sent too much at once."));
                }
                let mut body = BytesMut::zeroed(length);
                stdout.read_exact(&mut body).await.context(Kind::Unavailable, LOST)?;
                process.receive(body.freeze(), &*listener)?;
            }
        };
        tokio::select! {
            done = write => done,
            done = read => done,
        }
    }
}

fn control(message: &impl Serialize) -> Result<Vec<u8>> {
    let body = serde_json::to_vec(message)?;
    let mut bytes = Vec::with_capacity(5 + body.len());
    frame(&mut bytes, CONTROL, &[&body]);
    Ok(bytes)
}
fn frame(bytes: &mut Vec<u8>, kind: u8, parts: &[&[u8]]) {
    let length = 1 + parts.iter().map(|part| part.len()).sum::<usize>();
    // What we send is far below 4 GiB: code, input and names.
    bytes.extend_from_slice(&u32::try_from(length).unwrap_or(u32::MAX).to_be_bytes());
    bytes.push(kind);
    parts.iter().for_each(|part| bytes.extend_from_slice(part));
}
