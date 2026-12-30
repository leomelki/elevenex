//! The engine's database.
//!
//! One thread owns the only write connection, so writers never meet
//! `SQLITE_BUSY` and writes queued together share a commit. Reads run on a
//! small pool and see the last committed state.

mod fault;
mod migrate;
mod pool;
mod settings;
mod writer;

pub use fault::{Fault, Outcome};
pub use rusqlite::{self, Connection, OptionalExtension, Row, Transaction, named_params, params};
pub use settings::Setting;

use base::{Context, Kind, Result};
use std::{path::Path, sync::Arc};

/// Cheap to clone. The file closes when the last clone is dropped.
#[derive(Clone)]
pub struct Store {
    writer: writer::Writer,
    readers: Arc<pool::Readers>,
}

impl Store {
    /// Open or create the database and bring its schema up to date.
    pub async fn open(path: &Path) -> Result<Self> {
        let file = path.to_owned();
        let connection = tokio::task::spawn_blocking(move || -> Result<Connection> {
            if let Some(parent) = file.parent() {
                std::fs::create_dir_all(parent)
                    .context(Kind::Internal, "The data directory could not be created.")?;
            }
            let mut connection = Connection::open(&file)
                .context(Kind::Internal, "The Elevenex database could not be opened.")?;
            configure(&connection)
                .context(Kind::Internal, "The Elevenex database could not be opened.")?;
            migrate::run(&mut connection)?;
            Ok(connection)
        })
        .await
        .context(Kind::Internal, "The Elevenex database could not be opened.")??;
        Ok(Self {
            writer: writer::Writer::start(connection)?,
            readers: Arc::new(pool::Readers::new(path.to_owned())),
        })
    }

    /// Run `work` against committed state. Several statements see one snapshot.
    pub async fn read<T, F>(&self, work: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> Outcome<T> + Send + 'static,
    {
        self.readers.run(work).await
    }

    /// Run `work` atomically. It is committed when this returns `Ok`, and has
    /// left no trace when this returns `Err`.
    ///
    /// Once called, the write happens even if the caller stops waiting. Do not
    /// read or write the store from inside `work`, and keep it short: every
    /// other writer waits for it.
    pub async fn write<T, F>(&self, work: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&Transaction<'_>) -> Outcome<T> + Send + 'static,
    {
        self.writer.run(work).await
    }

    /// Finish queued writes and fold the log into the main file.
    pub async fn close(&self) {
        self.writer.close().await;
    }
}

fn configure(connection: &Connection) -> rusqlite::Result<()> {
    // NORMAL never corrupts a WAL database. A power cut may lose the last
    // moments; an engine crash loses nothing.
    connection.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -2048;
         PRAGMA journal_size_limit = 4194304;",
    )?;
    connection.set_prepared_statement_cache_capacity(128);
    Ok(())
}

#[cfg(test)]
mod tests;
