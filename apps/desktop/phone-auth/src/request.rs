use crate::{Error, Result};
use base64::prelude::{BASE64_URL_SAFE_NO_PAD as B64, Engine};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use webauthn_authenticator_rs::{
    ctap2::commands::{GetAssertionRequest, MakeCredentialRequest},
    prelude::{CreationChallengeResponse, RequestChallengeResponse, Url},
    types::CableRequestType,
};

pub enum Command {
    Get(GetAssertionRequest),
    Create(MakeCredentialRequest),
}

pub struct Request {
    pub command: Command,
    pub client_data: Vec<u8>,
    pub rp_hash: [u8; 32],
}

// A phone is an authenticator, not a browser. Enforce the effective domain
// independently of the remote browser before starting Bluetooth discovery.
fn check_origin(origin: &str, rp: &str) -> Result<()> {
    let url = Url::parse(origin).map_err(|_| Error::Security)?;
    let host = url.domain().ok_or(Error::Security)?;
    if url.origin().ascii_serialization() != origin
        || !(url.scheme() == "https" || (url.scheme() == "http" && host == "localhost"))
        || !host
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'.' || c == b'-')
        || host.ends_with('.')
        || !(host == rp || host.strip_suffix(rp).is_some_and(|s| s.ends_with('.')))
        || (rp != "localhost" && psl::domain_str(rp).is_none())
        || rp.len() > 253
        || rp.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        })
    {
        return Err(Error::Security);
    }
    Ok(())
}

impl Request {
    pub fn kind(&self) -> CableRequestType {
        match self.command {
            Command::Create(_) => CableRequestType::DiscoverableMakeCredential,
            Command::Get(_) => CableRequestType::GetAssertion,
        }
    }

    pub fn parse(input: &[u8]) -> Result<Self> {
        let data: Value = serde_json::from_slice(input).map_err(|_| Error::Unsupported)?;
        let origin = data["origin"].as_str().ok_or(Error::Security)?;
        let create = match data["operation"].as_str() {
            Some("get") => false,
            Some("create") => true,
            _ => return Err(Error::Unsupported),
        };
        let mut options = data["options"].clone();
        let rp = if create {
            &options["rp"]["id"]
        } else {
            &options["rpId"]
        }
        .as_str()
        .ok_or(Error::Security)?;
        check_origin(origin, rp)?;
        let rp_hash = Sha256::digest(rp.as_bytes()).into();
        let challenge = options["challenge"].as_str().ok_or(Error::Unsupported)?;
        if challenge.is_empty() || B64.decode(challenge).is_err() {
            return Err(Error::Unsupported);
        }
        let ext = &options["extensions"];
        if !ext.is_object()
            || ext.get("remoteDesktopClientOverride").is_some()
            || ext.get("remoteClientDataJSON").is_some()
            || ext.get("payment").is_some()
            || ext["largeBlob"]["support"] == "required"
            || ext["enforceCredentialProtectionPolicy"] == true
            || options["authenticatorSelection"]["authenticatorAttachment"] == "platform"
            || options["attestation"] == "enterprise"
        {
            return Err(Error::Unsupported);
        }
        // Keep the WebAuthn limited-verification field order. The original origin
        // has no trailing slash, including when a non-default port is present.
        let operation = if create { "create" } else { "get" };
        let client_data = format!(
            r#"{{"type":"webauthn.{operation}","challenge":"{challenge}","origin":{},"crossOrigin":false}}"#, json!(origin)
        ).into_bytes();
        let client_data_hash = Sha256::digest(&client_data).to_vec();
        let fields = options.as_object_mut().ok_or(Error::Unsupported)?;
        // This provider only supports standard passkeys. Do not send extension
        // inputs or transport hints to the phone.
        for key in [
            "extensions",
            "hints",
            "attestationFormats",
            "attestation",
            "timeout",
        ] {
            fields.remove(key);
        }
        for key in ["allowCredentials", "excludeCredentials"] {
            if let Some(list) = fields.get_mut(key) {
                let list = list.as_array_mut().ok_or(Error::Unsupported)?;
                if list.len() > 128 {
                    return Err(Error::Unsupported);
                }
                for credential in list {
                    if credential["type"] != "public-key"
                        || credential["id"].as_str().is_none_or(str::is_empty)
                    {
                        return Err(Error::Unsupported);
                    }
                    credential
                        .as_object_mut()
                        .ok_or(Error::Unsupported)?
                        .remove("transports");
                }
            }
        }
        let command = if create {
            fields.remove("authenticatorSelection");
            let parsed: CreationChallengeResponse =
                serde_json::from_value(json!({"publicKey":options}))
                    .map_err(|_| Error::Unsupported)?;
            let mut opts = parsed.public_key;
            // Keep the site's order among algorithms the proxy can export to SPKI.
            opts.pub_key_cred_params
                .retain(|p| matches!(p.alg, -7 | -8 | -257));
            if !(1..=64).contains(&opts.user.id.len())
                || opts.pub_key_cred_params.is_empty()
                || opts
                    .pub_key_cred_params
                    .iter()
                    .any(|p| p.type_ != "public-key")
            {
                return Err(Error::Unsupported);
            }
            Command::Create(MakeCredentialRequest {
                rp: opts.rp,
                user: opts.user,
                pub_key_cred_params: opts.pub_key_cred_params,
                exclude_list: opts.exclude_credentials.unwrap_or_default(),
                client_data_hash,
                options: Some(BTreeMap::from([("rk".into(), true), ("uv".into(), true)])),
                pin_uv_auth_param: None,
                pin_uv_auth_proto: None,
                enterprise_attest: None,
            })
        } else {
            fields.entry("allowCredentials").or_insert(json!([]));
            fields
                .entry("userVerification")
                .or_insert(json!("preferred"));
            let parsed: RequestChallengeResponse =
                serde_json::from_value(json!({"publicKey":options}))
                    .map_err(|_| Error::Unsupported)?;
            Command::Get(GetAssertionRequest {
                rp_id: parsed.public_key.rp_id,
                allow_list: parsed.public_key.allow_credentials,
                client_data_hash,
                options: Some(BTreeMap::from([("uv".into(), true)])),
                pin_uv_auth_param: None,
                pin_uv_auth_proto: None,
            })
        };
        Ok(Self {
            command,
            client_data,
            rp_hash,
        })
    }
}
