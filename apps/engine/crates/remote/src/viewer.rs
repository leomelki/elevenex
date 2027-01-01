//! The access-only end of the bridge. Only the literal "engine" can be opened.
//! The caller owns the link. Dropping it also stops pending opens and all I/O.
use crate::{
    PROTOCOL,
    frame::{Frame, HEAD, Kind, LONGEST, malformed},
    outbox::{CHUNK, WINDOW},
    sender::Link,
};
use base::{Error, Result};
use bytes::{Bytes, BytesMut};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde::Deserialize;
use std::{
    io,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll, Waker},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, BufReader, ReadBuf},
    sync::oneshot,
    time::{Instant, sleep, timeout},
};
use tokio_util::sync::CancellationToken;

const CHANNELS: usize = 200;
const HEARTBEAT: Duration = Duration::from_secs(20);

#[derive(Debug, Deserialize)]
pub struct Ready {
    pub version: String,
    pub protocol: u32,
    #[serde(default)]
    pub background: bool,
}

pub struct EngineLink {
    ready: Ready,
    shared: Arc<Shared>,
}

struct Shared {
    sender: Link,
    state: Mutex<State>,
    closed: CancellationToken,
}

#[derive(Default)]
struct State {
    last: u32,
    channels: FxHashMap<u32, Channel>,
    ping: Option<Bytes>,
}

struct Channel {
    opened: Option<oneshot::Sender<()>>,
    data: BytesMut,
    reader: Option<Waker>,
    ended: bool,
}

impl Channel {
    fn wake(&mut self) {
        if let Some(reader) = self.reader.take() {
            reader.wake();
        }
    }
}

fn closed() -> Error {
    Error::unavailable("The connection to the engine was closed.").code("engine-gone")
}

impl EngineLink {
    /// Follow an already authenticated bridge until it is ready. Give each dial
    /// its own cancellation token. It is also cancelled when the link ends.
    pub async fn follow(
        stream: impl AsyncRead + AsyncWrite + Send + Unpin + 'static,
        cancel: CancellationToken,
    ) -> Result<Self> {
        let guard = cancel.clone().drop_guard();
        let shared =
            Arc::new(Shared { sender: Link::default(), state: Mutex::default(), closed: cancel });
        let (ready, receive) = oneshot::channel();
        let driver = shared.clone();
        tokio::spawn(async move {
            let (input, output) = tokio::io::split(stream);
            let mut ready = Some(ready);
            let result = tokio::select! {
                biased;
                () = driver.closed.cancelled() => Err(closed()),
                result = driver.read(input, &mut ready) => result,
                _ = driver.sender.write(output) => Err(closed()),
                _ = driver.heartbeat() => Err(closed()),
            };
            driver.closed.cancel();
            if let Some(reply) = ready {
                let _ = reply.send(Err(result.err().unwrap_or_else(closed)));
            }
            let mut state = driver.state.lock();
            for (id, mut channel) in state.channels.drain() {
                channel.wake();
                driver.sender.with(|out| out.forget(id));
            }
        });
        let ready = timeout(Duration::from_secs(60), receive)
            .await
            .map_err(|_| Error::timeout("The engine did not become ready."))?
            .map_err(|_| closed())??;
        if shared.closed.is_cancelled() {
            return Err(closed());
        }
        guard.disarm();
        Ok(Self { ready, shared })
    }

    pub fn ready(&self) -> &Ready {
        &self.ready
    }
    pub fn is_closed(&self) -> bool {
        self.shared.closed.is_cancelled()
    }
    pub fn close(&self) {
        self.shared.closed.cancel();
    }
    pub async fn closed(&self) {
        self.shared.closed.cancelled().await;
    }

