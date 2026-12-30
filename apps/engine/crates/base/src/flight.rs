use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use std::{future::Future, hash::Hash, sync::Arc};
use tokio::sync::watch;

use crate::{Error, Result};

/// Shares one run of identical concurrent work between everyone who asks.
///
/// The work runs on its own task: a caller that gives up does not cancel it for
/// the others, and it stops once nobody is left waiting. Results are not kept;
/// pair this with a cache when they should be.
pub struct Flight<K, V> {
    running: Arc<Mutex<FxHashMap<K, Slot<V>>>>,
}

type Outcome<V> = Option<Result<V, Arc<Error>>>;
struct Slot<V> {
    generation: u64,
    /// Holds no receiver, so "closed" means every caller has gone.
    result: watch::Sender<Outcome<V>>,
}

impl<K, V> Default for Flight<K, V> {
    fn default() -> Self {
        Self { running: Arc::default() }
    }
}

impl<K, V> Flight<K, V>
where
    K: Hash + Eq + Clone + Send + Sync + 'static,
    V: Clone + Send + Sync + 'static,
{
    pub fn new() -> Self {
        Self::default()
    }

    /// Join the run for `key`, or start it with `work`.
    pub async fn run<F>(&self, key: K, work: impl FnOnce() -> F) -> Result<V>
    where
        F: Future<Output = Result<V>> + Send + 'static,
    {
        let mut result = {
            let mut running = self.running.lock();
            match running.get(&key) {
                Some(slot) => slot.result.subscribe(),
                None => {
                    let (sender, receiver) = watch::channel(None);
                    let generation = next_generation();
                    running.insert(key.clone(), Slot { generation, result: sender.clone() });
                    let listed = Listed { map: self.running.clone(), key, generation };
                    // The factory can panic or call back into this Flight.
                    // Its entry must already have an unlocked cleanup guard.
                    drop(running);
                    let work = work();
                    tokio::spawn(async move {
                        let outcome = tokio::select! {
                            biased;
                            value = work => Some(value.map_err(Arc::new)),
                            () = listed.abandoned(&sender) => None,
                        };
                        // Unlist first: whoever sees the result may start again.
                        drop(listed);
                        if outcome.is_some() {
                            sender.send_replace(outcome);
                        }
                    });
                    receiver
                }
            }
        };
        let outcome = result
            .wait_for(Option::is_some)
            .await
            .map_err(|_| Error::internal("Shared work stopped unexpectedly."))?;
        match outcome.as_ref() {
            Some(Ok(value)) => Ok(value.clone()),
            Some(Err(error)) => Err(error.duplicate()),
            None => Err(Error::internal("Shared work stopped unexpectedly.")),
        }
    }

    /// Later callers start fresh work instead of joining a run that began
    /// before a change. Current callers still get the older result.
    pub fn forget(&self, key: &K) {
        self.running.lock().remove(key);
    }
    pub fn forget_where(&self, mut matches: impl FnMut(&K) -> bool) {
        self.running.lock().retain(|key, _| !matches(key));
    }
}

fn next_generation() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

/// The map entry of one run. Dropping it, even by a panic in the work, removes
/// the entry so that waiting callers fail and later callers start again.
struct Listed<K: Hash + Eq, V> {
    map: Arc<Mutex<FxHashMap<K, Slot<V>>>>,
    key: K,
    generation: u64,
}

impl<K: Hash + Eq, V> Listed<K, V> {
    fn remove(&self, map: &mut FxHashMap<K, Slot<V>>) {
        if map.get(&self.key).is_some_and(|slot| slot.generation == self.generation) {
            map.remove(&self.key);
        }
    }

    /// Resolves once no caller is waiting, with the entry already removed.
    async fn abandoned(&self, sender: &watch::Sender<Outcome<V>>) {
        loop {
            sender.closed().await;
            let mut map = self.map.lock();
            // Callers join under this lock. One may have arrived since `closed`.
            if sender.receiver_count() == 0 {
                self.remove(&mut map);
                return;
            }
        }
    }
}

