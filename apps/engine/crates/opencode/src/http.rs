//! A small HTTP/1.1 client for one loopback server.
//!
//! Every request opens its own connection. On loopback that costs a fraction of
//! a millisecond, and it answers the question that matters when a prompt fails:
//! a connection that never opened proves the server never saw the request,
//! which a reused connection cannot.

use base::{Error, Kind};
use base64::Engine as _;
use bytes::{Bytes, BytesMut};
use http::{HeaderValue, Method, Request, StatusCode, header};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper_util::rt::TokioIo;
use serde::{Serialize, de::DeserializeOwned};
use std::{convert::Infallible, future::Future, net::SocketAddr, pin::Pin, time::Duration};
use tokio::net::TcpStream;

const CONNECT: Duration = Duration::from_secs(5);
const REPLY: Duration = Duration::from_secs(30);
/// Bounds one reply and one event. Inline images make both large at times.
const LIMIT: usize = 64 * 1024 * 1024;
/// The servers send a sign of life every 10 to 15 seconds.
const SILENCE: Duration = Duration::from_secs(45);

/// Why a request has no result. The difference decides whether a prompt may be
/// sent again.
#[derive(Debug)]
pub enum Failure {
    /// The server never received it.
    Unsent(Error),
    /// The server received it, or may have, and the answer was lost.
    Lost(Error),
    /// The server answered that it did not do it.
    Refused { status: StatusCode, message: String },
}

impl Failure {
    pub fn is_missing(&self) -> bool {
        matches!(self, Self::Refused { status, .. } if *status == StatusCode::NOT_FOUND)
    }
}

impl From<Failure> for Error {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Unsent(error) | Failure::Lost(error) => error,
            Failure::Refused { status, message } => {
                let kind = match status {
                    StatusCode::NOT_FOUND => Kind::NotFound,
                    StatusCode::CONFLICT => Kind::Conflict,
                    status if status.is_client_error() => Kind::Invalid,
                    _ => Kind::Internal,
                };
                Self::new(kind, message)
            }
        }
    }
}

pub type Reply<T> = std::result::Result<T, Failure>;

#[derive(Clone)]
pub struct Http {
    address: SocketAddr,
    authorization: HeaderValue,
}

pub struct Response {
    pub body: Bytes,
    /// Where V1 puts the cursor of the next page.
    pub next: Option<String>,
}

type Driver = Pin<Box<dyn Future<Output = Infallible> + Send>>;

impl Http {
    pub fn new(address: SocketAddr, password: &str) -> base::Result<Self> {
        let token =
            base64::engine::general_purpose::STANDARD.encode(format!("opencode:{password}"));
        let mut authorization = HeaderValue::try_from(format!("Basic {token}"))
            .map_err(|error| Error::internal("Invalid server password.").source_error(error))?;
        authorization.set_sensitive(true);
        Ok(Self { address, authorization })
    }

    pub async fn get<T: DeserializeOwned>(&self, path: &str) -> Reply<T> {
        read(&self.fetch(path).await?.body)
    }
    pub async fn fetch(&self, path: &str) -> Reply<Response> {
        self.call(Method::GET, path, None, Some(REPLY)).await
    }
    pub async fn post<T: DeserializeOwned>(&self, path: &str, body: &impl Serialize) -> Reply<T> {
        read(&self.call(Method::POST, path, Some(write(body)?), Some(REPLY)).await?.body)
    }
    /// Send and ignore what a successful reply says.
    pub async fn send(&self, method: Method, path: &str, body: &impl Serialize) -> Reply<()> {
        self.call(method, path, Some(write(body)?), Some(REPLY)).await.map(drop)
    }
    /// For requests that are answered when the work is over. The caller's own
    /// lifetime is the only deadline.
    pub async fn outlast(&self, path: &str, body: &impl Serialize) -> Reply<()> {
        self.call(Method::POST, path, Some(write(body)?), None).await.map(drop)
    }
    pub async fn delete(&self, path: &str) -> Reply<()> {
        self.call(Method::DELETE, path, None, Some(REPLY)).await.map(drop)
    }

