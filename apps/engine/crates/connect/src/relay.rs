//! The service that brings devices together: `connect.elevenex.app`.
//!
//! It knows accounts, devices and who is there, and passes bytes between two
//! devices. Those are TLS between the devices themselves, so it cannot read them.

use crate::{
    Session,
    directory::Directory,
    identity::{Certificate, Identity, is_id},
};
use base::{Error, Result};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt, future::ready};
use http::{Method, Request, StatusCode};
use http_body_util::{BodyExt, Full, LengthLimitError, Limited};
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use remote::Stream;
use rustls::{
    ClientConfig, DigitallySignedStruct, DistinguishedName, RootCertStore, SignatureScheme,
    client::{
        Resumption,
        danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    },
    crypto::{CryptoProvider, verify_tls13_signature_with_raw_key},
    pki_types::{
        CertificateDer, PrivatePkcs8KeyDer, ServerName, SubjectPublicKeyInfoDer, UnixTime,
    },
    server::danger::{ClientCertVerified, ClientCertVerifier},
    sign::{CertifiedKey, SingleCertAndKey},
    version::TLS13,
};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use rustls::{ServerConfig, server::NoServerSessionStorage};
use serde::Serialize;
use std::{io, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpStream,
    time::timeout,
};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tokio_rustls::TlsAcceptor;
use tokio_rustls::TlsConnector;
use tokio_tungstenite::{
    WebSocketStream, client_async_with_config,
    tungstenite::{Message, client::IntoClientRequest, protocol::WebSocketConfig},
};
use tokio_util::io::{CopyToBytes, SinkWriter, StreamReader};

const HOST: &str = "connect.elevenex.app";
pub(crate) const PATIENCE: Duration = Duration::from_secs(15);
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

fn revoked() -> Error {
    Error::forbidden("This machine is no longer part of the account.").code(REVOKED)
}

/// One fresh connection. Only establishing it is safe to retry for a POST.
pub(crate) struct Http<'a> {
    host: &'a str,
    sender: http1::SendRequest<Full<Bytes>>,
}

pub(crate) enum ReplyError {
    Transport(Error),
    Refused(StatusCode, Error),
    Invalid(Error),
}

impl ReplyError {
    pub fn error(self) -> Error {
        match self {
            Self::Transport(error) | Self::Refused(_, error) | Self::Invalid(error) => error,
        }
    }
}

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
        self.http().await?.send(path, token, body, PATIENCE).await.map_err(ReplyError::error)
    }

    pub(crate) async fn http(&self) -> Result<Http<'_>> {
        let stream = self.stream().await?;
        let (sender, connection) = http1::handshake(TokioIo::new(stream))
            .await
            .map_err(|error| unreachable().source_error(error))?;
        // Ends when the single sender and response are dropped.
        tokio::spawn(connection);
        Ok(Http { host: &self.host, sender })
    }
}

impl Http<'_> {
    pub async fn send(
        mut self,
        path: &str,
        token: Option<&str>,
        body: Option<&impl Serialize>,
        patience: Duration,
    ) -> Result<Bytes, ReplyError> {
        let mut request = Request::builder()
            .method(if body.is_some() { Method::POST } else { Method::GET })
            .uri(format!("/v1/{path}"))
            .header("host", self.host)
            .header("content-type", "application/json")
            .header("x-elevenex-hosts", "1");
        if let Some(token) = token {
            request = request.header("authorization", format!("Bearer {token}"));
        }
        let body = body
            .map(serde_json::to_vec)
            .transpose()
            .map_err(|e| ReplyError::Invalid(e.into()))?
            .unwrap_or_default();
        let request = request.body(Full::new(Bytes::from(body)));
        let request = request.map_err(|error| {
            ReplyError::Invalid(Error::internal("A request could not be made.").source_error(error))
        })?;
        let answered = async {
            let reply = self
                .sender
                .send_request(request)
                .await
                .map_err(|e| ReplyError::Transport(unreachable().source_error(e)))?;
            match reply.status() {
                status if status.is_success() => {}
                StatusCode::UNAUTHORIZED if token.is_some() => {
                    return Err(ReplyError::Refused(StatusCode::UNAUTHORIZED, revoked()));
                }
                status => {
                    let error = unreachable().source_error(io::Error::other(status.to_string()));
                    return Err(ReplyError::Refused(status, error));
                }
            }
            let body = Limited::new(reply.into_body(), ANSWER).collect().await;
            body.map(|body| body.to_bytes()).map_err(|error| {
                if error.is::<LengthLimitError>() {
                    ReplyError::Invalid(unreachable().source_error(error))
                } else {
                    ReplyError::Transport(unreachable().source_error(error))
                }
            })
        };
        timeout(patience, answered).await.map_err(|_| ReplyError::Transport(unreachable()))?
    }
}

