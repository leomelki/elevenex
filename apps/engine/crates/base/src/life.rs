use std::{future::Future, time::Duration};
use tokio::task::JoinHandle;
use tokio_util::{
    sync::{CancellationToken, DropGuard},
    task::TaskTracker,
};

/// The lifetime of the engine, or of one owned part of it.
///
/// Clones share the lifetime. [`Life::child`] makes a shorter one that ends
/// with its parent but can end first. Every background task is spawned here, so
/// closing a `Life` proves that nothing it started is still running.
#[derive(Clone, Debug, Default)]
pub struct Life {
    token: CancellationToken,
    tasks: TaskTracker,
}

impl Life {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn child(&self) -> Self {
        Self { token: self.token.child_token(), tasks: TaskTracker::new() }
    }
    pub fn token(&self) -> &CancellationToken {
        &self.token
    }
    pub fn ended(&self) -> bool {
        self.token.is_cancelled()
    }
    pub async fn until_end(&self) {
        self.token.cancelled().await;
    }
    /// End this lifetime when the returned guard drops.
    pub fn end_on_drop(&self) -> DropGuard {
        self.token.clone().drop_guard()
    }

    /// Run until finished or until the lifetime ends, whichever is first. The
    /// future is dropped at its next await point, so it must be cancel-safe.
    pub fn spawn<F>(&self, work: F) -> JoinHandle<Option<F::Output>>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        let token = self.token.clone();
        self.tasks.spawn(async move { token.run_until_cancelled(work).await })
    }

    /// Run to completion even while closing. The work watches [`Life::token`]
    /// itself, because it has something to finish or clean up.
    pub fn spawn_graceful<F>(&self, work: F) -> JoinHandle<F::Output>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        self.tasks.spawn(work)
    }

    /// End the lifetime and wait for its tasks. False if `limit` passed first.
    pub async fn close(&self, limit: Duration) -> bool {
        self.token.cancel();
        self.tasks.close();
        tokio::time::timeout(limit, self.tasks.wait()).await.is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn closing_waits_for_graceful_work_and_drops_the_rest() {
        let life = Life::new();
        let endless = life.spawn(std::future::pending::<()>());
        let inner = life.clone();
        let graceful = life.spawn_graceful(async move {
            inner.until_end().await;
            7
        });
        assert!(life.close(Duration::from_secs(5)).await);
        assert_eq!(endless.await.unwrap(), None);
        assert_eq!(graceful.await.unwrap(), 7);
    }

    #[tokio::test]
    async fn a_child_ends_with_its_parent_only() {
        let parent = Life::new();
        let child = parent.child();
        child.close(Duration::from_secs(1)).await;
        assert!(!parent.ended());
        let second = parent.child();
        parent.token().cancel();
        assert!(second.ended());
    }
}
