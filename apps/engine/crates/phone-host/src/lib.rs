//! Private WebView workspace for a single authorized Connect machine.
//! See the crate README for the native controller's obligations.
#![forbid(unsafe_code)]
mod apps;
mod artefacts;
mod browser;
mod device;
mod engine;
mod exports;
mod files;
mod grant;
mod http_host;
mod routes;
mod sockets;
mod terminal;
#[cfg(test)]
mod tests;
mod validate;

use axum::body::Body;
pub use exports::{DownloadSelection, ExportCommand, ExportEvent, NativeExports, VerifiedDownload};
use futures_util::future::BoxFuture;
use grant::Scope;
use http::{Request, Response};
use hyper::{body::Incoming, server::conn::http1, service::service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    io,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpListener,
    sync::Semaphore,
    time::timeout,
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

pub struct Workspace {
    /// Stable, trusted identifiers. Never taken from a request or URL.
    pub account_id: String,
    pub machine_id: String,
    pub name: String,
    pub backend_sha: String,
    /// Existing, private, application-owned data directory.
    pub data_dir: PathBuf,
}

pub trait Duplex: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Duplex for T {}
type Stream = Box<dyn Duplex>;
type Opener = Arc<dyn Fn() -> BoxFuture<'static, io::Result<Stream>> + Send + Sync>;

/// Pass the header on the first top-level GET only. Never log this value.
pub struct Launch {
    pub url: String,
    pub header_value: String,
}
pub const LAUNCH_HEADER: &str = "X-Elevenex-Launch";
pub const USER_AGENT_SUFFIX: &str = "ElevenexPhone/1 ElevenexConnect/1";

/// Keep alive only while this particular workspace is authorized.
pub struct PhoneHost {
    state: Arc<State>,
    drained: CancellationToken,
}
impl PhoneHost {
    /// The opener provides a fresh, already greeted stream to the same engine every time.
    /// Cancel authority on machine loss, replacement or account revocation.
    pub async fn start<F, Fut, S>(
        workspace: Workspace,
        authority: CancellationToken,
        open: F,
    ) -> io::Result<(Self, Launch)>
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = io::Result<S>> + Send + 'static,
        S: Duplex + 'static,
    {
        if authority.is_cancelled() || http_host::index().is_none() {
            return Err(io::Error::other("No authorization or missing production phone assets"));
        }
        let Workspace { account_id, machine_id, name, backend_sha, data_dir } = workspace;
        if [&account_id, &machine_id, &name].iter().any(|s| {
            s.trim().is_empty() || s.encode_utf16().count() > 256 || s.chars().any(char::is_control)
        }) || !validate::hex(&backend_sha, 40)
            || !data_dir.is_absolute()
        {
            return Err(io::Error::other("Invalid workspace metadata"));
        }
        let digest =
            Sha256::digest(format!("elevenex.phone.connect.v1\0{account_id}\0{machine_id}"));
        let opaque = format!("{:x}", bytes::Bytes::copy_from_slice(&digest));
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let host = listener.local_addr()?.to_string();
        let launch = Launch { url: format!("http://{host}/phone/"), header_value: secret()? };
        let opener: Opener = Arc::new(move || {
            let stream = open();
            Box::pin(async move { Ok(Box::new(stream.await?) as Stream) })
        });
        let stop = authority.child_token();
        let drained = CancellationToken::new();
        let state = Arc::new(State {
            exports: Arc::new(NativeExports::new(
                machine_id,
                listener.local_addr()?.port(),
                stop.clone(),
            )),
            host,
            launch: launch.header_value.clone(),
            document: secret()?,
            launched: AtomicBool::new(false),
            retiring: AtomicBool::new(false),
            machine: opaque.clone(),
            name,
            sha: backend_sha,
            owner: uuid()?,
            terminals: AtomicBool::new(false),
            device: device::Device::new(data_dir, opaque),
            scope: Mutex::default(),
            openings: Mutex::default(),
            stop: stop.clone(),
            engine: engine::Engine { opener, jobs: TaskTracker::new() },
            uploads: Arc::new(Semaphore::new(24 * MIB)),
            budget: Arc::new(Semaphore::new(48 * MIB)),
            streams: Arc::new(Semaphore::new(8)),
        });
        if stop.is_cancelled() {
            return Err(io::Error::other("Workspace closed"));
        }
        let finished = drained.clone().drop_guard();
        let server = state.clone();
        tokio::spawn(async move {
            let _finished = finished;
            server.run(listener).await;
        });
        Ok((Self { state, drained }, launch))
    }
    pub fn stop(&self) {
        self.state.stop.cancel();
        self.state.exports.revoke();
    }
    /// Also resolves on WebView logout. The parent authorization is unaffected.
    pub async fn ended(&self) {
        self.state.stop.cancelled().await;
    }
    /// Wait for all HTTP, viewer and state work and bounded best-effort cleanup.
    pub async fn close(&self) {
        self.stop();
        self.drained.cancelled().await;
    }
}
impl Drop for PhoneHost {
    fn drop(&mut self) {
        self.stop();
    }
}

const MIB: usize = 1 << 20;
type Reply = Response<Body>;
type Result<T> = std::result::Result<T, Failure>;
#[derive(Debug, Clone, Copy)]
enum Failure {
    Invalid,
    Forbidden,
    Unavailable,
    Busy,
    Stale,
    Conflict,
    Large,
}
use Failure::*;

fn secret() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| io::Error::other("Random source unavailable"))?;
    Ok(format!("{:x}", bytes::Bytes::copy_from_slice(&bytes)))
}
fn uuid() -> io::Result<String> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|_| io::Error::other("Random source unavailable"))?;
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    let s = format!("{:032x}", u128::from_be_bytes(b));
    Ok(format!("{}-{}-{}-{}-{}", &s[..8], &s[8..12], &s[12..16], &s[16..20], &s[20..]))
}
struct State {
    exports: Arc<NativeExports>,
    host: String,
    launch: String,
    document: String,
    launched: AtomicBool,
    retiring: AtomicBool,
    machine: String,
    name: String,
    sha: String,
    owner: String,
    terminals: AtomicBool,
    device: device::Device,
    scope: Mutex<Option<Arc<Scope>>>,
    openings: Mutex<Vec<tokio::time::Instant>>,
    stop: CancellationToken,
    engine: engine::Engine,
    uploads: Arc<Semaphore>,
    budget: Arc<Semaphore>,
    streams: Arc<Semaphore>,
}
impl State {
    async fn serve(self: Arc<Self>, socket: tokio::net::TcpStream) {
        let end = self.stop.clone();
        // A body can be handed to Hyper long before a slow WebView has read it.
        // Keep its budget and cancellation live through the last socket write.
        let (tx, mut rx) = tokio::sync::mpsc::channel::<http_host::Delivery>(1);
        let service = service_fn(move |request: Request<Incoming>| {
            let state = self.clone();
            let tx = tx.clone();
            async move {
                let mut delivery = http_host::Delivery::default();
                let response = http_host::handle(state, request, &mut delivery).await;
                let _ = tx.try_send(delivery);
                Ok::<_, std::convert::Infallible>(response)
            }
        });
        // One request per connection. Never queue a pipeline behind SSE.
        let serve = http1::Builder::new()
            .keep_alive(false)
            .max_headers(80)
            .max_buf_size(80 * 1024)
            .timer(TokioTimer::new())
            .header_read_timeout(Duration::from_secs(10))
            .serve_connection(TokioIo::new(socket), service)
            .with_upgrades();
        let stale = async {
            if let Some(delivery) = rx.recv().await {
                delivery.end.cancelled().await;
            }
        };
        tokio::select! {
            biased;
            _ = end.cancelled() => {},
            _ = stale => {},
            _ = timeout(Duration::from_secs(965),serve) => {}
        }
    }

    async fn run(self: Arc<Self>, listener: TcpListener) {
        let connections = Arc::new(Semaphore::new(64));
        loop {
            let next = tokio::select! {
                biased;
                _ = self.stop.cancelled() => break,
                next = listener.accept() => next,
            };
            let Ok((socket, _)) = next else { break };
            let Ok(permit) = connections.clone().try_acquire_owned() else { continue };
            let state = self.clone();
            self.engine.jobs.spawn(async move {
                let _permit = permit;
                state.serve(socket).await;
            });
        }
        drop(listener);
        self.stop.cancel();
        self.exports.revoke();
        self.engine.jobs.close();
        self.engine.jobs.wait().await;
        if self.terminals.load(Ordering::Acquire) {
            let path = format!("/api/desktop-workspace/terminal-owners/{}", self.owner);
            self.engine.cleanup(&path, None).await;
            self.engine.jobs.wait().await;
        }
    }
}
