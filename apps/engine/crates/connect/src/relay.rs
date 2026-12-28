//! The service that brings devices together: `connect.elevenex.app`.
//!
//! It knows accounts, devices and who is there, and passes bytes between two
//! devices. Those are TLS between the devices themselves, so it cannot read them.

use crate::{
    directory::Directory,
    identity::{Certificate, Identity, is_id},
    session::Session,
};
use base::{Error, Result};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt, future::ready};
use http::{Method, Request, StatusCode};
use http_body_util::{BodyExt, Full, Limited};
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use remote::Stream;
use rustls::{
    ClientConfig, DigitallySignedStruct, DistinguishedName, RootCertStore, ServerConfig,
    SignatureScheme,
    client::danger::HandshakeSignatureValid,
    crypto::{CryptoProvider, verify_tls13_signature_with_raw_key},
    pki_types::{
        CertificateDer, PrivatePkcs8KeyDer, ServerName, SubjectPublicKeyInfoDer, UnixTime,
    },
    server::{
        ClientHello, NoServerSessionStorage, ResolvesServerCert,
        danger::{ClientCertVerified, ClientCertVerifier},
    },
    sign::CertifiedKey,
    version::TLS13,
};
use serde::Serialize;
use std::{io, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpStream,
    time::timeout,
};
use tokio_rustls::{TlsAcceptor, TlsConnector};
use tokio_tungstenite::{
    WebSocketStream, client_async_with_config,
    tungstenite::{Message, client::IntoClientRequest, protocol::WebSocketConfig},
};
use tokio_util::io::{CopyToBytes, SinkWriter, StreamReader};

const HOST: &str = "connect.elevenex.app";
const PATIENCE: Duration = Duration::from_secs(15);
/// Two devices agree on their keys across the world.
const GREETING: Duration = Duration::from_secs(20);
const ANSWER: usize = 2_300_000;
const PIECE: usize = 1 << 20;

pub type Socket = WebSocketStream<Stream>;

/// `ring` also builds for the static engine without a toolchain of its own.
#[expect(deprecated, reason = "it knows no exchange of keys that resists quantum computers")]
fn cryptography() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

pub struct Relay {
    host: String,
    port: u16,
    /// Tests talk to one on this machine.
    tls: Option<TlsConnector>,
}

fn unreachable() -> Error {
    Error::unavailable(
        "Elevenex Connect cannot be reached. Check the internet connection of this machine.",
    )
    .code("connect-offline")
}
/// The service does not know this device any more.
pub const REVOKED: &str = "connect-revoked";

impl Relay {
    pub fn new() -> Result<Self> {
        let roots = RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
        let config = ClientConfig::builder_with_provider(cryptography())
            .with_safe_default_protocol_versions()
            .map_err(|error| Error::internal("TLS is not available.").source_error(error))?
            .with_root_certificates(roots)
            .with_no_client_auth();
        Ok(Self { host: HOST.into(), port: 443, tls: Some(TlsConnector::from(Arc::new(config))) })
    }

    /// One on loopback, without encryption, for tests.
    pub fn local(port: u16) -> Self {
        Self { host: "127.0.0.1".into(), port, tls: None }
    }

    async fn stream(&self) -> Result<Stream> {
        let connected = async {
            let stream = TcpStream::connect((&*self.host, self.port)).await?;
            stream.set_nodelay(true)?;
            Ok::<Stream, io::Error>(match &self.tls {
                Some(tls) => {
                    let name = ServerName::try_from(self.host.clone()).map_err(io::Error::other)?;
                    Box::new(tls.connect(name, stream).await?)
                }
                None => Box::new(stream),
            })
        };
        let connected = timeout(PATIENCE, connected).await.map_err(|_| unreachable())?;
        connected.map_err(|error| unreachable().source_error(error))
    }

    pub async fn request(
        &self,
        path: &str,
        token: Option<&str>,
        body: Option<&impl Serialize>,
    ) -> Result<Bytes> {
        let failed = |error: hyper::Error| unreachable().source_error(error);
        let mut request = Request::builder()
            .method(if body.is_some() { Method::POST } else { Method::GET })
            .uri(format!("/v1/{path}"))
            .header("host", &self.host)
            .header("content-type", "application/json")
            .header("x-elevenex-hosts", "1");
        if let Some(token) = token {
            request = request.header("authorization", format!("Bearer {token}"));
        }
        let body = body.map(serde_json::to_vec).transpose()?.unwrap_or_default();
        let request = request.body(Full::new(Bytes::from(body)));
        let request = request
            .map_err(|error| Error::internal("A request could not be made.").source_error(error))?;
        let stream = self.stream().await?;
        let answered = async {
            let (mut sender, connection) =
                http1::handshake(TokioIo::new(stream)).await.map_err(failed)?;
            // Ends with the answer.
            tokio::spawn(connection);
            let reply = sender.send_request(request).await.map_err(failed)?;
            match reply.status() {
                status if status.is_success() => {}
                StatusCode::UNAUTHORIZED if token.is_some() => {
                    return Err(Error::forbidden("This machine is no longer part of the account.")
                        .code(REVOKED));
                }
                status => {
                    return Err(unreachable().source_error(io::Error::other(status.to_string())));
                }
            }
            let body = Limited::new(reply.into_body(), ANSWER).collect().await;
            Ok(body.map_err(|error| unreachable().source_error(error))?.to_bytes())
        };
        timeout(PATIENCE, answered).await.map_err(|_| unreachable())?
    }

    pub async fn directory(&self, session: &Session) -> Result<Directory> {
        let listed = self.request("devices", Some(&session.token), None::<&()>).await?;
        Directory::read(&listed, &session.identity.id(), Some((&session.account, &session.root)))
    }

