use base::{Error, Result};
use parking_lot::Mutex;
use std::{sync::Arc, time::Duration};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

/// The right to change one repository. Every change takes it as an argument,
/// so several steps can be done under one turn and none can forget it.
///
/// Clones share the turn. A change keeps a clone until it has really ended,
/// even if its caller has gone.
#[derive(Clone)]
pub struct Exclusive(Arc<Held>);

struct Held {
    holder: Arc<Mutex<Option<String>>>,
    _turn: OwnedMutexGuard<()>,
}

impl Drop for Held {
    fn drop(&mut self) {
        *self.holder.lock() = None;
    }
}

#[derive(Default)]
pub(crate) struct Turn {
    turn: Arc<AsyncMutex<()>>,
    holder: Arc<Mutex<Option<String>>>,
}

impl Turn {
    pub async fn take(&self, purpose: String, patience: Duration) -> Result<Exclusive> {
        let turn = tokio::time::timeout(patience, self.turn.clone().lock_owned());
        let Ok(turn) = turn.await else {
            let holder = self.holder.lock().clone();
            let doing = holder.map(|holder| format!(": {holder}")).unwrap_or_default();
            return Err(Error::conflict(format!(
                "Another operation is still running in this repository{doing}."
            ))
            .code("repository-busy"));
        };
        *self.holder.lock() = Some(purpose);
        Ok(Exclusive(Arc::new(Held { holder: self.holder.clone(), _turn: turn })))
    }

    /// A turn of another repository protects nothing here.
    pub fn check(&self, turn: &Exclusive) -> Result<()> {
        if Arc::ptr_eq(&self.holder, &turn.0.holder) {
            Ok(())
        } else {
            Err(Error::internal("A change was attempted with another repository's lock."))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn names_the_holder_and_waits_for_every_clone() {
        let (turn, soon) = (Turn::default(), Duration::from_millis(20));
        let held = turn.take("Creating “Fix login”".into(), soon).await.unwrap();
        let error = turn.take("Other".into(), soon).await.err().unwrap();
        assert!(error.has_code("repository-busy"));
        assert!(error.message().ends_with(": Creating “Fix login”."), "{error}");
        let still_working = held.clone();
        drop(held);
        assert!(turn.take("Other".into(), soon).await.is_err());
        drop(still_working);
        let next = turn.take("Other".into(), soon).await.unwrap();
        assert!(turn.check(&next).is_ok() && Turn::default().check(&next).is_err());
    }
}
