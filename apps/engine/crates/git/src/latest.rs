use base::{Flight, Result};
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};
use tokio::sync::Mutex;

/// Shares reads of something that may change at any moment.
///
/// Joining a read that is already under way could miss a change made just
/// before the call, and nobody would look again. So callers share the *next*
/// read: at most one runs, at most one waits, and every answer is newer than
/// its question. That also makes every read after a mutation see it.
pub(crate) struct Latest<V> {
    flight: Flight<u64, V>,
    begun: Arc<AtomicU64>,
    turn: Arc<Mutex<()>>,
}

impl<V> Default for Latest<V> {
    fn default() -> Self {
        Self { flight: Flight::default(), begun: Arc::default(), turn: Arc::default() }
    }
}

impl<V: Clone + Send + Sync + 'static> Latest<V> {
    pub async fn read<F>(&self, work: impl FnOnce() -> F + Send + 'static) -> Result<V>
    where
        F: Future<Output = Result<V>> + Send + 'static,
    {
        let next = self.begun.load(Ordering::Acquire);
        self.flight
            .run(next, || {
                let (begun, turn) = (self.begun.clone(), self.turn.clone());
                async move {
                    let _turn = turn.lock().await;
                    // From here on a new caller needs a newer read than this.
                    begun.fetch_max(next + 1, Ordering::AcqRel);
                    work().await
                }
            })
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn an_answer_is_never_older_than_its_question() {
        let latest = Arc::new(Latest::<u64>::default());
        let (truth, reads) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
        let mut callers = tokio::task::JoinSet::new();
        for change in 1..=40 {
            truth.store(change, Ordering::SeqCst);
            let (latest, truth, reads) = (latest.clone(), truth.clone(), reads.clone());
            callers.spawn(async move {
                let seen = latest
                    .read(move || async move {
                        reads.fetch_add(1, Ordering::SeqCst);
                        let seen = truth.load(Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        Ok(seen)
                    })
                    .await
                    .unwrap();
                assert!(seen >= change, "asked after {change}, answered {seen}");
            });
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        while let Some(caller) = callers.join_next().await {
            caller.unwrap();
        }
        assert!(reads.load(Ordering::SeqCst) < 20, "callers did not share");
    }
}