    async fn socket(&self, path: &str, token: &str, longest: usize) -> Result<Socket> {
        let failed =
            |error: tokio_tungstenite::tungstenite::Error| unreachable().source_error(error);
        // `wss` or not is decided by the stream that is underneath.
        let mut request =
            format!("ws://{}/v1/{path}", self.host).into_client_request().map_err(failed)?;
        let bearer = format!("Bearer {token}").parse();
        let bearer = bearer.map_err(|_| Error::invalid("The token of this machine is damaged."))?;
        request.headers_mut().insert("authorization", bearer);
        request.headers_mut().insert("x-elevenex-hosts", http::HeaderValue::from_static("1"));
        let config = WebSocketConfig::default()
            .max_message_size(Some(longest))
            .max_frame_size(Some(longest));
        let stream = self.stream().await?;
        let opened =
            timeout(PATIENCE, client_async_with_config(request, stream, Some(config))).await;
        Ok(opened.map_err(|_| unreachable())?.map_err(failed)?.0)
    }

    /// What happens to the account, as it happens.
    pub async fn watch(&self, session: &Session) -> Result<Socket> {
        self.socket("watch", &session.token, 4096).await
    }

    /// Meet the device that was announced with this ticket. The stream is only
    /// returned when the other end has proved to be `peer`.
    pub async fn accept(
        &self,
        session: &Session,
        peer: &str,
        ticket: &str,
    ) -> Result<impl AsyncRead + AsyncWrite + Send + Unpin + use<>> {
        let socket = self.socket(&format!("accept/{ticket}"), &session.token, PIECE).await?;
        greet(bytes(socket), &session.identity, peer).await
    }
}

/// The messages of a WebSocket as a stream of bytes.
pub fn bytes<S: AsyncRead + AsyncWrite + Send + Unpin + 'static>(
    socket: WebSocketStream<S>,
) -> impl AsyncRead + AsyncWrite + Send + Unpin {
    let (to, from) = socket.split();
    let from = from.filter_map(|message| {
        ready(match message {
            Ok(Message::Binary(bytes)) => Some(Ok(bytes)),
            // The end of the stream follows.
            Ok(_) => None,
            Err(error) => Some(Err(io::Error::other(error))),
        })
    });
    let to = to
        .with(|bytes: Bytes| {
            ready(Ok::<_, tokio_tungstenite::tungstenite::Error>(Message::Binary(bytes)))
        })
        .sink_map_err(io::Error::other);
    tokio::io::join(StreamReader::new(from), SinkWriter::new(CopyToBytes::new(to)))
}

/// TLS 1.3 as the server, with a peer that has exactly this certificate.
pub async fn greet<S: AsyncRead + AsyncWrite + Send + Unpin>(
    stream: S,
    own: &Identity,
    peer: &str,
) -> Result<tokio_rustls::server::TlsStream<S>> {
    let refused = || Error::forbidden("Another device answered than the one that was announced.");
    if !is_id(peer) || peer == own.id() {
        return Err(refused());
    }
    let provider = cryptography();
    let key = PrivatePkcs8KeyDer::from(own.key().to_vec()).into();
    let key = provider.key_provider.load_private_key(key);
    let key = key.map_err(|error| {
        Error::internal("The identity of this machine is damaged.").source_error(error)
    })?;
    let certificate = CertificateDer::from(own.certificate.0.clone());
    let own = Arc::new(Own(Arc::new(CertifiedKey::new(vec![certificate], key))));
    let pinned = Arc::new(Pinned { peer: peer.to_owned(), provider: provider.clone() });
    let config = ServerConfig::builder_with_provider(provider).with_protocol_versions(&[&TLS13]);
    let mut config = config
        .map_err(|error| Error::internal("TLS is not available.").source_error(error))?
        .with_client_cert_verifier(pinned)
        .with_cert_resolver(own);
    // Every connection proves who it is.
    config.session_storage = Arc::new(NoServerSessionStorage {});
    config.send_tls13_tickets = 0;
    let greeted = timeout(GREETING, TlsAcceptor::from(Arc::new(config)).accept(stream)).await;
    greeted.map_err(|_| refused())?.map_err(|error| refused().source_error(error))
}

#[derive(Debug)]
struct Own(Arc<CertifiedKey>);
impl ResolvesServerCert for Own {
    fn resolve(&self, _: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        Some(self.0.clone())
    }
}

/// Trusts one certificate and nothing that is written in it.
#[derive(Debug)]
struct Pinned {
    peer: String,
    provider: Arc<CryptoProvider>,
}

impl ClientCertVerifier for Pinned {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }
    fn verify_client_cert(
        &self,
        peer: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: UnixTime,
    ) -> Result<ClientCertVerified, rustls::Error> {
        if Certificate(peer.to_vec()).id() == self.peer {
            Ok(ClientCertVerified::assertion())
        } else {
            Err(rustls::Error::InvalidCertificate(rustls::CertificateError::UnknownIssuer))
        }
    }
    fn verify_tls12_signature(
        &self,
        _: &[u8],
        _: &CertificateDer<'_>,
        _: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::General("only TLS 1.3 is spoken here".into()))
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        peer: &CertificateDer<'_>,
        signed: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        let certificate = Certificate(peer.to_vec());
        let key =
            certificate.public_key().map_err(|error| rustls::Error::General(error.to_string()))?;
        let key = SubjectPublicKeyInfoDer::from(key);
        verify_tls13_signature_with_raw_key(
            message,
            &key,
            signed,
            &self.provider.signature_verification_algorithms,
        )
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        vec![SignatureScheme::ECDSA_NISTP256_SHA256]
    }
}
