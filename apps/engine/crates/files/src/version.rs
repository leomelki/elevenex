use base::{Error, Result};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use sha2::{Digest as _, Sha256};
use std::{fmt, fs::Metadata, str::FromStr};

/// SHA-256 of a file's contents. Two equal digests mean equal files.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Digest([u8; 32]);

impl Digest {
    pub fn of(bytes: &[u8]) -> Self {
        Self(Sha256::digest(bytes).into())
    }
    pub(crate) fn finish(hash: Sha256) -> Self {
        Self(hash.finalize().into())
    }
}
impl fmt::Display for Digest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.iter().try_for_each(|byte| write!(f, "{byte:02x}"))
    }
}
impl fmt::Debug for Digest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}
impl FromStr for Digest {
    type Err = Error;
    fn from_str(text: &str) -> Result<Self> {
        let invalid = || Error::invalid("Invalid content digest.");
        let canonical =
            text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        if !canonical {
            return Err(invalid());
        }
        let mut raw = [0u8; 32];
        for (at, byte) in raw.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&text[at * 2..at * 2 + 2], 16).map_err(|_| invalid())?;
        }
        Ok(Self(raw))
    }
}
impl Serialize for Digest {
    fn serialize<S: Serializer>(&self, ser: S) -> Result<S::Ok, S::Error> {
        ser.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for Digest {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        let text = <std::borrow::Cow<'de, str>>::deserialize(de)?;
        text.parse().map_err(serde::de::Error::custom)
    }
}

/// A cheap mark of one state of a file: its size, when it was last written and,
/// where the system tells, which file it is.
///
/// Different marks prove a change. Equal marks make one very unlikely, but a
/// program can restore an old time after writing the same number of bytes. Use
/// a [`Digest`] where that would lose someone's work.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct Version(String);

impl Version {
    pub(crate) fn of(metadata: &Metadata) -> Self {
        #[cfg(unix)]
        let (time, file) = {
            use std::os::unix::fs::MetadataExt;
            // Not the change time: our own rename moves it.
            let time =
                i128::from(metadata.mtime()) * 1_000_000_000 + i128::from(metadata.mtime_nsec());
            (time, metadata.ino())
        };
        #[cfg(windows)]
        let (time, file) = {
            use std::os::windows::fs::MetadataExt;
            // Not the creation time: NTFS hands it on to a file that replaces another.
            (i128::from(metadata.last_write_time()), 0u64)
        };
        Self(format!("{:x}-{time:x}-{file:x}", metadata.len()))
    }
    /// From a client that was given one earlier.
    pub fn parse(text: &str) -> Result<Self> {
        let plain = |b: u8| b.is_ascii_hexdigit() || b == b'-';
        if text.is_empty() || text.len() > 80 || !text.bytes().all(plain) {
            return Err(Error::invalid("Invalid file version."));
        }
        Ok(Self(text.to_owned()))
    }
    pub fn as_str(&self) -> &str {
        &self.0
    }
}
