use base::{Error, Result};
use std::sync::Arc;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// Whether somebody is looking at the result.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Priority {
    #[default]
    Interactive,
    Background,
}

/// Bounds how many Git processes run at once, over all repositories.
///
/// Background work may hold or wait for at most half of the places, so a
/// visible read never queues behind more of it than that.
pub(crate) struct Limiter {
    places: Arc<Semaphore>,
    background: Arc<Semaphore>,
}

pub(crate) struct Permit {
    _place: OwnedSemaphorePermit,
    _background: Option<OwnedSemaphorePermit>,
}

impl Limiter {
    pub fn new() -> Self {
        // Status already spreads over cores by itself; more of them than this
        // compete for the same disk.
        let cores = std::thread::available_parallelism().map_or(4, usize::from).clamp(4, 12);
        Self {
            places: Arc::new(Semaphore::new(cores)),
            background: Arc::new(Semaphore::new(cores / 2)),
        }
    }

    pub async fn enter(&self, priority: Priority) -> Result<Permit> {
        let closed = |_| Error::unavailable("The engine is shutting down.");
        let background = match priority {
            Priority::Background => {
                Some(self.background.clone().acquire_owned().await.map_err(closed)?)
            }
            Priority::Interactive => None,
        };
        let place = self.places.clone().acquire_owned().await.map_err(closed)?;
        Ok(Permit { _place: place, _background: background })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn background_work_leaves_room_for_the_person() {
        let limiter = Limiter::new();
        let mut held = Vec::new();
        while let Ok(permit) =
            tokio::time::timeout(Duration::from_millis(20), limiter.enter(Priority::Background))
                .await
        {
            held.push(permit.unwrap());
        }
        assert!(held.len() >= 2);
        let interactive = limiter.enter(Priority::Interactive);
        tokio::time::timeout(Duration::from_millis(20), interactive).await.unwrap().unwrap();
    }
}
