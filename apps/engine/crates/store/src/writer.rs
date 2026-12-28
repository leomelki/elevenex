use crate::Outcome;
use base::{Context, Error, Kind, Result};
use rusqlite::{Connection, Transaction, TransactionBehavior};
use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    sync::mpsc,
};
use tokio::sync::oneshot;

/// Writes that queued behind the first one join its transaction, up to this
/// many, so a burst costs one commit without delaying anyone for long.
const BATCH: usize = 64;

/// Runs one caller's work and returns what to do once the batch is settled.
type Work = Box<dyn FnOnce(&Transaction<'_>) -> Settle + Send>;
/// `None` when the batch committed, the error when it did not.
type Settle = Box<dyn FnOnce(Option<&Error>)>;

enum Job {
    Write(Work),
    Close(oneshot::Sender<()>),
}

#[derive(Clone)]
pub struct Writer(mpsc::Sender<Job>);

impl Writer {
    pub fn start(connection: Connection) -> Result<Self> {
        let (sender, jobs) = mpsc::channel();
        std::thread::Builder::new()
            .name("store-writer".into())
            .spawn(move || serve(connection, &jobs))
            .context(Kind::Internal, "The database writer could not start.")?;
        Ok(Self(sender))
    }

    pub async fn run<T, F>(&self, work: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&Transaction<'_>) -> Outcome<T> + Send + 'static,
    {
        let (sender, reply) = oneshot::channel();
        let job: Work = Box::new(move |transaction| {
            let outcome = isolated(transaction, work);
            Box::new(move |failure| {
                let outcome = match (outcome, failure) {
                    (Ok(_), Some(failure)) => Err(failure.duplicate()),
                    (outcome, _) => outcome,
                };
                // The caller may have stopped waiting. The write stands.
                let _ = sender.send(outcome);
            })
        });
        let closed = "The database is closed.";
        self.0.send(Job::Write(job)).map_err(|_| Error::unavailable(closed))?;
        reply.await.map_err(|_| Error::unavailable(closed))?
    }

    pub async fn close(&self) {
        let (sender, done) = oneshot::channel();
        if self.0.send(Job::Close(sender)).is_ok() {
            let _ = done.await;
        }
    }
}

/// Give each caller a savepoint: its failure or panic undoes only its own work.
fn isolated<T>(
    transaction: &Transaction<'_>,
    work: impl FnOnce(&Transaction<'_>) -> Outcome<T>,
) -> Result<T> {
    let sql = |statement: &str| {
        transaction
            .execute_batch(statement)
            .context(Kind::Internal, "The database operation failed.")
    };
    // SQLite can roll back the entire batch on a constraint or disk error.
    // In autocommit mode RELEASE would commit the next job on its own, even
    // though the batch's final COMMIT would report failure to every caller.
    if transaction.is_autocommit() {
        return Err(Error::internal("The database rolled back this batch of changes."));
    }
    sql("SAVEPOINT caller")?;
    let outcome = match catch_unwind(AssertUnwindSafe(|| work(transaction))) {
        Ok(outcome) => outcome.map_err(Error::from),
        Err(_) => Err(Error::internal("A database operation stopped unexpectedly.")),
    };
    match outcome {
        Ok(value) => sql("RELEASE caller").map(|()| value),
        Err(error) => {
            sql("ROLLBACK TO caller; RELEASE caller")?;
            Err(error)
        }
    }
}

fn serve(mut connection: Connection, jobs: &mpsc::Receiver<Job>) {
    while let Ok(first) = jobs.recv() {
        let mut close = None;
        let mut writes = Vec::new();
        let mut next = Some(first);
        while let Some(job) = next {
            match job {
                Job::Write(work) => writes.push(work),
                Job::Close(done) => {
                    close = Some(done);
                    break;
                }
            }
            next = if writes.len() < BATCH { jobs.try_recv().ok() } else { None };
        }
        if !writes.is_empty() {
            commit(&mut connection, writes);
        }
        if let Some(done) = close {
            // Best effort: SQLite folds the log in at the next open otherwise.
            let _ = connection.execute_batch("PRAGMA optimize; PRAGMA wal_checkpoint(TRUNCATE);");
            drop(connection);
            let _ = done.send(());
            return;
        }
    }
}

fn commit(connection: &mut Connection, writes: Vec<Work>) {
    let failed = "The change could not be saved.";
    let mut settle = Vec::with_capacity(writes.len());
    let result = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .context(Kind::Internal, failed)
        .and_then(|transaction| {
            settle.extend(writes.into_iter().map(|work| work(&transaction)));
            transaction.commit().context(Kind::Internal, failed)
        });
    // If BEGIN failed, `writes` was dropped and its callers see a closed reply.
    if let Err(error) = &result {
        tracing::error!(?error, "database commit failed");
    }
    for settle in settle {
        settle(result.as_ref().err());
    }
}