    async fn call(
        &self,
        method: Method,
        path: &str,
        body: Option<Bytes>,
        limit: Option<Duration>,
    ) -> Reply<Response> {
        let exchange = async {
            let (response, driver) = self.open(method, path, body).await?;
            let status = response.status();
            let next = response
                .headers()
                .get("x-next-cursor")
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
            let body = tokio::select! {
                body = collect(response.into_body()) => body?,
                never = driver => match never {},
            };
            if status.is_success() {
                Ok(Response { body, next })
            } else {
                Err(Failure::Refused { status, message: explain(status, &body) })
            }
        };
        match limit {
            None => exchange.await,
            Some(limit) => tokio::time::timeout(limit, exchange).await.unwrap_or_else(|_| {
                Err(Failure::Lost(Error::timeout("OpenCode did not answer in time.")))
            }),
        }
    }

    async fn open(
        &self,
        method: Method,
        path: &str,
        body: Option<Bytes>,
    ) -> Reply<(http::Response<Incoming>, Driver)> {
        let stream = tokio::time::timeout(CONNECT, TcpStream::connect(self.address))
            .await
            .map_err(|_| Failure::Unsent(unreachable_server()))?
            .map_err(|error| Failure::Unsent(unreachable_server().source_error(error)))?;
        // Small requests must not wait for the acknowledgement of earlier ones.
        let _ = stream.set_nodelay(true);
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .map_err(|error| Failure::Unsent(unreachable_server().source_error(error)))?;
        let mut driver: Driver = Box::pin(async move {
            // Its result reaches the caller through the response.
            let _ = connection.await;
            std::future::pending().await
        });
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header(header::HOST, self.address.to_string())
            .header(header::AUTHORIZATION, &self.authorization);
        if body.is_some() {
            request = request.header(header::CONTENT_TYPE, "application/json");
        }
        let request = request.body(Full::new(body.unwrap_or_default())).map_err(|error| {
            Failure::Unsent(Error::internal("Invalid request.").source_error(error))
        })?;
        let response = tokio::select! {
            response = sender.send_request(request) => response.map_err(lost)?,
            never = &mut driver => match never {},
        };
        Ok((response, driver))
    }

    /// Subscribe to server-sent events. Returns once the server accepted.
    pub async fn events(&self, path: &str) -> Reply<EventStream> {
        let opening = self.open(Method::GET, path, None);
        let (response, driver) = tokio::time::timeout(REPLY, opening)
            .await
            .unwrap_or_else(|_| Err(Failure::Unsent(unreachable_server())))?;
        let status = response.status();
        if !status.is_success() {
            return Err(Failure::Refused { status, message: explain(status, b"") });
        }
        Ok(EventStream { body: response.into_body(), driver, frames: Frames::default() })
    }
}

fn unreachable_server() -> Error {
    Error::unavailable("OpenCode is not reachable.")
}
fn lost(error: hyper::Error) -> Failure {
    Failure::Lost(Error::unavailable("The connection to OpenCode was lost.").source_error(error))
}
fn too_large() -> Failure {
    Failure::Lost(
        Error::too_large("OpenCode sent more data than expected.").code("reply-too-large"),
    )
}

fn write(body: &impl Serialize) -> Reply<Bytes> {
    serde_json::to_vec(body).map(Bytes::from).map_err(|error| Failure::Unsent(error.into()))
}
fn read<T: DeserializeOwned>(body: &[u8]) -> Reply<T> {
    serde_json::from_slice(body).map_err(|error| {
        Failure::Lost(Error::internal("OpenCode sent an unexpected reply.").source_error(error))
    })
}

async fn collect(mut body: Incoming) -> Reply<Bytes> {
    let mut bytes = BytesMut::new();
    while let Some(frame) = body.frame().await {
        if let Ok(data) = frame.map_err(lost)?.into_data() {
            if bytes.len() + data.len() > LIMIT {
                return Err(too_large());
            }
            bytes.extend_from_slice(&data);
        }
    }
    Ok(bytes.freeze())
}