    /// One independent full-duplex engine connection. Dropping a pending open
    /// or a live socket closes just that channel. No requests are replayed.
    pub async fn open_engine(
        &self,
    ) -> Result<impl AsyncRead + AsyncWrite + Send + Unpin + 'static + use<>> {
        let (opened, wait) = oneshot::channel();
        let socket = {
            let mut state = self.shared.state.lock();
            if self.is_closed() {
                return Err(closed());
            }
            let busy = || Error::unavailable("Too many connections to this machine.");
            if state.channels.len() >= CHANNELS {
                return Err(busy());
            }
            let id = state.last.checked_add(1).ok_or_else(busy)?;
            self.shared.sender.with(|out| {
                // A stalled transport must also bound repeated open/cancel pairs.
                if out.control_len() >= CHANNELS * 2 {
                    return Err(busy());
                }
                out.open(id, Instant::now());
                out.say(Frame::new(Kind::Open, id, Bytes::from_static(b"engine")));
                Ok(())
            })?;
            state.last = id;
            state.channels.insert(
                id,
                Channel { opened: Some(opened), data: BytesMut::new(), reader: None, ended: false },
            );
            Socket { shared: self.shared.clone(), id, shutdown: false }
        };
        timeout(Duration::from_secs(15), wait)
            .await
            .map_err(|_| Error::timeout("The engine did not answer."))?
            .map_err(|_| closed())?;
        if self.is_closed() {
            return Err(closed());
        }
        Ok(socket)
    }
}

impl Drop for EngineLink {
    fn drop(&mut self) {
        self.close();
    }
}

impl Shared {
    async fn heartbeat(&self) {
        for sequence in 1u64.. {
            sleep(HEARTBEAT).await;
            let mut state = self.state.lock();
            if state.ping.is_some() {
                break;
            }
            let ping = Bytes::copy_from_slice(&sequence.to_be_bytes());
            state.ping = Some(ping.clone());
            self.sender.say(Frame::new(Kind::Ping, 0, ping));
        }
    }

    async fn read(
        &self,
        input: impl AsyncRead + Unpin,
        ready: &mut Option<oneshot::Sender<Result<Ready>>>,
    ) -> Result<()> {
        let mut input = BufReader::with_capacity(LONGEST + HEAD, input);
        while let Some(frame) = Frame::read(&mut input).await? {
            let Frame { kind, channel: id, body } = frame;
            let mut state = self.state.lock();
            let global = matches!(kind, Kind::News | Kind::Ping | Kind::Pong | Kind::Arrived);
            if global != (id == 0) || id > state.last {
                return Err(malformed());
            }
            let now = Instant::now();
            match kind {
                Kind::News => {
                    let news: serde_json::Value = serde_json::from_slice(&body)?;
                    match news["news"].as_str() {
                        Some("failed") => {
                            let message =
                                news["message"].as_str().unwrap_or("The engine cannot be used.");
                            let code =
                                if news["code"] == "too-old" { "too-old" } else { "engine-failed" };
                            return Err(Error::unavailable(
                                message.chars().take(1000).collect::<String>(),
                            )
                            .code(code));
                        }
                        Some("ready") => {
                            let greeting: Ready =
                                serde_json::from_value(news).map_err(|_| malformed())?;
                            if greeting.protocol != PROTOCOL {
                                return Err(Error::unavailable("Update Elevenex on both devices.")
                                    .code("too-old"));
                            }
                            if greeting.version.len() != 40
                                || !greeting
                                    .version
                                    .bytes()
                                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                            {
                                return Err(malformed());
                            }
                            ready
                                .take()
                                .ok_or_else(malformed)?
                                .send(Ok(greeting))
                                .map_err(|_| closed())?;
                        }
                        // A viewer never forces an update or a restart.
                        _ => {}
                    }
                }
                Kind::Ping => {
                    self.sender.with(|out| {
                        if out.control_len() >= CHANNELS * 3 {
                            return Err(malformed());
                        }
                        out.say(Frame::new(Kind::Pong, 0, body));
                        Ok(())
                    })?;
                }
                Kind::Pong => {
                    if state.ping.as_ref() == Some(&body) {
                        state.ping = None;
                    }
                }
                Kind::Credit | Kind::Arrived => {
                    let (bytes, late) = Frame::new(kind, id, body).numbers()?;
                    let valid = self.sender.with(|out| match kind {
                        Kind::Credit => out.credit(id, bytes),
                        _ => out.confirmed(bytes, Duration::from_micros(late as u64), now),
                    });
                    if !valid {
                        return Err(malformed());
                    }
                }
                Kind::Close => {
                    if let Some(mut channel) = state.channels.remove(&id) {
                        channel.wake();
                        self.sender.with(|out| out.forget(id));
                    }
                }
                Kind::Data | Kind::End | Kind::Opened => {
                    if kind == Kind::Data {
                        self.sender.with(|out| out.arrived(body.len(), now));
                    }
                    // Frames can cross a local Close.
                    let Some(channel) = state.channels.get_mut(&id) else { continue };
                    if kind == Kind::Opened {
                        let _ = channel.opened.take().ok_or_else(malformed)?.send(());
                        continue;
                    }
                    if channel.opened.is_some()
                        || channel.ended
                        || channel.data.len() + body.len() > WINDOW
                    {
                        return Err(malformed());
                    }
                    if kind == Kind::End {
                        channel.ended = true;
                    } else {
                        channel.data.extend_from_slice(&body);
                    }
                    channel.wake();
                }
                Kind::Open | Kind::Order => return Err(malformed()),
            }
        }
        Err(closed())
    }
}

