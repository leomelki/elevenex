use super::*;
use serde_cbor_2::Value::{Bytes, Integer, Map, Text};
use std::collections::BTreeMap;

fn get(origin: &str, rp: &str) -> Result<Request> {
    Request::parse(json!({"operation":"get","origin":origin,"options":{"rpId":rp,"challenge":"AQID","extensions":{}}}).to_string().as_bytes())
}

#[test]
fn rejects_unrelated_or_public_suffix_domains_before_discovery() {
    for (origin, rp) in [
        ("https://foo.github.io", "github.io"),
        ("https://login.co.uk", "co.uk"),
        ("https://evil-example.com", "example.com"),
        ("https://example.com", "com"),
        ("https://example.com:443", "example.com"),
        ("http://example.com", "example.com"),
        ("https://example.com/path", "example.com"),
        ("https://127.0.0.1", "127.0.0.1"),
    ] {
        assert!(matches!(get(origin, rp), Err(Error::Security)));
    }
}

#[test]
fn discoverable_response_binds_the_original_challenge_and_user() {
    let request = get("https://login.example.com:8443", "example.com").unwrap();
    assert_eq!(request.client_data,br#"{"type":"webauthn.get","challenge":"AQID","origin":"https://login.example.com:8443","crossOrigin":false}"#);
    let mut auth = request.rp_hash.to_vec();
    auth.extend([5, 0, 0, 0, 1]);
    let response = |auth: Vec<u8>| {
        serde_cbor_2::to_vec(&Map(BTreeMap::from([
            (
                Integer(1),
                Map(BTreeMap::from([(Text("id".into()), Bytes(vec![4]))])),
            ),
            (Integer(2), Bytes(auth)),
            (Integer(3), Bytes(vec![9])),
            (
                Integer(4),
                Map(BTreeMap::from([(Text("id".into()), Bytes(vec![11]))])),
            ),
        ])))
        .unwrap()
    };
    let result = request.response(&response(auth.clone())).unwrap();
    assert_eq!(result["response"]["userHandle"], "Cw");
    assert_eq!(result["rawId"], "BA");
    auth[32] = 1;
    assert!(request.response(&response(auth.clone())).is_err());
    auth[32] = 5;
    auth[0] ^= 1;
    assert!(request.response(&response(auth)).is_err());
}

#[test]
fn registration_requires_a_roaming_credential_and_preserves_exclusions() {
    let mut input = json!({"operation":"create","origin":"https://example.com","options":{
        "rp":{"id":"example.com","name":"Example"},"challenge":"AQID","user":{"id":"Aw","name":"Test","displayName":"Test"},
        "excludeCredentials":[{"type":"public-key","id":"BA","transports":["internal","hybrid"]}],
        "pubKeyCredParams":[{"alg":-7,"type":"public-key"}],"authenticatorSelection":{"residentKey":"required"},"extensions":{}}});
    let parse = |v: &Value| Request::parse(v.to_string().as_bytes());
    let request = parse(&input).unwrap();
    let Command::Create(ref command) = request.command else {
        panic!()
    };
    assert_eq!(command.exclude_list[0].id, [4]);
    assert!(command.options.as_ref().unwrap()["rk"]);
    let mut auth = request.rp_hash.to_vec();
    auth.extend([0x45, 0, 0, 0, 1]);
    auth.extend([8; 16]);
    auth.extend([0, 1, 7]);
    auth.extend(
        serde_cbor_2::to_vec(&Map(BTreeMap::from([
            (Integer(1), Integer(2)),
            (Integer(3), Integer(-7)),
            (Integer(-1), Integer(1)),
            (Integer(-2), Bytes(vec![3; 32])),
            (Integer(-3), Bytes(vec![4; 32])),
        ])))
        .unwrap(),
    );
    let raw = serde_cbor_2::to_vec(&Map(BTreeMap::from([(Integer(2), Bytes(auth))]))).unwrap();
    let credential = request.response(&raw).unwrap();
    assert_eq!(credential["rawId"], "Bw");
    assert_eq!(credential["response"]["publicKeyAlgorithm"], -7);
    input["options"]["authenticatorSelection"]["authenticatorAttachment"] = json!("platform");
    assert!(parse(&input).is_err());
    input["options"]["authenticatorSelection"] = json!({});
    input["options"]["extensions"]["remoteDesktopClientOverride"] =
        json!({"origin":"https://example.org"});
    assert!(parse(&input).is_err());
}

#[test]
fn handshake_waits_never_request_user_verification() {
    let phone = Phone::new(|_| panic!("unexpected approval prompt during pairing"));
    phone.cable_status_update(CableState::ConnectingToTunnelServer);
    assert_eq!(
        phone.connection_error(WebauthnCError::Internal),
        Error::Relay
    );
    for _ in 0..2 {
        phone.cable_status_update(CableState::Handshaking);
        phone.cable_status_update(CableState::WaitingForAuthenticatorResponse);
    }
    assert_eq!(
        phone.connection_error(WebauthnCError::Closed),
        Error::Handshake
    );
    assert_eq!(
        phone.connection_error(WebauthnCError::PermissionDenied),
        Error::Bluetooth
    );
}
