//! Who a device is, and which devices belong together.
//!
//! A device is its certificate: its id is the SHA-256 of all of it, and both ends
//! of a connection demand exactly that one. The first device of an account is its
//! root. It signs the next, that one may sign another, and everybody checks the
//! whole chain, so the service that keeps the list cannot add a device.
//!
//! `apps/desktop/src/connect/identity.ts` is the same for desktops.

use base::{Error, Result};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD as URL},
};
use ring::{
    rand::SystemRandom,
    signature::{
        ECDSA_P256_SHA256_ASN1, ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, KeyPair,
        UnparsedPublicKey,
    },
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Before the 64 bytes of a point on P-256 in every certificate: the kind of key,
/// and that the point is not compressed.
const POINT: [u8; 27] = [
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
    0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04,
];
const LEVELS: usize = 64;

fn invalid(what: &'static str) -> Error {
    Error::invalid(what)
}

pub fn is_id(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
/// 32 random bytes as the service writes them.
pub fn is_opaque(text: &str) -> bool {
    text.len() == 43 && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
pub fn is_account(text: &str) -> bool {
    let number = ["github:", "google:"].iter().find_map(|prefix| text.strip_prefix(prefix));
    number.is_some_and(|n| (1..=120).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()))
}
pub fn random() -> [u8; 32] {
    Sha256::digest(base::hex_token(32)).into()
}
pub fn encode(bytes: &[u8]) -> String {
    URL.encode(bytes)
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// What people compare: the beginning of a hash, `0123-4567-89AB-CDEF`.
pub fn comparison(hash: &str) -> String {
    let start = hash.get(..16).unwrap_or_default().to_uppercase();
    let parts: Vec<&str> =
        (0..start.len()).step_by(4).filter_map(|at| start.get(at..at + 4)).collect();
    parts.join("-")
}

/// A certificate, as it is or as text.
#[derive(Clone, PartialEq, Eq)]
pub struct Certificate(pub Vec<u8>);

impl Certificate {
    pub fn read(pem: &str) -> Result<Self> {
        let bad = || invalid("A device has no valid certificate.");
        let body = pem.trim().strip_prefix("-----BEGIN CERTIFICATE-----").ok_or_else(bad)?;
        let body = body.strip_suffix("-----END CERTIFICATE-----").ok_or_else(bad)?;
        let body: String = body.split_whitespace().collect();
        let certificate = Self(STANDARD.decode(body).map_err(|_| bad())?);
        certificate.point()?;
        Ok(certificate)
    }
    pub fn text(&self) -> String {
        let body = STANDARD.encode(&self.0);
        let lines: Vec<&str> = (0..body.len())
            .step_by(64)
            .filter_map(|at| body.get(at..body.len().min(at + 64)))
            .collect();
        format!("-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----\n", lines.join("\n"))
    }
    pub fn id(&self) -> String {
        hex(&Sha256::digest(&self.0))
    }
    /// The public key with its description, and the point alone. Nothing else in
    /// a certificate matters: all of it is pinned.
    fn key(&self) -> Result<(&[u8], &[u8])> {
        let bad = || invalid("A device has no valid certificate.");
        let mut found =
            self.0.windows(POINT.len()).enumerate().filter(|(_, bytes)| *bytes == POINT);
        // Two keys could be read in two ways.
        let (Some((at, _)), None) = (found.next(), found.next()) else { return Err(bad()) };
        let end = at + POINT.len() + 64;
        let key = self.0.get(at..end).ok_or_else(bad)?;
        Ok((key, &key[POINT.len() - 1..]))
    }
    pub fn public_key(&self) -> Result<&[u8]> {
        Ok(self.key()?.0)
    }
    fn point(&self) -> Result<&[u8]> {
        Ok(self.key()?.1)
    }
    fn has_signed(&self, statement: &str, signature: &[u8]) -> Result<()> {
        UnparsedPublicKey::new(&ECDSA_P256_SHA256_ASN1, self.point()?)
            .verify(statement.as_bytes(), signature)
            .map_err(|_| invalid("A device was not approved by the others."))
    }
}

#[derive(Clone)]
pub struct Identity {
    pub certificate: Certificate,
    /// PKCS #8. Never printed.
    key: Vec<u8>,
}

#[derive(Serialize, Deserialize)]
struct Saved {
    id: String,
    cert: String,
    key: String,
}

impl Serialize for Identity {
    fn serialize<S: serde::Serializer>(&self, to: S) -> Result<S::Ok, S::Error> {
        let saved =
            Saved { id: self.id(), cert: self.certificate.text(), key: STANDARD.encode(&self.key) };
        saved.serialize(to)
    }
}
impl<'de> Deserialize<'de> for Identity {
    fn deserialize<D: serde::Deserializer<'de>>(from: D) -> Result<Self, D::Error> {
        let bad = |_| serde::de::Error::custom("not an identity");
        let saved = Saved::deserialize(from)?;
        let certificate = Certificate::read(&saved.cert).map_err(bad)?;
        let key = STANDARD.decode(saved.key).map_err(|_| serde::de::Error::custom("not a key"))?;
        let identity = Self { certificate, key };
        let whole = identity.id() == saved.id
            && identity.pair().is_ok_and(|pair| {
                identity.certificate.point().is_ok_and(|point| point == pair.public_key().as_ref())
            });
        whole.then_some(identity).ok_or_else(|| serde::de::Error::custom("not an identity"))
    }
}

/// DER: a kind, a length and a body.
fn der(kind: u8, parts: &[&[u8]]) -> Vec<u8> {
    let body = parts.concat();
    let length = body.len();
    let mut whole = match length {
        0..128 => vec![kind, length as u8],
        128..256 => vec![kind, 0x81, length as u8],
        _ => vec![kind, 0x82, (length >> 8) as u8, length as u8],
    };
    whole.extend(body);
    whole
}

impl Identity {
    /// TLS wants a certificate around a key. This one says nothing: it signs
    /// itself, its name means nothing and it never expires.
    pub fn new() -> Result<Self> {
        let failed = || Error::internal("This machine could not make an identity.");
        let random_source = SystemRandom::new();
        let key = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &random_source);
        let key = key.map_err(|_| failed())?.as_ref().to_vec();
        let mut identity = Self { certificate: Certificate(Vec::new()), key };
        let pair = identity.pair()?;

        const SEQUENCE: u8 = 0x30;
        let name = der(
            SEQUENCE,
            &[&der(0x31, &[&der(SEQUENCE, &[&[6, 3, 0x55, 4, 3], &der(0x0c, &[b"11x"])])])],
        );
        let algorithm = der(SEQUENCE, &[&[6, 8, 0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 2]]);
        let serial = [&[1u8][..], &random()[..16]].concat();
        let years =
            der(SEQUENCE, &[&der(0x17, &[b"200101000000Z"]), &der(0x18, &[b"20991231235959Z"])]);
        let public = [&POINT[..POINT.len() - 1], pair.public_key().as_ref()].concat();
        let content =
            der(SEQUENCE, &[&der(2, &[&serial]), &algorithm, &name, &years, &name, &public]);
        let signature = identity.sign(&content)?;
        let whole = der(SEQUENCE, &[&content, &algorithm, &der(3, &[&[0], &signature])]);
        identity.certificate = Certificate(whole);
        Ok(identity)
    }

    pub fn id(&self) -> String {
        self.certificate.id()
    }
    pub fn key(&self) -> &[u8] {
        &self.key
    }
    fn pair(&self) -> Result<EcdsaKeyPair> {
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &self.key, &SystemRandom::new())
            .map_err(|_| invalid("The identity of this machine is damaged."))
    }
    fn sign(&self, bytes: &[u8]) -> Result<Vec<u8>> {
        let signature = self.pair()?.sign(&SystemRandom::new(), bytes);
        signature
            .map(|signature| signature.as_ref().to_vec())
            .map_err(|_| Error::internal("Signing failed."))
    }

    /// Proof that this device wants something done to another one.
    pub fn management(&self, account: &str, what: Management, id: &str) -> Result<Signed> {
        let payload =
            serde_json::to_string(&("elevenex.connect.manage.v1", account, self.id(), what, id))?;
        Ok(Signed {
            cert: self.certificate.text(),
            signature: encode(&self.sign(payload.as_bytes())?),
        })
    }
    /// Proof that this machine wants to be reached, for one watch of the service.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub fn hosting(
        &self,
        account: &str,
        nonce: &str,
        sequence: u32,
        host: Option<&str>,
    ) -> Result<Signed> {
        let payload = serde_json::to_string(&(
            "elevenex.connect.host.v1",
            account,
            self.id(),
            nonce,
            sequence,
            host,
        ))?;
        Ok(Signed {
            cert: self.certificate.text(),
            signature: encode(&self.sign(payload.as_bytes())?),
        })
    }
    /// The chain that makes `target` a device of the account.
    pub fn approve(
        &self,
        account: &str,
        root: &str,
        own: Option<&str>,
        target: &str,
    ) -> Result<String> {
        let mut levels = levels(own)?;
        let signature = encode(&self.sign(statement(account, root, target)?.as_bytes())?);
        levels.push(Signed { cert: self.certificate.text(), signature });
        if levels.len() > LEVELS {
            return Err(invalid("This device is too far from the first one to approve another."));
        }
        Ok(encode(&serde_json::to_vec(&levels)?))
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Management {
    Approve,
    Revoke,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Signed {
    pub cert: String,
    pub signature: String,
}

fn statement(account: &str, root: &str, target: &str) -> Result<String> {
    Ok(serde_json::to_string(&("elevenex.connect.grant.v1", account, root, target))?)
}

/// What the person compares before approving `target`.
pub fn pairing_code(account: &str, root: &str, target: &str) -> Result<String> {
    Ok(comparison(&hex(&Sha256::digest(statement(account, root, target)?))))
}

fn levels(grant: Option<&str>) -> Result<Vec<Signed>> {
    let Some(grant) = grant else { return Ok(Vec::new()) };
    let bad = || invalid("The approval of a device is damaged.");
    let text = Some(grant).filter(|grant| grant.len() <= 64 * 1024);
    let bytes = text.and_then(|text| URL.decode(text).ok()).ok_or_else(bad)?;
    let levels: Vec<Signed> = serde_json::from_slice(&bytes).map_err(|_| bad())?;
    let fits =
        (1..=LEVELS).contains(&levels.len()) && levels.iter().all(|level| level.cert.len() <= 1024);
    fits.then_some(levels).ok_or_else(bad)
}

/// The root that `id` belongs to. Each level of the chain has to have signed the
/// next one, down to the device itself.
pub fn root_of(account: &str, id: &str, grant: Option<&str>) -> Result<String> {
    let levels = levels(grant)?;
    let signers =
        levels.iter().map(|level| Certificate::read(&level.cert)).collect::<Result<Vec<_>>>()?;
    let root = signers.first().map_or_else(|| id.to_owned(), Certificate::id);
    for (at, (signer, level)) in signers.iter().zip(&levels).enumerate() {
        let target = signers.get(at + 1).map_or_else(|| id.to_owned(), Certificate::id);
        let signature = URL
            .decode(&level.signature)
            .map_err(|_| invalid("The approval of a device is damaged."))?;
        signer.has_signed(&statement(account, &root, &target)?, &signature)?;
    }
    Ok(root)
}