impl<K: Hash + Eq, V> Drop for Listed<K, V> {
    fn drop(&mut self) {
        let mut map = self.map.lock();
        self.remove(&mut map);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    #[tokio::test]
    async fn concurrent_callers_share_one_run() {
        let flight = Arc::new(Flight::<u8, usize>::new());
        let runs = Arc::new(AtomicUsize::new(0));
        let calls = (0..20).map(|_| {
            let (flight, runs) = (flight.clone(), runs.clone());
            tokio::spawn(async move {
                flight
                    .run(1, || async move {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        Ok(runs.fetch_add(1, Ordering::SeqCst) + 1)
                    })
                    .await
            })
        });
        for call in calls.collect::<Vec<_>>() {
            assert_eq!(call.await.unwrap().unwrap(), 1);
        }
        let again = flight.run(1, || async { Ok(9) }).await.unwrap();
        assert_eq!(again, 9, "finished work is not cached");
    }

    #[tokio::test]
    async fn a_panic_fails_the_callers_instead_of_hanging_them() {
        let flight = Flight::<u8, ()>::new();
        let call = flight.run(1, || async { panic!("expected by the test") });
        let outcome = tokio::time::timeout(Duration::from_secs(5), call).await.unwrap();
        assert_eq!(outcome.unwrap_err().kind(), crate::Kind::Internal);
        flight.run(1, || async { Ok(()) }).await.unwrap();
    }

    #[tokio::test]
    async fn a_panic_before_the_future_exists_does_not_strand_the_key() {
        let flight = Arc::new(Flight::<u8, ()>::new());
        let first = flight.clone();
        let panic = tokio::spawn(async move {
            first.run(1, || -> std::future::Ready<Result<()>> { panic!("factory failed") }).await
        });
        assert!(panic.await.is_err());
        let retry = flight.run(1, || async { Ok(()) });
        tokio::time::timeout(Duration::from_secs(1), retry).await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn everyone_sees_the_same_failure() {
        let flight = Flight::<u8, ()>::new();
        let fail = || async {
            tokio::task::yield_now().await;
            Err(Error::conflict("Busy.").code("busy"))
        };
        let (a, b) = tokio::join!(flight.run(1, fail), flight.run(1, fail));
        assert!(a.unwrap_err().has_code("busy") && b.unwrap_err().has_code("busy"));
    }

    #[tokio::test]
    async fn work_stops_when_the_last_caller_leaves() {
        struct OnDrop(Arc<AtomicUsize>);
        impl Drop for OnDrop {
            fn drop(&mut self) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }
        let flight = Flight::<u8, ()>::new();
        let dropped = Arc::new(AtomicUsize::new(0));
        let guard = OnDrop(dropped.clone());
        let call = flight.run(1, || async move {
            let _guard = guard;
            std::future::pending::<()>().await;
            Ok(())
        });
        assert!(tokio::time::timeout(Duration::from_millis(10), call).await.is_err());
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(dropped.load(Ordering::SeqCst), 1);
        flight.run(1, || async { Ok(()) }).await.unwrap();
    }

    #[tokio::test]
    async fn forgetting_starts_fresh_work_and_keeps_old_callers() {
        let flight = Arc::new(Flight::<u8, u8>::new());
        let old = tokio::spawn({
            let flight = flight.clone();
            async move {
                flight
                    .run(1, || async {
                        tokio::time::sleep(Duration::from_millis(120)).await;
                        Ok(1)
                    })
                    .await
            }
        });
        tokio::time::sleep(Duration::from_millis(10)).await;
        flight.forget(&1);
        assert_eq!(flight.run(1, || async { Ok(2) }).await.unwrap(), 2);
        assert_eq!(old.await.unwrap().unwrap(), 1);
    }
}
