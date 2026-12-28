use sha2::{Digest, Sha256};

/// The kept part of a string and whether anything was cut.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Clipped<'a> {
    pub text: &'a str,
    pub cut: bool,
}

/// Keep at most `bytes` bytes without splitting a character.
pub fn clip(text: &str, bytes: usize) -> Clipped<'_> {
    if text.len() <= bytes {
        return Clipped { text, cut: false };
    }
    Clipped { text: &text[..text.floor_char_boundary(bytes)], cut: true }
}

/// Length as JavaScript counts it. Offsets shared with clients use this unit.
pub fn utf16_len(text: &str) -> usize {
    if text.is_ascii() { text.len() } else { text.chars().map(char::len_utf16).sum() }
}

/// Keep at most `units` UTF-16 code units without splitting a character.
pub fn clip_utf16(text: &str, units: usize) -> Clipped<'_> {
    if text.len() <= units {
        return Clipped { text, cut: false };
    }
    let mut used = 0;
    for (at, c) in text.char_indices() {
        used += c.len_utf16();
        if used > units {
            return Clipped { text: &text[..at], cut: true };
        }
    }
    Clipped { text, cut: false }
}

/// Lowercase SHA-256 over length-prefixed parts, so `["ab","c"] != ["a","bc"]`.
pub fn digest_hex<'a>(parts: impl IntoIterator<Item = &'a [u8]>) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part);
    }
    crate::random::hex(&hash.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clips_on_character_boundaries() {
        assert_eq!(clip("héllo", 2), Clipped { text: "h", cut: true });
        assert_eq!(clip("hé", 3), Clipped { text: "hé", cut: false });
        // An astral character is two units and must not be halved.
        assert_eq!(clip_utf16("a😀b", 2), Clipped { text: "a", cut: true });
        assert_eq!(clip_utf16("a😀b", 3), Clipped { text: "a😀", cut: true });
        assert_eq!(clip_utf16("a😀b", 4), Clipped { text: "a😀b", cut: false });
        assert_eq!(utf16_len("a😀b"), 4);
    }

    #[test]
    fn digest_separates_parts() {
        assert_ne!(digest_hex([b"ab".as_slice(), b"c"]), digest_hex([b"a".as_slice(), b"bc"]));
    }
}