impl Relay {
    pub async fn directory(&self, session: &Session) -> Result<Directory> {
        let listed = self.request("devices", Some(&session.token), None::<&()>).await?;
        Directory::read(&listed, &session.identity.id(), Some((&session.account, &session.root)))
    }

    async fn socket(&self, path: &str, token: &str, longest: usize) -> Result<Socket> {
        use tokio_tungstenite::tungstenite::Error as SocketError;
        let failed = |error: SocketError| match &error {
            SocketError::Http(reply) if reply.status() == StatusCode::UNAUTHORIZED => revoked(),
            _ => unreachable().source_error(error),
        };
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

    /// Only Viewer may select a dial target, from its approved directory.
    pub(crate) async fn dial(&self, session: &Session, peer: &str) -> Result<Stream> {
        if !is_id(peer) || peer == session.identity.id() {
            return Err(Error::invalid("Invalid Connect host."));
        }
        let socket = self.socket(&format!("dial/{peer}"), &session.token, PIECE).await?;
        Ok(Box::new(call(bytes(socket), &session.identity, peer).await?))
    }

    /// Meet the device that was announced with this ticket. The stream is only
    /// returned when the other end has proved to be `peer`.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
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
#[cfg(not(any(target_os = "android", target_os = "ios")))]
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
    let own = credentials(own, &provider)?;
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

// Connect identities use the original minimal v1 certificate. WebPKI does
// not parse it. Identity validates the key pair on restore and both peers
// verify the pinned DER fingerprint and the TLS CertificateVerify signature.
fn credentials(own: &Identity, provider: &CryptoProvider) -> Result<Arc<SingleCertAndKey>> {
    let key = PrivatePkcs8KeyDer::from(own.key().to_vec()).into();
    let key = provider.key_provider.load_private_key(key);
    let key = key.map_err(|error| {
        Error::internal("The identity of this machine is damaged.").source_error(error)
    })?;
    let certificate = CertificateDer::from(own.certificate.0.clone());
    Ok(Arc::new(SingleCertAndKey::from(CertifiedKey::new(vec![certificate], key))))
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

/// The client side of greet. The service hostname belongs to the outer TLS
/// connection. Inside the tunnel only the approved certificate can authenticate.
async fn call<S: AsyncRead + AsyncWrite + Unpin>(
    stream: S,
    own: &Identity,
    peer: &str,
) -> Result<tokio_rustls::client::TlsStream<S>> {
    let refused = || Error::forbidden("The Connect host did not prove its identity.");
    let provider = cryptography();
    let pinned = Arc::new(Pinned { peer: peer.to_owned(), provider: provider.clone() });
    let own = credentials(own, &provider)?;
    let mut config = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&TLS13])
        .map_err(|error| Error::internal("TLS is not available.").source_error(error))?
        .dangerous()
        .with_custom_certificate_verifier(pinned)
        .with_client_cert_resolver(own);
    config.resumption = Resumption::disabled();
    config.enable_sni = false;
    let name = ServerName::try_from(HOST).map_err(|_| refused())?;
    timeout(GREETING, TlsConnector::from(Arc::new(config)).connect(name, stream))
        .await
        .map_err(|_| refused())?
        .map_err(|error| refused().source_error(error))
}

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        peer: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        self.verify_client_cert(peer, chain, now)?;
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        peer: &CertificateDer<'_>,
        signed: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        ClientCertVerifier::verify_tls12_signature(self, message, peer, signed)
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        peer: &CertificateDer<'_>,
        signed: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        ClientCertVerifier::verify_tls13_signature(self, message, peer, signed)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        ClientCertVerifier::supported_verify_schemes(self)
    }
}

#[cfg(all(test, not(any(target_os = "android", target_os = "ios"))))]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn viewer_and_server_pin_each_other() -> Result<()> {
        let (viewer, server, other) = (Identity::new()?, Identity::new()?, Identity::new()?);
        for (host, guest) in [(&server, &viewer), (&other, &viewer), (&server, &other)] {
            let (client, service) = tokio::io::duplex(8192);
            let host_id = host.id();
            let guest_id = guest.id();
            let (dial, accept) =
                tokio::join!(call(client, &viewer, &host_id), greet(service, &server, &guest_id));
            if host_id != server.id() {
                assert!(dial.is_err());
            } else if guest_id != viewer.id() {
                // In TLS 1.3 the client can complete before the server sees its proof.
                assert!(accept.is_err());
            } else {
                let (mut client, mut server) = (dial?, accept?);
                assert_eq!(
                    client.get_ref().1.protocol_version(),
                    Some(rustls::ProtocolVersion::TLSv1_3)
                );
                server.write_u8(42).await?;
                server.flush().await?;
                assert_eq!(client.read_u8().await?, 42);
            }
        }
        Ok(())
    }
}
