//! The connection to one desktop, and the channels it carries.
//!
//! The desktop opens channels and each becomes one connection here: to the
//! engine, to a server that a task started, or to a public website for the
//! desktop's browser. Whatever ends the connection ends all of them.

use crate::{
    frame::{Frame, HEAD, Kind, LONGEST, malformed},
    outbox::{CHUNK, Outbox, WINDOW},
    reach::Stream,
};
use base::{Error, Result};
use bytes::{BufMut, Bytes, BytesMut};
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use std::{
    io,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{Notify, mpsc},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

/// A window keeps some connections open, and a browser page asks for many things.
const CHANNELS: usize = 256;
const CONNECT: Duration = Duration::from_secs(10);
/// A desktop says something every few seconds. One that is silent for so long is
/// gone, and must not look as if it still used the engine.
const SILENCE: Duration = Duration::from_secs(75);

/// Opens what a desktop names.
pub trait Connect: Send + Sync + 'static {
    fn connect(&self, target: String) -> BoxFuture<'static, Result<Stream>>;
}

/// Our end of the connection, for everybody who has something to send.
#[derive(Clone, Default)]
pub struct Link(Arc<Shared>);

#[derive(Default)]
struct Shared {
    out: Mutex<Outbox>,
    wake: Notify,
}

impl Link {
    fn with<R>(&self, act: impl FnOnce(&mut Outbox) -> R) -> R {
        let done = act(&mut self.0.out.lock());
        self.0.wake.notify_one();
        done
    }
    fn say(&self, frame: Frame) {
        self.with(|out| out.say(frame));
    }
    pub fn news(&self, news: &impl serde::Serialize) -> Result<()> {
        self.say(Frame::new(Kind::News, 0, serde_json::to_vec(news)?.into()));
        Ok(())
    }

    /// The desktop starts its health checks only after "ready". While somebody
    /// considers an update, ask for a pong so a live desktop stays connected.
    pub async fn during_setup<T>(&self, setup: impl Future<Output = T>) -> T {
        let mut setup = std::pin::pin!(setup);
        loop {
            tokio::select! {
                done = &mut setup => return done,
                () = tokio::time::sleep(SILENCE / 3) => {
                    self.say(Frame::new(Kind::Ping, 0, Bytes::new()));
                }
            }
        }
    }

