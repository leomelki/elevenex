use crate::{
    Error, Result,
    request::{Command, Request},
};
use base64::prelude::{BASE64_URL_SAFE_NO_PAD as B64, Engine};
use serde_cbor_2::Value::{self as Cbor, Bytes, Integer, Map, Text};
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn bytes(value: Option<&Cbor>) -> Result<&[u8]> {
    match value {
        Some(Bytes(data)) if !data.is_empty() => Ok(data),
        _ => Err(Error::Security),
    }
}

fn id_in(value: Option<&Cbor>) -> Result<&[u8]> {
    let Some(Map(map)) = value else {
        return Err(Error::Security);
    };
    bytes(map.get(&Text("id".into())))
}

// Supply only public coordinates to the desktop's native SPKI encoder.
fn public_key(key: &BTreeMap<Cbor, Cbor>, alg: i128) -> Result<Value> {
    let coordinate = |n| {
        bytes(key.get(&Integer(n))).and_then(|b| {
            if b.len() == 32 {
                Ok(B64.encode(b))
            } else {
                Err(Error::Security)
            }
        })
    };
    match (alg, key.get(&Integer(1)), key.get(&Integer(-1))) {
        (-7, Some(Integer(2)), Some(Integer(1))) => {
            Ok(json!({"kty":"EC","crv":"P-256","x":coordinate(-2)?,"y":coordinate(-3)?}))
        }
        (-8, Some(Integer(1)), Some(Integer(6))) => {
            Ok(json!({"kty":"OKP","crv":"Ed25519","x":coordinate(-2)?}))
        }
        (-257, Some(Integer(3)), Some(Bytes(n))) if (256..=1024).contains(&n.len()) => {
            Ok(json!({"kty":"RSA","n":B64.encode(n),"e":B64.encode(bytes(key.get(&Integer(-2)))?)}))
        }
        _ => Err(Error::Security),
    }
}

impl Request {
    pub fn response(&self, raw: &[u8]) -> Result<Value> {
        if raw.len() > 65536 {
            return Err(Error::Security);
        }
        let Map(fields) = serde_cbor_2::from_slice(raw).map_err(|_| Error::Security)? else {
            return Err(Error::Security);
        };
        let auth = bytes(fields.get(&Integer(2)))?;
        // Never accept another RP or an assertion without presence and verification.
        if auth.len() < 37 || auth[..32] != self.rp_hash || auth[32] & 5 != 5 {
            return Err(Error::Security);
        }
        let client = B64.encode(&self.client_data);
        let (id, response) = match &self.command {
            Command::Get(cmd) => {
                let allowed = &cmd.allow_list;
                let id = match fields.get(&Integer(1)) {
                    None if allowed.len() == 1 => &allowed[0].id[..],
                    value => id_in(value)?,
                };
                if !allowed.is_empty() && !allowed.iter().any(|key| key.id == id) {
                    return Err(Error::Security);
                }
                let user = match fields.get(&Integer(4)) {
                    None if !allowed.is_empty() => None,
                    value => {
                        let user = id_in(value)?;
                        if user.len() > 64 {
                            return Err(Error::Security);
                        }
                        Some(B64.encode(user))
                    }
                };
                let signature = bytes(fields.get(&Integer(3)))?;
                (
                    id,
                    json!({"clientDataJSON":client,"authenticatorData":B64.encode(auth),"signature":B64.encode(signature),"userHandle":user}),
                )
            }
            Command::Create(cmd) => {
                if auth.len() < 56 || auth[32] & 0x40 == 0 {
                    return Err(Error::Security);
                }
                let len = u16::from_be_bytes([auth[53], auth[54]]) as usize;
                if !(1..=1023).contains(&len) || 55 + len >= auth.len() {
                    return Err(Error::Security);
                }
                let id = &auth[55..55 + len];
                if cmd.exclude_list.iter().any(|key| key.id == id) {
                    return Err(Error::Excluded);
                }
                let mut stream =
                    serde_cbor_2::Deserializer::from_slice(&auth[55 + len..]).into_iter::<Cbor>();
                let Some(Ok(Map(key))) = stream.next() else {
                    return Err(Error::Security);
                };
                let Some(Integer(alg)) = key.get(&Integer(3)) else {
                    return Err(Error::Security);
                };
                if !cmd
                    .pub_key_cred_params
                    .iter()
                    .any(|p| i128::from(p.alg) == *alg)
                {
                    return Err(Error::Security);
                }
                // No identifying attestation, even if a phone returned a certificate.
                let mut data = auth.to_vec();
                data[37..53].fill(0);
                let object = Map(BTreeMap::from([
                    (Text("fmt".into()), Text("none".into())),
                    (Text("attStmt".into()), Map(BTreeMap::new())),
                    (Text("authData".into()), Bytes(data.clone())),
                ]));
                let attestation = serde_cbor_2::to_vec(&object).map_err(|_| Error::Security)?;
                (
                    id,
                    json!({"clientDataJSON":client,"attestationObject":B64.encode(attestation),
                    "authenticatorData":B64.encode(data),"publicKeyAlgorithm":*alg as i64,"jwk":public_key(&key,*alg)?,"transports":["hybrid"]}),
                )
            }
        };
        let id = B64.encode(id);
        Ok(
            json!({"type":"public-key","id":id,"rawId":id,"authenticatorAttachment":"cross-platform","response":response,"clientExtensionResults":{}}),
        )
    }
}
