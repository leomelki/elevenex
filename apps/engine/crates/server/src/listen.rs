//! Connections, however they arrive.

use crate::{
    app::App,
    web::{self, Way},
};
use base::{Error, Result};
use hyper::{server::conn::http1, service::service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use remote::Place;
use std::{
    convert::Infallible,
    io,
    net::{Ipv4Addr, SocketAddr},
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::TcpListener,
    sync::Semaphore,
    time::Sleep,
};

/// A person has a few windows and each keeps some connections open; every agent
/// has one or two.
const CONNECTIONS: usize = 1024;
/// How long a new connection may think about its first request, and an idle one
/// about the next.
const HEADERS: Duration = Duration::from_secs(75);
/// A query may have 64 KiB.
const HEAD_BYTES: usize = 128 * 1024;

pub trait Stream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Stream for T {}

/// Ends a connection whose peer stopped reading. What waits to be written holds
/// a conversation open, and nobody would notice that its credential has ended.
struct Attentive<T> {
    stream: T,
    patience: Duration,
    /// Runs while something waits to be written.
    waiting: Option<Pin<Box<Sleep>>>,
}

const PATIENCE: Duration = Duration::from_secs(40);

impl<T: Stream> Attentive<T> {
    fn new(stream: T, patience: Duration) -> Self {
        Self { stream, patience, waiting: None }
    }
    fn write<R>(
        &mut self,
        cx: &mut Context<'_>,
        write: impl FnOnce(Pin<&mut T>, &mut Context<'_>) -> Poll<io::Result<R>>,
    ) -> Poll<io::Result<R>> {
        if let Poll::Ready(done) = write(Pin::new(&mut self.stream), cx) {
            self.waiting = None;
            return Poll::Ready(done);
        }
        let patience = self.patience;
        let waiting = self.waiting.get_or_insert_with(|| Box::pin(tokio::time::sleep(patience)));
        waiting.as_mut().poll(cx).map(|()| Err(io::ErrorKind::TimedOut.into()))
    }
}

impl<T: Stream> AsyncRead for Attentive<T> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        into: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_read(cx, into)
    }
}

impl<T: Stream> AsyncWrite for Attentive<T> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.write(cx, |stream, cx| stream.poll_write(cx, bytes))
    }
    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        parts: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        self.write(cx, |stream, cx| stream.poll_write_vectored(cx, parts))
    }
    fn is_write_vectored(&self) -> bool {
        self.stream.is_write_vectored()
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.write(cx, |stream, cx| stream.poll_flush(cx))
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.write(cx, |stream, cx| stream.poll_shutdown(cx))
    }
}

/// Where connections come in. Bound before anything else is opened, so that a
/// port in use is known at once and early callers wait instead of being refused.
///
/// Sockets and pipes belong to desktops alone: both sides prove that they know
/// the key before anything is said, and need not repeat it.
pub enum Door {
    Tcp(TcpListener),
    #[cfg(unix)]
    Unix(unix::Socket),
    #[cfg(windows)]
    Pipe(windows::Pipe),
}

impl Door {
    pub async fn open(place: &Place) -> Result<Self> {
        match place {
            Place::Port(port) => {
                let address = SocketAddr::from((Ipv4Addr::LOCALHOST, *port));
                TcpListener::bind(address).await.map(Self::Tcp).map_err(|error| {
                    Error::unavailable(format!("Elevenex cannot listen on {address}."))
                        .source_error(error)
                })
            }
            #[cfg(unix)]
            Place::Socket(path) => unix::Socket::bind(path).map(Self::Unix),
            #[cfg(windows)]
            Place::Pipe(name) => windows::Pipe::open(name).map(Self::Pipe),
            // `Config` offers each only where it exists.
            #[cfg(unix)]
            Place::Pipe(_) => Err(Error::invalid("Named pipes exist on Windows only.")),
            #[cfg(windows)]
            Place::Socket(_) => Err(Error::invalid("Private sockets do not exist on Windows.")),
        }
    }

    pub fn address(&self) -> Option<SocketAddr> {
        match self {
            Self::Tcp(listener) => listener.local_addr().ok(),
            #[cfg(unix)]
            Self::Unix(_) => None,
            #[cfg(windows)]
            Self::Pipe(_) => None,
        }
    }

    async fn accept(&mut self) -> io::Result<Box<dyn Stream>> {
        Ok(match self {
            Self::Tcp(listener) => {
                let (stream, _) = listener.accept().await?;
                // Frames are small and somebody waits for each of them.
                stream.set_nodelay(true)?;
                Box::new(stream)
            }
            #[cfg(unix)]
            Self::Unix(socket) => Box::new(socket.accept().await?),
            #[cfg(windows)]
            Self::Pipe(pipe) => Box::new(pipe.accept().await?),
        })
    }