/// Both versions nest the message differently, and older routes differ again.
fn explain(status: StatusCode, body: &[u8]) -> String {
    let body: serde_json::Value = serde_json::from_slice(body).unwrap_or_default();
    ["/data/message", "/message", "/error/message", "/error"]
        .iter()
        .find_map(|path| body.pointer(path)?.as_str())
        .filter(|message| !message.trim().is_empty())
        .map_or_else(|| format!("OpenCode refused the request ({status})."), str::to_owned)
}

/// Percent-encode a value for a path segment or a query.
pub fn encode(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            encoded.push(char::from(byte));
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

pub struct EventStream {
    body: Incoming,
    driver: Driver,
    frames: Frames,
}

impl EventStream {
    /// The data of the next event. An error means the stream is over and must
    /// be opened again. Cancel-safe.
    pub async fn next(&mut self) -> base::Result<Bytes> {
        loop {
            if let Some(event) = self.frames.next() {
                return Ok(event);
            }
            if self.frames.buffer.len() > LIMIT {
                return Err(too_large().into());
            }
            let frame = tokio::select! {
                frame = tokio::time::timeout(SILENCE, self.body.frame()) => frame,
                never = &mut self.driver => match never {},
            };
            let frame = frame
                .map_err(|_| Error::timeout("OpenCode stopped sending events."))?
                .ok_or_else(|| Error::unavailable("OpenCode closed the event stream."))?;
            if let Ok(data) = frame.map_err(|error| Error::from(lost(error)))?.into_data() {
                self.frames.buffer.extend_from_slice(&data);
            }
        }
    }
}

/// Cuts a byte stream into server-sent events.
#[derive(Default)]
struct Frames {
    buffer: BytesMut,
    /// Bytes of `buffer` already known to contain no complete line.
    searched: usize,
    data: BytesMut,
}

impl Frames {
    fn next(&mut self) -> Option<Bytes> {
        while let Some(found) = memchr::memchr(b'\n', &self.buffer[self.searched..]) {
            let mut line = self.buffer.split_to(self.searched + found + 1);
            self.searched = 0;
            line.truncate(line.len() - 1);
            if line.last() == Some(&b'\r') {
                line.truncate(line.len() - 1);
            }
            if line.is_empty() {
                // A blank line ends an event. Comments alone make an empty one.
                if !self.data.is_empty() {
                    return Some(self.data.split().freeze());
                }
            } else if let Some(value) = line.strip_prefix(b"data:") {
                let value = line.len() - value.strip_prefix(b" ").unwrap_or(value).len();
                let value = line.split_off(value);
                if self.data.is_empty() {
                    // The usual case, without a copy.
                    self.data = value;
                } else {
                    self.data.extend_from_slice(b"\n");
                    self.data.extend_from_slice(&value);
                }
            }
        }
        self.searched = self.buffer.len();
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn events(chunks: &[&str]) -> Vec<String> {
        let mut frames = Frames::default();
        let mut seen = Vec::new();
        for chunk in chunks {
            frames.buffer.extend_from_slice(chunk.as_bytes());
            while let Some(event) = frames.next() {
                seen.push(String::from_utf8(event.to_vec()).unwrap());
            }
        }
        seen
    }

    #[test]
    fn cuts_events_wherever_the_network_does() {
        let stream =
            ": hi\n\nevent: message\ndata: {\"a\":1}\n\ndata:two\r\ndata: lines\r\n\r\ndata: x";
        let whole = events(&[stream]);
        assert_eq!(whole, ["{\"a\":1}", "two\nlines"], "an unfinished event is not reported");
        for cut in 0..stream.len() {
            assert_eq!(events(&[&stream[..cut], &stream[cut..]]), whole, "cut at {cut}");
        }
    }

    #[test]
    fn encodes_paths_for_a_query() {
        assert_eq!(encode("C:\\a b/é"), "C%3A%5Ca%20b%2F%C3%A9");
    }
}