struct Socket {
    shared: Arc<Shared>,
    id: u32,
    shutdown: bool,
}

impl AsyncRead for Socket {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let mut state = self.shared.state.lock();
        if self.shared.closed.is_cancelled() {
            return lost();
        }
        let Some(channel) = state.channels.get_mut(&self.id) else { return lost() };
        let len = buf.remaining().min(channel.data.len());
        if len != 0 {
            buf.put_slice(&channel.data.split_to(len));
            self.shared.sender.with(|out| out.used(self.id, len, Instant::now()));
        } else if !channel.ended && buf.remaining() != 0 {
            channel.reader = Some(cx.waker().clone());
            return Poll::Pending;
        }
        Poll::Ready(Ok(()))
    }
}

fn lost<T>() -> Poll<io::Result<T>> {
    Poll::Ready(Err(io::ErrorKind::ConnectionReset.into()))
}

impl AsyncWrite for Socket {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if self.shutdown || self.shared.closed.is_cancelled() {
            return lost();
        }
        self.shared.sender.with(|out| {
            let Some(room) = out.room(self.id) else { return lost() };
            if room == 0 && !buf.is_empty() {
                out.wait(self.id, cx.waker());
                return Poll::Pending;
            }
            let len = buf.len().min(room).min(CHUNK);
            out.data(self.id, Bytes::copy_from_slice(&buf[..len]));
            Poll::Ready(Ok(len))
        })
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.shared.closed.is_cancelled() {
            return lost();
        }
        self.shared.sender.with(|out| {
            if out.room(self.id).is_none() {
                return lost();
            }
            let flushed = if self.shutdown { out.is_done(self.id) } else { out.flushed(self.id) };
            if flushed {
                return Poll::Ready(Ok(()));
            }
            out.wait(self.id, cx.waker());
            Poll::Pending
        })
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if !self.shutdown {
            self.shutdown = true;
            self.shared.sender.with(|out| out.end(self.id));
        }
        self.poll_flush(cx)
    }
}

