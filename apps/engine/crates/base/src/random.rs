/// Lowercase hex from the operating system's generator, for bearer tokens.
///
/// # Panics
/// If the operating system cannot supply randomness. Continuing would mint
/// guessable credentials.
pub fn hex_token(bytes: usize) -> String {
    let mut raw = vec![0u8; bytes];
    fill(&mut raw);
    hex(&raw)
}

/// A random (version 4) UUID.
pub fn uuid() -> String {
    let mut raw = [0u8; 16];
    fill(&mut raw);
    raw[6] = (raw[6] & 0x0f) | 0x40;
    raw[8] = (raw[8] & 0x3f) | 0x80;
    let text = hex(&raw);
    format!("{}-{}-{}-{}-{}", &text[..8], &text[8..12], &text[12..16], &text[16..20], &text[20..])
}

fn fill(raw: &mut [u8]) {
    if let Err(error) = getrandom::fill(raw) {
        panic!("the operating system could not supply randomness: {error}");
    }
}

pub(crate) fn hex(raw: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    raw.iter().flat_map(|b| [b >> 4, b & 15]).map(|n| DIGITS[usize::from(n)] as char).collect()
}

#[cfg(test)]
mod tests {
    #[test]
    fn uuid_is_version_four() {
        let id = super::uuid();
        assert_eq!(id.len(), 36);
        assert_eq!(&id[14..15], "4");
        assert!(matches!(&id[19..20], "8" | "9" | "a" | "b"));
        assert_ne!(id, super::uuid());
    }
}
