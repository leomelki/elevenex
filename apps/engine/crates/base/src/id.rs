use serde::{Deserialize, Serialize};
use std::fmt;

/// Row ids are positive and stay within what JavaScript can represent exactly.
const MAX: i64 = (1 << 53) - 1;

macro_rules! id {
    ($($(#[$doc:meta])* $name:ident),+ $(,)?) => {$(
        $(#[$doc])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
        #[serde(transparent)]
        pub struct $name(i64);

        impl $name {
            /// `None` unless the value could be a row id.
            pub const fn new(value: i64) -> Option<Self> {
                if value > 0 && value <= MAX { Some(Self(value)) } else { None }
            }
            /// Wrap a value read from our own database.
            pub const fn from_row(value: i64) -> Self { Self(value) }
            pub const fn get(self) -> i64 { self.0 }
        }
        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { self.0.fmt(f) }
        }
        impl std::str::FromStr for $name {
            type Err = crate::Error;
            fn from_str(text: &str) -> crate::Result<Self> {
                // Reject `+1`, `01` and whitespace: one id has one spelling.
                let canonical = text.bytes().all(|b| b.is_ascii_digit()) && !text.starts_with('0');
                canonical.then(|| text.parse().ok()).flatten().and_then(Self::new)
                    .ok_or_else(|| crate::Error::invalid(concat!("Invalid ", stringify!($name), ".")))
            }
        }
        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: serde::Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
                let value = i64::deserialize(de)?;
                Self::new(value).ok_or_else(|| serde::de::Error::custom("id out of range"))
            }
        }
    )+};
}

id! {
    ProjectId,
    /// A repository linked to one project.
    RepoId,
    /// A unit of work with its own branch. Stable for the life of the task.
    TaskId,
    SessionId,
    /// A checkout in a repository's pool. Tasks borrow one; it is not identity.
    WorktreeId,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_only_canonical_ids() {
        assert_eq!("12".parse::<TaskId>().unwrap().get(), 12);
        for bad in ["", "0", "-1", "+1", "01", " 1", "1.0", "9007199254740992"] {
            assert!(bad.parse::<TaskId>().is_err(), "{bad:?}");
        }
        assert!(serde_json::from_str::<TaskId>("0").is_err());
    }
}
