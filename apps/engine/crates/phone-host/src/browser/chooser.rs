use super::*;

const LIMIT: u64 = 32 * 1024 * 1024;

// Retain neither file metadata nor content while waiting for the browser.
pub(super) struct Receipt {
    kind: String,
    token: Option<String>,
}

impl Receipt {
    pub(super) fn validate(&self, v: &Value) -> Result<()> {
        keys(v, "id result")?;
        let result = &v["result"];
        keys(result, "kind token")?;
        let token = id(&result["token"])?;
        check(result["kind"] == self.kind && self.token.as_ref().is_none_or(|t| t == token))
    }
}

pub(super) fn origin(value: &Value) -> Result<()> {
    input::url(value)?;
    let (scheme, address) = text(value, 2048)?.split_once("://").ok_or(Invalid)?;
    check(!address.contains(['/', '?', '#']))?;
    let authority = address.parse::<http::uri::Authority>().map_err(|_| Invalid)?;
    let host = authority.host();
    if let Some(ip) = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')) {
        check(ip.parse::<std::net::Ipv6Addr>().is_ok())?;
    } else {
        check(
            host.bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"-._".contains(&c)),
        )?;
    }
    if let Some(port) = authority.port_u16() {
        check(
            port != if scheme == "https" { 443 } else { 80 } && address == format!("{host}:{port}"),
        )?;
    }
    Ok(())
}

pub(super) fn request(b: &Value) -> Result<Receipt> {
    id(&b["tabId"])?;
    id(&b["requestId"])?;
    positive(&b["generation"])?;
    origin(&b["origin"])?;
    let part = &b["part"];
    let kind = text(&part["kind"], 16)?;
    if kind == "check" {
        keys(b, "tabId generation requestId origin part")?;
        keys(part, "kind")?;
        return Ok(Receipt { kind: kind.into(), token: None });
    }
    keys(b, "tabId generation requestId origin part token")?;
    let token = id(&b["token"])?;
    match kind {
        "upload-start" => {
            keys(part, "kind files")?;
            let files = part["files"].as_array().ok_or(Invalid)?;
            check((1..=16).contains(&files.len()))?;
            let mut total = 0;
            for file in files {
                keys(file, "name size")?;
                let name = text(&file["name"], 200)?;
                check(!name.trim().is_empty() && !matches!(name, "." | ".."))?;
                check(!name.chars().any(|c| {
                    c.is_control()
                        || matches!(c,
                    '/' | '\\' | ':' | '\u{061c}' | '\u{200e}' | '\u{200f}' |
                    '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
                }))?;
                total += integer(&file["size"], 0, LIMIT)?;
            }
            check(total <= LIMIT)?;
        }
        "upload-chunk" => {
            keys(part, "kind index offset data")?;
            integer(&part["index"], 0, 15)?;
            let offset = integer(&part["offset"], 0, LIMIT)?;
            let bytes = base64_bytes(text(&part["data"], 65536)?, 48 * 1024)?;
            check(bytes > 0 && offset + bytes as u64 <= LIMIT)?;
        }
        "verify" | "upload-finish" => keys(part, "kind")?,
        _ => return Err(Invalid),
    }
    Ok(Receipt { kind: kind.into(), token: Some(token.into()) })
}