    /// Answer until the app's life ends.
    pub fn serve(self, app: Arc<App>) {
        // Whoever comes in over a socket or a pipe greets first.
        let way = if matches!(self, Self::Tcp(_)) { Way::Open } else { Way::Greeted };
        self.serve_as(way, app);
    }

    /// The same for the port of a server where agents have their tools.
    pub fn serve_tools(self, app: Arc<App>) {
        self.serve_as(Way::Tools, app);
    }

    fn serve_as(mut self, way: Way, app: Arc<App>) {
        let life = app.life.clone();
        life.clone().spawn(async move {
            let room = Arc::new(Semaphore::new(CONNECTIONS));
            loop {
                let Ok(place) = room.clone().acquire_owned().await else { return };
                match self.accept().await {
                    Ok(stream) => {
                        let app = app.clone();
                        life.spawn_graceful(async move {
                            welcome(app, stream, way).await;
                            drop(place);
                        });
                    }
                    Err(error) => {
                        // Usually too many open files. Trying at once would spin.
                        tracing::warn!(%error, "a connection was not accepted");
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                }
            }
        });
    }
}

async fn welcome(app: Arc<App>, mut stream: Box<dyn Stream>, way: Way) {
    if way == Way::Greeted {
        let agreed = tokio::select! {
            agreed = remote::receive(&mut stream, &app.key) => agreed,
            () = app.life.until_end() => return,
        };
        if let Err(error) = agreed {
            tracing::warn!(%error, "somebody without the key was refused");
            return;
        }
    }
    converse(app, stream, way).await;
}

/// Answer requests until one side has enough.
pub async fn converse(app: Arc<App>, stream: impl Stream + 'static, way: Way) {
    let life = app.life.clone();
    let service = service_fn(move |request| {
        let app = app.clone();
        async move { Ok::<_, Infallible>(web::entry::answer(app, way, request).await) }
    });
    let connection = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(HEADERS)
        .max_buf_size(HEAD_BYTES)
        .serve_connection(TokioIo::new(Attentive::new(stream, PATIENCE)), service)
        .with_upgrades();
    tokio::pin!(connection);
    let ended = tokio::select! {
        ended = connection.as_mut() => ended,
        () = life.until_end() => {
            // Finish the answer that is being given, then close.
            connection.as_mut().graceful_shutdown();
            connection.await
        }
    };
    if let Err(error) = ended {
        tracing::trace!(%error, "a connection ended early");
    }
}

#[cfg(windows)]
mod windows {
    use base::{Error, Result};
    use std::io;
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};

    pub struct Pipe {
        name: String,
        /// Waits for the next client. There is always one, so that nobody finds
        /// the name free.
        next: NamedPipeServer,
    }

    impl Pipe {
        pub fn open(name: &str) -> Result<Self> {
            let next = ServerOptions::new().first_pipe_instance(true).create(name);
            let next = next.map_err(|error| {
                Error::unavailable("Another program has taken the name of the engine's pipe.")
                    .source_error(error)
            })?;
            Ok(Self { name: name.to_owned(), next })
        }
        pub async fn accept(&mut self) -> io::Result<NamedPipeServer> {
            self.next.connect().await?;
            let next = ServerOptions::new().create(&self.name)?;
            Ok(std::mem::replace(&mut self.next, next))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[tokio::test]
    async fn a_reader_that_stopped_is_given_up() {
        let (near, far) = tokio::io::duplex(16);
        let mut near = Attentive::new(near, Duration::from_millis(20));
        let error = near.write_all(&[0; 64]).await.unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        drop(far);
    }
}

#[cfg(unix)]
mod unix {
    use base::{Context, Error, Kind, Result};
    use std::{
        os::unix::fs::PermissionsExt,
        path::{Path, PathBuf},
    };
    use tokio::net::{UnixListener, UnixStream};

    pub struct Socket {
        listener: UnixListener,
        path: PathBuf,
    }

    impl Socket {
        /// The folder must keep everybody else out: a socket is reachable for a
        /// moment before its own permissions are set.
        pub fn bind(path: &Path) -> Result<Self> {
            let failed = "Elevenex cannot listen on its private socket.";
            let folder = path.parent().ok_or_else(|| Error::invalid(failed))?;
            let mode =
                std::fs::metadata(folder).context(Kind::Unavailable, failed)?.permissions().mode();
            if mode & 0o077 != 0 {
                return Err(Error::forbidden(
                    "The folder of the private socket is open to other users.",
                ));
            }
            // The lock on the data directory proves that nobody uses it any more.
            match std::fs::remove_file(path) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                    return Err(Error::unavailable(failed).source_error(error));
                }
                _ => {}
            }
            let listener = UnixListener::bind(path).context(Kind::Unavailable, failed)?;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
                .context(Kind::Unavailable, failed)?;
            Ok(Self { listener, path: path.to_owned() })
        }
        pub async fn accept(&self) -> std::io::Result<UnixStream> {
            Ok(self.listener.accept().await?.0)
        }
    }

    impl Drop for Socket {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}
