//! Connecting to an engine that runs on this machine.
//!
//! What is here is all that engines of different versions have to agree on: the
//! greeting ([`crate::key`]), `GET /api/server` and `POST /api/server/stop`.

use crate::key::{self, Key};
use base::{Context, Error, Kind, Result};
use bytes::Bytes;
use http::{Method, Request, StatusCode};
use http_body_util::{BodyExt, Full};
use hyper::{body::Incoming, client::conn::http1};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use std::{io, path::PathBuf, time::Duration};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub trait Io: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Io for T {}
/// A connection whose other end is known.
pub type Stream = Box<dyn Io>;

/// Where an engine answers.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Place {
    /// On loopback. An engine that is told 0 takes any free one.
    Port(u16),
    /// A Unix socket in a folder that only this user can enter.
    Socket(PathBuf),
    /// A named pipe on Windows.
    Pipe(String),
}

/// What an engine says about itself.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct About {
    /// The commit it was built from.
    pub version: String,
    pub protocol: u32,
    /// Desk reads the leads API as soon as the workspace opens. Early protocol 1
    /// engines do not advertise it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub leads: bool,
    /// The first Desk engines required both worker limits to be numbers.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub optional_lead_limits: bool,
    /// The name of its folder, if it was installed for other computers.
    pub engine: Option<String>,
    /// On Windows: started while nobody was signed in, so apps have no screen.
    #[serde(default)]
    pub background: bool,
    pub usage: Usage,
}

/// What would be interrupted if the engine stopped now.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Usage {
    /// Connected desktops.
    pub desktops: usize,
    /// Conversations with something left to do.
    pub agents: usize,
    pub terminals: usize,
    pub apps: usize,
}

impl Usage {
    pub fn is_none(&self) -> bool {
        *self == Self::default()
    }
}

/// Header with which an engine is asked over TCP to treat the rest of the
/// connection as the desktop's.
pub const UPGRADE: &str = "elevenex-engine";
/// An engine that is starting takes a moment to greet.
const STARTING: Duration = Duration::from_secs(30);

impl Place {
    /// `None` if nobody answers there.
    pub async fn connect(&self, key: &Key) -> Result<Option<Stream>> {
        let answered = match self {
            Self::Port(port) => return upgraded(*port, key).await.map(Some),
            #[cfg(unix)]
            Self::Socket(path) => match tokio::net::UnixStream::connect(path).await {
                Ok(stream) => Ok(Box::new(stream) as Stream),
                Err(error) => Err(error),
            },
            #[cfg(windows)]
            Self::Pipe(name) => pipe(name).await,
            #[cfg(windows)]
            Self::Socket(_) => {
                return Err(Error::invalid("Private sockets do not exist on Windows."));
            }
            #[cfg(unix)]
            Self::Pipe(_) => return Err(Error::invalid("Named pipes exist on Windows only.")),
        };
        let mut stream = match answered {
            Ok(stream) => stream,
            Err(error) if is_nobody(&error) => return Ok(None),
            Err(error) => return Err(silent().source_error(error)),
        };
        match key::greet(&mut stream, key, STARTING).await {
            Ok(()) => Ok(Some(stream)),
            // It was about to end.
            Err(error) if is_cut(&error) => Ok(None),
            Err(error) => Err(silent().source_error(error)),
        }
    }
}

fn silent() -> Error {
    Error::unavailable("The engine on this machine does not answer.").code("engine-silent")
}
fn is_nobody(error: &io::Error) -> bool {
    matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused)
}
fn is_cut(error: &io::Error) -> bool {
    use io::ErrorKind::{BrokenPipe, ConnectionReset, UnexpectedEof};
    matches!(error.kind(), UnexpectedEof | ConnectionReset | BrokenPipe)
}

