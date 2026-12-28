//! Which tasks somebody is looking at.

use base::{Life, Result, TaskId};
use std::time::Duration;
use tokio_util::sync::{CancellationToken, DropGuard};
use work::{GitSummary, Work};

/// Going back and forth between tasks does not begin a new watch each time.
const LINGER: Duration = Duration::from_secs(30);

/// Keeps checkouts watched while a window shows them.
#[derive(Clone)]
pub struct Lookers {
    life: Life,
    work: Work,
}

/// Somebody looks at a task for as long as this exists.
pub struct Look(#[expect(dead_code, reason = "ends the look when dropped")] DropGuard);

impl Lookers {
    pub fn new(life: &Life, work: Work) -> Self {
        Self { life: life.clone(), work }
    }

    /// The state of the checkout. A change after this one is announced.
    pub async fn look(&self, task: TaskId) -> (Look, Result<GitSummary>) {
        let follow = self.work.follow(task).await;
        let over = CancellationToken::new();
        let look = Look(over.clone().drop_guard());
        self.life.spawn(async move {
            over.cancelled().await;
            tokio::time::sleep(LINGER).await;
            drop(follow);
        });
        (look, self.work.git_summary(task).await)
    }
}