    /// Until every channel has come to its end, which it does soon after the
    /// engine has.
    pub async fn quiet(&self) {
        while !self.0.out.lock().is_quiet() {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    }

    /// Send what there is until the other side stops listening.
    pub async fn write(&self, mut output: impl AsyncWrite + Unpin) -> io::Result<()> {
        let mut packet = BytesMut::new();
        loop {
            let due = {
                let (mut out, now) = (self.0.out.lock(), Instant::now());
                while packet.len() < LONGEST
                    && let Some(frame) = out.next(now)
                {
                    frame.write(&mut packet);
                }
                let due = out.due();
                if !packet.is_empty() || due.is_some_and(|due| due <= now) {
                    out.settle(now).for_each(|frame| frame.write(&mut packet));
                }
                out.is_writing = !packet.is_empty();
                due
            };
            if packet.is_empty() {
                let late = async {
                    match due {
                        Some(due) => tokio::time::sleep_until(due).await,
                        None => std::future::pending().await,
                    }
                };
                tokio::select! {
                    () = self.0.wake.notified() => {}
                    () = late => {}
                }
                continue;
            }
            output.write_all_buf(&mut packet).await?;
            output.flush().await?;
        }
    }
}

struct Channel {
    inbox: mpsc::UnboundedSender<Inbound>,
    /// Bytes that arrived and were not used yet. The window keeps it small.
    held: Arc<AtomicUsize>,
    over: CancellationToken,
}
enum Inbound {
    Data(Bytes),
    End,
}

/// Do what the desktop says until it is gone. `orders` gets what is meant for
/// the bridge itself.
pub async fn read(
    input: impl AsyncRead + Unpin,
    link: &Link,
    connect: Arc<dyn Connect>,
    orders: mpsc::UnboundedSender<Bytes>,
) -> Result<()> {
    let mut input = BufReader::with_capacity(LONGEST + HEAD, input);
    let channels: Channels = Arc::default();
    let over = CancellationToken::new();
    let _all = over.clone().drop_guard();
    let mut last = 0;
    loop {
        let frame = tokio::time::timeout(SILENCE, Frame::read(&mut input)).await;
        let Some(frame) = frame.map_err(|_| Error::timeout("The desktop is silent."))?? else {
            return Ok(());
        };
        let id = frame.channel;
        match frame.kind {
            Kind::Open => {
                if id <= last || channels.lock().len() >= CHANNELS {
                    return Err(malformed());
                }
                last = id;
                let target = String::from_utf8(frame.body.to_vec()).map_err(|_| malformed())?;
                let (inbox, received) = mpsc::unbounded_channel();
                let held = Arc::new(AtomicUsize::new(0));
                let carried = Carried {
                    link: link.clone(),
                    id,
                    room: link.with(|out| out.open(id, Instant::now())),
                    held: held.clone(),
                    received,
                };
                let channel = Channel { inbox, held, over: over.child_token() };
                let (over, all) = (channel.over.clone(), channels.clone());
                channels.lock().insert(id, channel);
                let connected = connect.connect(target);
                tokio::spawn(async move {
                    let link = carried.link.clone();
                    let failed = tokio::select! {
                        // The desktop knows.
                        () = over.cancelled() => false,
                        done = carried.carry(connected) => done.is_err(),
                    };
                    all.lock().remove(&id);
                    link.with(|out| {
                        out.forget(id);
                        if failed {
                            out.say(Frame::new(Kind::Close, id, Bytes::new()));
                        }
                    });
                });
            }
            Kind::Data => {
                link.with(|out| out.arrived(frame.body.len(), Instant::now()));
                // It may have closed a moment ago.
                if let Some(channel) = channels.lock().get(&id) {
                    let held = channel.held.fetch_add(frame.body.len(), Ordering::Relaxed);
                    if held + frame.body.len() > WINDOW {
                        return Err(malformed());
                    }
                    let _ = channel.inbox.send(Inbound::Data(frame.body));
                }
            }
            Kind::End => {
                if let Some(channel) = channels.lock().get(&id) {
                    let _ = channel.inbox.send(Inbound::End);
                }
            }
            Kind::Close => {
                if let Some(channel) = channels.lock().remove(&id) {
                    channel.over.cancel();
                }
            }
            Kind::Credit | Kind::Arrived => {
                let (bytes, late) = frame.numbers()?;
                let late = Duration::from_micros(late as u64);
                let known = link.with(|out| match frame.kind {
                    Kind::Credit => out.credit(id, bytes),
                    _ => out.confirmed(bytes, late, Instant::now()),
                });
                if !known {
                    return Err(malformed());
                }
            }
            Kind::Ping => link.say(Frame::new(Kind::Pong, 0, frame.body)),
            Kind::Order => {
                let _ = orders.send(frame.body);
            }
            // It brought a confirmation with it.
            Kind::Pong => {}
            Kind::News | Kind::Opened => return Err(malformed()),
        }
    }
}

type Channels = Arc<Mutex<FxHashMap<u32, Channel>>>;

/// One channel and the connection it stands for.
struct Carried {
    link: Link,
    id: u32,
    room: Arc<Notify>,
    held: Arc<AtomicUsize>,
    received: mpsc::UnboundedReceiver<Inbound>,
}

impl Carried {
    async fn carry(mut self, connected: BoxFuture<'static, Result<Stream>>) -> Result<()> {
        let stream = tokio::time::timeout(CONNECT, connected).await;
        let stream = stream.map_err(|_| Error::timeout("Nothing answers there."))??;
        self.link.say(Frame::new(Kind::Opened, self.id, Bytes::new()));
        let (mut from, mut to) = tokio::io::split(stream);
        let (link, id) = (&self.link, self.id);
        let up = async {
            while let Some(Inbound::Data(bytes)) = self.received.recv().await {
                to.write_all(&bytes).await?;
                self.held.fetch_sub(bytes.len(), Ordering::Relaxed);
                link.with(|out| out.used(id, bytes.len(), Instant::now()));
            }
            to.shutdown().await
        };
        let down = async {
            loop {
                let room = link.0.out.lock().room(id);
                let Some(room) = room else { return Err(io::ErrorKind::BrokenPipe.into()) };
                if room == 0 {
                    self.room.notified().await;
                    continue;
                }
                let mut piece = BytesMut::with_capacity(room.min(CHUNK)).limit(room.min(CHUNK));
                if from.read_buf(&mut piece).await? == 0 {
                    link.with(|out| out.end(id));
                    return Ok(());
                }
                link.with(|out| out.data(id, piece.into_inner().freeze()));
            }
        };
        tokio::try_join!(up, down)?;
        // What waits to be sent is lost when the channel is forgotten.
        while !link.0.out.lock().is_done(id) {
            self.room.notified().await;
        }
        Ok(())
    }
}
