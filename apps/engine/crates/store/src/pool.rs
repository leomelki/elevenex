use crate::{Fault, Outcome};
use base::{Context, Error, Kind, Result};
use rusqlite::{Connection, OpenFlags};
use std::{path::PathBuf, sync::Arc};
use tokio::sync::Semaphore;

/// Enough for the UI's parallel reads. SQLite reads take microseconds, so more
/// connections would only cost memory.
const READERS: usize = 4;

pub struct Readers {
    path: PathBuf,
    permits: Arc<Semaphore>,
    idle: parking_lot::Mutex<Vec<Connection>>,
}

impl Readers {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            permits: Arc::new(Semaphore::new(READERS)),
            idle: parking_lot::Mutex::default(),
        }
    }

    pub async fn run<T, F>(self: &Arc<Self>, work: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> Outcome<T> + Send + 'static,
    {
        let permit = self
            .permits
            .clone()
            .acquire_owned()
            .await
            .context(Kind::Unavailable, "The database is closed.")?;
        let readers = self.clone();
        tokio::task::spawn_blocking(move || {
            // Cancelling the caller cannot stop a query already on this thread.
            let _permit = permit;
            let idle = readers.idle.lock().pop();
            let connection = match idle {
                Some(connection) => connection,
                None => readers.open()?,
            };
            let outcome = snapshot(&connection, work);
            // A failed rollback leaves the connection unusable. Drop it instead.
            if connection.is_autocommit() {
                readers.idle.lock().push(connection);
            }
            outcome.map_err(Error::from)
        })
        .await
        .context(Kind::Internal, "The database read stopped unexpectedly.")?
    }

    fn open(&self) -> Result<Connection> {
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let connection = Connection::open_with_flags(&self.path, flags)
            .and_then(|connection| {
                connection.execute_batch(
                    "PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -1024;",
                )?;
                connection.set_prepared_statement_cache_capacity(64);
                Ok(connection)
            })
            .context(Kind::Internal, "The Elevenex database could not be opened.")?;
        Ok(connection)
    }
}

fn snapshot<T>(
    connection: &Connection,
    work: impl FnOnce(&Connection) -> Outcome<T>,
) -> Result<T, Fault> {
    let transaction = connection.unchecked_transaction()?;
    let value = work(&transaction)?;
    transaction.commit()?;
    Ok(value)
}