impl Drop for Socket {
    fn drop(&mut self) {
        if let Some(channel) = self.shared.state.lock().channels.remove(&self.id) {
            self.shared.sender.with(|out| {
                if !channel.ended || !out.is_done(self.id) {
                    out.say(Frame::new(Kind::Close, self.id, Bytes::new()));
                }
                out.forget(self.id);
            });
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream, duplex};

    async fn send(peer: &mut DuplexStream, frame: Frame) {
        let mut bytes = BytesMut::new();
        frame.write(&mut bytes);
        peer.write_all(&bytes).await.unwrap();
    }

    async fn greeting(peer: &mut DuplexStream, protocol: u32, version: String) {
        let news = serde_json::json!({"news":"ready","protocol":protocol,"version":version});
        send(peer, Frame::new(Kind::News, 0, news.to_string().into())).await;
    }

    async fn connect() -> (EngineLink, DuplexStream) {
        let (wire, mut peer) = duplex(4096);
        greeting(&mut peer, PROTOCOL, "a".repeat(40)).await;
        (EngineLink::follow(wire, CancellationToken::new()).await.unwrap(), peer)
    }

    async fn open(
        link: &EngineLink,
        peer: &mut DuplexStream,
    ) -> (impl AsyncRead + AsyncWrite + Unpin + use<>, u32) {
        let accept = async {
            let frame = Frame::read(peer).await.unwrap().unwrap();
            assert_eq!(frame.kind, Kind::Open);
            assert_eq!(&frame.body[..], b"engine");
            send(peer, Frame::new(Kind::Opened, frame.channel, Bytes::new())).await;
            frame.channel
        };
        let (socket, id) = tokio::join!(link.open_engine(), accept);
        (socket.unwrap(), id)
    }

    #[tokio::test(start_paused = true)]
    async fn requires_a_compatible_bridge_before_opening() {
        for (protocol, version, code) in
            [(2, "a".repeat(40), "too-old"), (1, "z".repeat(40), "malformed")]
        {
            let (wire, mut peer) = duplex(4096);
            greeting(&mut peer, protocol, version).await;
            let result = EngineLink::follow(wire, CancellationToken::new()).await;
            assert!(result.is_err_and(|error| error.has_code(code)));
            assert_eq!(peer.read(&mut [0]).await.unwrap(), 0);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn cancellation_releases_a_pending_open_and_never_reuses_ids() {
        let (link, mut peer) = connect().await;
        let abandoned = tokio::select! {
            _ = link.open_engine() => panic!("opened without confirmation"),
            frame = Frame::read(&mut peer) => frame.unwrap().unwrap(),
        };
        assert_eq!(abandoned.kind, Kind::Open);
        let close = Frame::read(&mut peer).await.unwrap().unwrap();
        assert_eq!(close, Frame::new(Kind::Close, abandoned.channel, Bytes::new()));
        send(&mut peer, Frame::new(Kind::Opened, abandoned.channel, Bytes::new())).await;
        let (mut socket, id) = open(&link, &mut peer).await;
        assert!(id > abandoned.channel);
        drop(link);
        assert!(socket.read_u8().await.is_err());
        assert_eq!(peer.read(&mut [0]).await.unwrap(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn unread_data_is_bounded_and_credit_is_earned() {
        let (link, mut peer) = connect().await;
        let (_socket, id) = open(&link, &mut peer).await;
        for _ in 0..WINDOW / LONGEST {
            send(&mut peer, Frame::new(Kind::Data, id, vec![1; LONGEST].into())).await;
        }
        let receipt = Frame::read(&mut peer).await.unwrap().unwrap();
        assert_eq!(receipt.kind, Kind::Arrived);
        assert!(!link.is_closed());
        send(&mut peer, Frame::new(Kind::Data, id, Bytes::from_static(b"x"))).await;
        link.closed().await;
        assert!(link.open_engine().await.is_err());

        let (link, mut peer) = connect().await;
        let (mut socket, id) = open(&link, &mut peer).await;
        send(&mut peer, Frame::number(Kind::Credit, id, 1)).await;
        assert!(socket.read_u8().await.is_err());
        assert!(link.is_closed());
    }

    #[tokio::test(start_paused = true)]
    async fn unanswered_ping_ends_the_link_and_unblocks_streams() {
        let (link, mut peer) = connect().await;
        let (mut socket, _) = open(&link, &mut peer).await;
        let ping = Frame::read(&mut peer).await.unwrap().unwrap();
        assert_eq!(ping.kind, Kind::Ping);
        send(&mut peer, Frame::new(Kind::Pong, 0, ping.body)).await;
        let next = Frame::read(&mut peer).await.unwrap().unwrap();
        assert_eq!(next.kind, Kind::Ping);
        send(&mut peer, Frame::new(Kind::Pong, 0, Bytes::new())).await;
        assert!(socket.read_u8().await.is_err());
        assert!(link.is_closed());
    }
}
