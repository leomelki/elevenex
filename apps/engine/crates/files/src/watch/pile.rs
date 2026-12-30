use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::Notify;

/// Beyond this many paths, looking again costs less than going through a list.
const MOST: usize = 4096;

/// Changes that wait to be handled. Its size is bounded however long it waits.
#[derive(Default)]
pub struct Pile {
    /// Path, and whether the entry itself changed rather than only its contents.
    pub touched: FxHashMap<String, bool>,
    /// There was more than `touched` holds.
    pub full: bool,
    /// The system lost events, so not even that is known.
    pub missed: bool,
    pub gone: bool,
}

impl Pile {
    pub fn add(&mut self, path: String, entry: bool) {
        if self.is_complete() {
            *self.touched.entry(path).or_default() |= entry;
            self.full = self.touched.len() > MOST;
        }
    }
    /// Whether `touched` tells the whole story.
    pub fn is_complete(&self) -> bool {
        !self.full && !self.missed
    }
    pub fn merge(&mut self, other: &Self) {
        self.gone |= other.gone;
        self.missed |= other.missed;
        self.full |= other.full;
        if !self.is_complete() {
            self.touched = FxHashMap::default();
            return;
        }
        for (path, entry) in &other.touched {
            self.add(path.clone(), *entry);
        }
    }
    pub fn is_empty(&self) -> bool {
        self.touched.is_empty() && self.is_complete() && !self.gone
    }
}

/// A pile and the bell that wakes its reader.
#[derive(Default)]
pub struct Mailbox {
    pile: Mutex<Pile>,
    bell: Notify,
    arrivals: AtomicU64,
}

impl Mailbox {
    pub fn put(&self, change: impl FnOnce(&mut Pile)) {
        change(&mut self.pile.lock());
        self.arrivals.fetch_add(1, Ordering::Relaxed);
        self.bell.notify_one();
    }
    /// Grows with every change, to tell whether a burst is over.
    pub fn arrivals(&self) -> u64 {
        self.arrivals.load(Ordering::Relaxed)
    }
    pub fn is_empty(&self) -> bool {
        self.pile.lock().is_empty()
    }
    pub fn take(&self) -> Pile {
        std::mem::take(&mut *self.pile.lock())
    }
    /// Wait until there is something to take. Cancel-safe. One reader only.
    pub async fn filled(&self) {
        while self.is_empty() {
            self.bell.notified().await;
        }
    }
}
