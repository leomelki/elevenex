//! Somebody looking at a browser that runs in the background.
//!
//! What the two ends say to each other is theirs. Here it is only passed on,
//! and counted: the host sends no more than a viewer takes.

use crate::process::{Order, Process};
use base::{Bus, Error, Result, TaskId, Topic};
use bytes::Bytes;
use parking_lot::Mutex;
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use tokio::sync::{Semaphore, mpsc};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Packet {
    Text(String),
    Binary(Bytes),
}
impl Packet {
    fn len(&self) -> usize {
        match self {
            Self::Text(text) => text.len(),
            Self::Binary(bytes) => bytes.len(),
        }
    }
}

/// The host stops well below this by itself.
const MOST_QUEUED: usize = 12 << 20;
/// Bytes of one viewer that are on their way to the host.
const ROOM: usize = 1 << 20;
/// Large enough for what a paste or a part of a file takes.
const LONGEST: usize = 512 << 10;

/// What is on its way to one viewer.
pub(crate) struct Packets {
    queue: Mutex<Option<mpsc::UnboundedSender<Packet>>>,
    queued: AtomicUsize,
    taken: AtomicBool,
}

impl Packets {
    pub fn new() -> (Arc<Self>, mpsc::UnboundedReceiver<Packet>) {
        let (queue, packets) = mpsc::unbounded_channel();
        let queue = Mutex::new(Some(queue));
        (
            Arc::new(Self { queue, queued: AtomicUsize::new(0), taken: AtomicBool::new(false) }),
            packets,
        )
    }
    /// False if the viewer has to go: it is hopelessly behind.
    pub fn push(&self, packet: Packet) -> bool {
        let queued = self.queued.fetch_add(packet.len(), Ordering::Relaxed) + packet.len();
        if queued > MOST_QUEUED {
            return false;
        }
        if let Some(queue) = &*self.queue.lock() {
            let _ = queue.send(packet);
        }
        true
    }
    pub fn end(&self) {
        *self.queue.lock() = None;
    }
    pub fn ended(&self) -> bool {
        self.queue.lock().is_none()
    }
    /// Somebody else looks at the browser now.
    pub fn take(&self) {
        self.taken.store(true, Ordering::Release);
        self.end();
    }
}

/// How the ports of a task are found out.
pub(crate) type Ports =
    Arc<dyn Fn(TaskId) -> crate::Later<'static, Vec<u16>> + Send + Sync + 'static>;

/// Follows the ports that programs of a task listen on, for the start page.
pub(crate) struct PortsFeed {
    task: TaskId,
    ports: Ports,
    changes: base::Feed,
    known: Vec<u16>,
    /// They changed, and it was not found out yet to what.
    stale: bool,
}

impl PortsFeed {
    pub async fn new(task: TaskId, ports: Ports, bus: &Bus) -> Self {
        // Subscribed first, so that no change is missed.
        let changes = bus.subscribe();
        let known = ports(task).await;
        Self { task, ports, changes, known, stale: false }
    }
    pub fn known(&self) -> &[u16] {
        &self.known
    }
    /// The next time they are different. May be dropped and called again.
    pub async fn changed(&mut self) -> &[u16] {
        loop {
            if !self.stale {
                self.changes.wait(|topic| topic == Topic::Terminals(self.task)).await;
                self.stale = true;
            }
            let now = (self.ports)(self.task).await;
            self.stale = false;
            if now != self.known {
                self.known = now;
                return &self.known;
            }
        }
    }
}

/// The browser is theirs until this is dropped or somebody else looks at it.
pub struct Viewer {
    pub(crate) task: TaskId,
    pub(crate) number: u32,
    pub(crate) process: Process,
    pub(crate) packets: Arc<Packets>,
    pub(crate) incoming: mpsc::UnboundedReceiver<Packet>,
    pub(crate) ports: PortsFeed,
    room: Arc<Semaphore>,
    /// Given out, and not known to have arrived.
    on_its_way: usize,
}

impl Viewer {
    pub(crate) fn new(
        task: TaskId,
        number: u32,
        process: Process,
        packets: Arc<Packets>,
        incoming: mpsc::UnboundedReceiver<Packet>,
        ports: PortsFeed,
    ) -> Self {
        let room = Arc::new(Semaphore::new(ROOM));
        Self { task, number, process, packets, incoming, ports, room, on_its_way: 0 }
    }

    /// What to send next, `None` once the browser is closed or somebody else
    /// has it. Asking again means that the last one was sent. May be dropped
    /// and called again.
    pub async fn next(&mut self) -> Option<Packet> {
        let sent = std::mem::take(&mut self.on_its_way);
        if sent > 0 {
            self.packets.queued.fetch_sub(sent, Ordering::Relaxed);
            self.process.tell(Order::Drained { viewer: self.number, bytes: sent });
        }
        loop {
            tokio::select! {
                packet = self.incoming.recv() => {
                    self.on_its_way = packet.as_ref().map_or(0, Packet::len);
                    return packet;
                }
                ports = self.ports.changed() => {
                    self.process.tell(Order::Ports { task: self.task, ports });
                }
            }
        }
    }

    /// Pass on what the person did. Waits while the host is behind.
    pub async fn say(&self, text: &str) -> Result<()> {
        if text.len() > LONGEST {
            return Err(Error::too_large("This is too large for the browser."));
        }
        // At least one, so that empty messages count as well.
        let size = u32::try_from(text.len().max(1)).unwrap_or(u32::MAX);
        let closed = || Error::unavailable("The browser is closed.").code("browser-closed");
        let room = self.room.clone().acquire_many_owned(size).await.map_err(|_| closed())?;
        self.process.say(self.number, text, room);
        Ok(())
    }

    /// Whether it ended because somebody else looks at the browser now.
    pub fn was_taken(&self) -> bool {
        self.packets.taken.load(Ordering::Acquire)
    }
}

impl Drop for Viewer {
    fn drop(&mut self) {
        self.packets.end();
        self.process.remove_viewer(self.number);
        self.process.tell(Order::Leave { viewer: self.number });
    }
}
