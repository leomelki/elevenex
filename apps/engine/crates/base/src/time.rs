use serde::{Serialize, Serializer};
use std::time::{SystemTime, UNIX_EPOCH};

/// UTC milliseconds since 1970. Stored as an integer, sent as an ISO string
/// (`2026-01-31T09:30:00.000Z`), so ordering in SQL and in JavaScript agree.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Millis(pub i64);

impl Millis {
    pub fn now() -> Self {
        let elapsed = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
        Self(i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX))
    }
    /// Parse any RFC 3339 timestamp an agent writes.
    pub fn parse(text: &str) -> Option<Self> {
        text.parse::<jiff::Timestamp>().ok().map(|at| Self(at.as_millisecond()))
    }
    pub fn iso(self) -> String {
        let at = jiff::Timestamp::from_millisecond(self.0).unwrap_or(jiff::Timestamp::UNIX_EPOCH);
        format!("{at:.3}")
    }
    pub fn seconds(self) -> i64 {
        self.0.div_euclid(1000)
    }
}

impl Serialize for Millis {
    fn serialize<S: Serializer>(&self, ser: S) -> Result<S::Ok, S::Error> {
        ser.serialize_str(&self.iso())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_javascript_iso_strings() {
        assert_eq!(Millis(0).iso(), "1970-01-01T00:00:00.000Z");
        assert_eq!(Millis(1_769_851_800_120).iso(), "2026-01-31T09:30:00.120Z");
        assert_eq!(Millis::parse("2026-01-31T10:30:00.12+01:00"), Some(Millis(1_769_851_800_120)));
        assert_eq!(Millis::parse("yesterday"), None);
    }
}
