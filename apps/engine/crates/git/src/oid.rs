use base::{Error, Result};
use serde::{Serialize, Serializer};
use std::{fmt, str::FromStr};

/// The name of a commit, tree or blob, in either of Git's hash formats.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Oid {
    bytes: [u8; 32],
    /// 20 for SHA-1, 32 for SHA-256.
    len: u8,
}

impl Oid {
    /// Only a full name is accepted. Abbreviations can become ambiguous later.
    pub fn from_hex(hex: &[u8]) -> Option<Self> {
        if hex.len() != 40 && hex.len() != 64 {
            return None;
        }
        let digit = |byte: u8| match byte {
            b'0'..=b'9' => Some(byte - b'0'),
            b'a'..=b'f' => Some(byte - b'a' + 10),
            _ => None,
        };
        let mut bytes = [0; 32];
        for (byte, pair) in bytes.iter_mut().zip(hex.as_chunks::<2>().0) {
            *byte = digit(pair[0])? << 4 | digit(pair[1])?;
        }
        Some(Self { bytes, len: (hex.len() / 2) as u8 })
    }

    /// As Git stores it inside other objects.
    pub(crate) fn from_bytes(raw: &[u8]) -> Option<Self> {
        let mut bytes = [0; 32];
        let len = u8::try_from(raw.len()).ok().filter(|len| matches!(len, 20 | 32))?;
        bytes[..raw.len()].copy_from_slice(raw);
        Some(Self { bytes, len })
    }

    pub(crate) fn bytes(&self) -> &[u8] {
        &self.bytes[..usize::from(self.len)]
    }

    /// Git writes an all-zero name where there is no object.
    pub fn is_zero(&self) -> bool {
        self.bytes == [0; 32]
    }

    /// The empty tree in the same hash format. Git knows it without storing it.
    pub fn empty_tree(self) -> Self {
        Self::empty_tree_in(self.len == 32)
    }
    pub(crate) fn empty_tree_in(sha256: bool) -> Self {
        let hex: &[u8] = if sha256 {
            b"6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321"
        } else {
            b"4b825dc642cb6eb9a060e54bf8d69288fbee4904"
        };
        Self::from_hex(hex).unwrap_or(Self { bytes: [0; 32], len: 20 })
    }

    /// Enough of the name for a person to recognise.
    pub fn short(&self) -> String {
        let mut text = self.to_string();
        text.truncate(8);
        text
    }
}

impl fmt::Display for Oid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.bytes().iter().try_for_each(|byte| write!(f, "{byte:02x}"))
    }
}
impl fmt::Debug for Oid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}
impl FromStr for Oid {
    type Err = Error;
    fn from_str(text: &str) -> Result<Self> {
        Self::from_hex(text.as_bytes()).ok_or_else(|| Error::invalid("Invalid commit id."))
    }
}
impl Serialize for Oid {
    fn serialize<S: Serializer>(&self, ser: S) -> Result<S::Ok, S::Error> {
        ser.collect_str(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_full_lowercase_names() {
        let hex = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
        let oid: Oid = hex.parse().unwrap();
        assert_eq!(oid.to_string(), hex);
        assert_eq!(oid, oid.empty_tree());
        assert_eq!("ab".repeat(32).parse::<Oid>().unwrap().empty_tree().to_string().len(), 64);
        for bad in ["", "4b825dc", &hex.to_uppercase(), &format!("{hex}0")] {
            assert!(bad.parse::<Oid>().is_err(), "{bad:?}");
        }
    }
}
