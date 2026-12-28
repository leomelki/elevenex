//! The secret that opens an engine, and how two processes prove that they know it.
//!
//! ```text
//!  engine                                        desktop
//!    ── 32 random bytes `a` ──────────────────────►
//!    ◄── 32 random bytes `b`, mac("desktop", a, b) ──
//!    ── mac("engine", a, b) ──────────────────────►
//!
//!  mac(who, a, b) = HMAC-SHA256(key, who ‖ a ‖ b)
//! ```
//!
//! Sockets and pipes begin with this, before anything else is said. The name of
//! a pipe is public and any program can take it first, so the engine has to
//! prove itself as well. Nothing is encrypted: the kernel carries a connection
//! from one process to one other, and `a` and `b` make a greeting valid once.
//! Whoever was greeted is the desktop for as long as the connection lasts.

use sha2::{Digest, Sha256};
use std::{io, time::Duration};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const PATIENCE: Duration = Duration::from_secs(5);

/// A 256-bit secret in lowercase hex. Never printed.
#[derive(Clone, PartialEq, Eq)]
pub struct Key(String);

impl std::fmt::Debug for Key {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Key(…)")
    }
}

/// Whether this can be one of our tokens: 64 lowercase hex digits.
pub fn is_token(text: &str) -> bool {
    text.len() == 64 && is_hex(text)
}
pub fn is_hex(text: &str) -> bool {
    text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl Key {
    pub fn new(text: impl Into<String>) -> Option<Self> {
        let text = text.into();
        is_token(&text).then_some(Self(text))
    }
    pub(crate) fn random() -> Self {
        Self(base::hex_token(32))
    }
    pub(crate) fn text(&self) -> &str {
        &self.0
    }
    /// Takes as long for a wrong key as for the right one.
    pub fn opens(&self, offered: &[u8]) -> bool {
        same(self.0.as_bytes(), offered)
    }

    fn mac(&self, who: &[u8], ours: &[u8], theirs: &[u8]) -> [u8; 32] {
        // The key is 64 bytes of text, exactly one block.
        let pad = |with: u8| self.0.bytes().map(|byte| byte ^ with).collect::<Vec<_>>();
        let inner = Sha256::new().chain_update(pad(0x36)).chain_update(who);
        let inner = inner.chain_update(ours).chain_update(theirs).finalize();
        Sha256::new().chain_update(pad(0x5c)).chain_update(inner).finalize().into()
    }
}

fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0, |differ, (a, b)| differ | (a ^ b)) == 0
}

fn random() -> [u8; 32] {
    Sha256::digest(base::hex_token(32)).into()
}

/// The engine's part.
pub async fn receive(
    stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
    key: &Key,
) -> io::Result<()> {
    let greeting = async {
        let ours = random();
        stream.write_all(&ours).await?;
        let mut answer = [0; 64];
        stream.read_exact(&mut answer).await?;
        let (theirs, proof) = answer.split_at(32);
        if !same(proof, &key.mac(b"desktop", &ours, theirs)) {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        stream.write_all(&key.mac(b"engine", &ours, theirs)).await?;
        stream.flush().await
    };
    tokio::time::timeout(PATIENCE, greeting).await?
}

/// The part of whoever wants to use the engine. An engine that is starting takes
/// a moment to say its first word, so `patience` is up to the caller.
pub async fn greet(
    stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
    key: &Key,
    patience: Duration,
) -> io::Result<()> {
    let greeting = async {
        let mut theirs = [0; 32];
        stream.read_exact(&mut theirs).await?;
        let ours = random();
        stream.write_all(&ours).await?;
        stream.write_all(&key.mac(b"desktop", &theirs, &ours)).await?;
        stream.flush().await?;
        let mut proof = [0; 32];
        stream.read_exact(&mut proof).await?;
        if !same(&proof, &key.mac(b"engine", &theirs, &ours)) {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        Ok(())
    };
    tokio::time::timeout(patience, greeting).await?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn both_have_to_know_the_key() {
        let (key, other) = (Key::random(), Key::random());
        for (theirs, agreed) in [(&key, true), (&other, false)] {
            let (mut engine, mut desktop) = tokio::io::duplex(256);
            let (served, greeted) = tokio::join!(
                async {
                    let served = receive(&mut engine, &key).await;
                    drop(engine);
                    served
                },
                greet(&mut desktop, theirs, PATIENCE)
            );
            assert_eq!((served.is_ok(), greeted.is_ok()), (agreed, agreed));
        }
    }

    #[test]
    fn is_the_hmac_everybody_has() {
        // RFC 4231 has no key of 64 bytes; this value is from Node:
        // createHmac('sha256', 'ab'.repeat(32)).update('desktop').digest('hex')
        let key = Key::new("ab".repeat(32)).unwrap();
        let mac = key.mac(b"desktop", b"", b"");
        let hex: String = mac.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(hex, "1c69c0c1533118b8610560d2c556ca0d4b9a405568edc9042e7ce93decc8e7ba");
        assert!(!format!("{key:?}").contains("abab"));
    }
}
