use crate::{Outcome, Store};
use base::{Error, Millis, Result};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::value::RawValue;

/// A preference with the revision an editor must present to replace it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Setting<T> {
    pub value: T,
    /// Zero when the setting has never been saved.
    pub revision: i64,
}

impl Store {
    pub async fn setting<T>(&self, key: &'static str) -> Result<Setting<T>>
    where
        T: serde::de::DeserializeOwned + Default + Send + 'static,
    {
        self.read(move |db| Setting::load(db, key)).await
    }
}

impl<T: serde::de::DeserializeOwned + Default> Setting<T> {
    /// A value this version cannot read counts as unset rather than as fatal.
    pub fn load(db: &Connection, key: &str) -> Outcome<Self> {
        let row: Option<(String, i64)> = db
            .prepare_cached("SELECT value, revision FROM setting WHERE key = ?1")?
            .query_row([key], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()?;
        Ok(match row {
            Some((text, revision)) => Self {
                value: serde_json::from_str(&text).unwrap_or_else(|error| {
                    tracing::warn!(key, %error, "ignoring an unreadable setting");
                    T::default()
                }),
                revision,
            },
            None => Self { value: T::default(), revision: 0 },
        })
    }
}

impl<T: serde::Serialize> Setting<T> {
    /// Save, and return the new revision. With `expected`, refuse to overwrite
    /// an edit the caller has not seen.
    pub fn save(db: &Transaction<'_>, key: &str, value: &T, expected: Option<i64>) -> Outcome<i64> {
        let json: Box<RawValue> = serde_json::value::to_raw_value(value)?;
        let current: i64 = db
            .prepare_cached("SELECT revision FROM setting WHERE key = ?1")?
            .query_row([key], |row| row.get(0))
            .optional()?
            .unwrap_or(0);
        if expected.is_some_and(|expected| expected != current) {
            return Err(Error::conflict("These settings changed. Review them and try again.")
                .code("stale-settings")
                .into());
        }
        db.prepare_cached(
            "INSERT INTO setting (key, value, revision, updated_at) VALUES (?1, ?2, 1, ?3)
             ON CONFLICT (key) DO UPDATE SET
               value = excluded.value, revision = revision + 1, updated_at = excluded.updated_at",
        )?
        .execute(params![key, json.get(), Millis::now().0])?;
        Ok(current + 1)
    }
}
