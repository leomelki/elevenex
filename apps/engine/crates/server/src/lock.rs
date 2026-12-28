//! One engine per data directory.

use base::{Context, Error, Kind, Result};
use std::{
    fs::{File, OpenOptions, TryLockError},
    path::Path,
    time::Duration,
};
use tokio::time::{Instant, sleep};

/// An engine that was told to stop is gone by then. Whoever starts the app
/// again right after it crashed should not have to know that.
const PATIENCE: Duration = Duration::from_secs(6);

/// Held for as long as the engine runs. The system releases it when the process
/// ends, however it ends, so there is never a stale one to clean up.
#[derive(Debug)]
pub struct Lock(#[expect(dead_code, reason = "closing the file releases the lock")] File);

impl Lock {
    pub async fn take(data: &Path) -> Result<Self> {
        let failed = "The data directory cannot be used.";
        std::fs::create_dir_all(data).context(Kind::Unavailable, failed)?;
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(data.join("engine.lock"))
            .context(Kind::Unavailable, failed)?;
        let deadline = Instant::now() + PATIENCE;
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(Self(file)),
                Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                    sleep(Duration::from_millis(50)).await;
                }
                Err(TryLockError::WouldBlock) => {
                    return Err(Error::conflict(format!(
                        "Another Elevenex engine is already using {}. Close it and try again.",
                        data.display()
                    ))
                    .code("data-in-use"));
                }
                Err(TryLockError::Error(error)) => {
                    return Err(Error::unavailable(failed).source_error(error));
                }
            }
        }
    }
}
