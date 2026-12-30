//! Machine-wide preferences for running conversations.

use base::{Error, Result};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use store::{Connection, Outcome, Setting};

pub(crate) const KEY: &str = "session.preferences";
const HOURS: f64 = 168.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Preferences {
    /// A turn is stopped after this many hours. Zero means never.
    pub turn_limit_hours: f64,
}

impl Preferences {
    pub(crate) fn check(self) -> Result<()> {
        if (0.0..=HOURS).contains(&self.turn_limit_hours) {
            return Ok(());
        }
        Err(Error::invalid("Choose a limit of at most 168 hours."))
    }
}

/// Read when a turn starts, so a change applies from the next one.
pub(crate) fn turn_limit(db: &Connection) -> Outcome<Option<Duration>> {
    let hours = Setting::<Preferences>::load(db, KEY)?.value.turn_limit_hours;
    Ok((hours > 0.0 && hours <= HOURS).then(|| Duration::from_secs_f64(hours * 3600.0)))
}
