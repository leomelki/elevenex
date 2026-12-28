//! Downloading without the help of any program, for servers that have no `curl`.

use http::{HeaderValue, Request, Uri, header};
use http_body_util::{BodyExt, Empty};
use hyper::{body::Bytes, client::conn::http1};
use hyper_util::rt::TokioIo;
use rustls::{ClientConfig, RootCertStore, pki_types::ServerName};
use std::{io, path::Path, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};
use tokio_rustls::TlsConnector;

/// For the next part, not for all of it.
const PATIENCE: Duration = Duration::from_secs(20);

trait Stream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Stream for T {}

pub async fn fetch(url: &str, to: &Path) -> io::Result<()> {
    let mut url: Uri = url.parse().map_err(io::Error::other)?;
    // Files of releases are kept on another host than the one that is asked.
    for _ in 0..5 {
        let late = |_| io::Error::from(io::ErrorKind::TimedOut);
        let stream = timeout(PATIENCE, connect(&url)).await.map_err(late)??;
        let (mut sender, connection) =
            http1::handshake(TokioIo::new(stream)).await.map_err(io::Error::other)?;
        let connection = tokio::spawn(connection);
        let host = url.authority().map(ToString::to_string).unwrap_or_default();
        let request = Request::get(url.path_and_query().map_or("/", |path| path.as_str()))
            .header(header::HOST, host)
            .header(header::USER_AGENT, "elevenex-engine")
            .body(Empty::<Bytes>::new())
            .map_err(io::Error::other)?;
        let answer = timeout(PATIENCE, sender.send_request(request)).await.map_err(late)?;
        let mut answer = answer.map_err(io::Error::other)?;
        if answer.status().is_redirection() {
            connection.abort();
            let next = answer.headers().get(header::LOCATION).map(HeaderValue::to_str);
            let next = next.and_then(Result::ok).unwrap_or_default();
            // Never from an encrypted connection to one that is not.
            let next = next.parse::<Uri>().map_err(io::Error::other)?;
            if next.scheme() != url.scheme() {
                return Err(io::Error::other("it leads somewhere else"));
            }
            url = next;
            continue;
        }
        if !answer.status().is_success() {
            return Err(io::Error::other(format!("the answer is {}", answer.status())));
        }
        let mut file = tokio::fs::File::create(to).await?;
        while let Some(frame) = timeout(PATIENCE, answer.frame()).await.map_err(late)? {
            if let Ok(part) = frame.map_err(io::Error::other)?.into_data() {
                file.write_all(&part).await?;
            }
        }
        return file.flush().await;
    }
    Err(io::Error::other("it leads in circles"))
}

#[expect(deprecated, reason = "it knows no exchange of keys that resists quantum computers")]
async fn connect(url: &Uri) -> io::Result<Box<dyn Stream>> {
    let host = url.host().ok_or(io::ErrorKind::InvalidInput)?;
    let encrypted = url.scheme_str() == Some("https");
    let port = url.port_u16().unwrap_or(if encrypted { 443 } else { 80 });
    let stream = TcpStream::connect((host, port)).await?;
    if !encrypted {
        return Ok(Box::new(stream));
    }
    let roots = RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
    let ring = Arc::new(rustls::crypto::ring::default_provider());
    let config = ClientConfig::builder_with_provider(ring)
        .with_safe_default_protocol_versions()
        .map_err(io::Error::other)?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let name = ServerName::try_from(host.to_owned()).map_err(io::Error::other)?;
    Ok(Box::new(TlsConnector::from(Arc::new(config)).connect(name, stream).await?))
}