#[cfg(windows)]
async fn pipe(name: &str) -> io::Result<Stream> {
    use tokio::net::windows::named_pipe::ClientOptions;
    const BUSY: i32 = 231;
    let mut tries = 0;
    loop {
        match ClientOptions::new().open(name) {
            // Between two clients there may be no free end for a moment.
            Err(error) if error.raw_os_error() == Some(BUSY) && tries < 200 => {
                tries += 1;
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            opened => return opened.map(|stream| Box::new(stream) as Stream),
        }
    }
}

/// The engine of a desktop listens on loopback, where anybody can connect, and
/// wants its key.
async fn upgraded(port: u16, key: &Key) -> Result<Stream> {
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await?;
    stream.set_nodelay(true)?;
    let ask = format!(
        "GET /api/server/connection HTTP/1.1\r\nhost: engine\r\nconnection: upgrade\r\n\
         upgrade: {UPGRADE}\r\nx-elevenex-key: {}\r\n\r\n",
        key.text()
    );
    let agreed = async {
        stream.write_all(ask.as_bytes()).await?;
        let mut head = Vec::new();
        // Byte by byte: what follows belongs to whoever asked.
        while !head.ends_with(b"\r\n\r\n") {
            if head.len() > 4096 {
                return Err(io::Error::from(io::ErrorKind::InvalidData));
            }
            head.push(stream.read_u8().await?);
        }
        Ok(head.starts_with(b"HTTP/1.1 101 "))
    };
    let agreed = tokio::time::timeout(STARTING, agreed).await.map_err(|_| silent())??;
    if agreed { Ok(Box::new(stream)) } else { Err(silent()) }
}

/// What an engine says about itself, for as long as it runs.
pub struct Following {
    body: Incoming,
    heard: Vec<u8>,
}

/// How somebody follows an engine.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum As {
    /// The engine is in use while this lasts.
    Desktop,
    Onlooker,
}

impl Following {
    pub async fn begin(stream: Stream, who: As) -> Result<(Self, About)> {
        let who = if who == As::Desktop { "desktop" } else { "onlooker" };
        let reply =
            ask(stream, Method::GET, &format!("/api/server?as={who}"), Bytes::new()).await?;
        if reply.status() != StatusCode::OK {
            return Err(silent());
        }
        let mut following = Self { body: reply.into_body(), heard: Vec::new() };
        let about = following.next().await?.ok_or_else(silent)?;
        Ok((following, about))
    }

    /// The next change. `None` once the engine is gone.
    pub async fn next(&mut self) -> Result<Option<About>> {
        loop {
            while let Some(end) = self.heard.windows(2).position(|pair| pair == b"\n\n") {
                let event: Vec<u8> = self.heard.drain(..end + 2).collect();
                let mut lines = event.split(|byte| *byte == b'\n');
                if let Some(data) = lines.find_map(|line| line.strip_prefix(b"data: ")) {
                    return Ok(Some(serde_json::from_slice(data)?));
                }
            }
            match self.body.frame().await {
                Some(Ok(frame)) => {
                    let data = frame.into_data().unwrap_or_default();
                    if self.heard.len() + data.len() > 64 * 1024 {
                        return Err(silent());
                    }
                    self.heard.extend_from_slice(&data);
                }
                Some(Err(_)) | None => return Ok(None),
            }
        }
    }
}

/// Ask the engine to stop. False if somebody uses it and `anyway` is not set.
pub async fn stop(stream: Stream, anyway: bool) -> Result<bool> {
    let body = format!("{{\"anyway\":{anyway}}}");
    let reply = ask(stream, Method::POST, "/api/server/stop", body.into()).await?;
    match reply.status() {
        StatusCode::OK => Ok(true),
        StatusCode::CONFLICT => Ok(false),
        _ => Err(silent()),
    }
}

async fn ask(
    stream: Stream,
    method: Method,
    path: &str,
    body: Bytes,
) -> Result<http::Response<Incoming>> {
    let failed = |error: hyper::Error| silent().source_error(error);
    let (mut sender, connection) = http1::handshake(TokioIo::new(stream)).await.map_err(failed)?;
    // Ends with the answer's body.
    tokio::spawn(connection);
    let request = Request::builder().method(method).uri(path).header("host", "engine");
    let request = request
        .header("content-type", "application/json")
        .body(Full::new(body))
        .context(Kind::Internal, "The engine could not be asked.")?;
    sender.send_request(request).await.map_err(failed)
}
