//! What everything in this crate shares.

use crate::ports::{Changes, MediaFiles};
use base::{Bus, Error, Life, Result};
use harness::{Catalog, Harness};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use session::{Sessions, Workplace};
use std::{path::PathBuf, sync::Arc, time::Duration};
use tokio::sync::watch;

pub struct Context {
    pub sessions: Sessions,
    pub bus: Bus,
    pub life: Life,
    pub harnesses: Vec<Arc<dyn Harness>>,
    pub workplace: Arc<dyn Workplace>,
    pub changes: Arc<dyn Changes>,
    pub media: Arc<dyn MediaFiles>,
    pub uploads: Vec<PathBuf>,
    pub limits: Limits,
    pub catalogs: Catalogs,
}

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// A conversation stays loaded for so long after its last reader.
    pub linger: Duration,
    /// History kept for conversations that nobody reads at the moment, in bytes.
    pub idle_history: usize,
    /// Progress of delegated conversations is shown at most this often.
    pub progress: Duration,
    /// How long sending waits to learn whether the agent took a message.
    pub delivery: Duration,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            linger: Duration::from_secs(30),
            idle_history: 256 << 20,
            progress: Duration::from_millis(600),
            delivery: Duration::from_secs(20),
        }
    }
}

impl Context {
    pub fn harness(&self, id: &str) -> Result<&Arc<dyn Harness>> {
        self.harnesses.iter().find(|harness| harness.info().id == id).ok_or_else(|| {
            Error::unavailable("This agent is not available in this version of Elevenex.")
                .code("no-harness")
        })
    }
}

/// The models of each harness as last heard. Asking can start the agent, so a
/// conversation opens without them and gets them when they are there.
pub struct Catalogs {
    known: Mutex<FxHashMap<&'static str, Arc<Catalog>>>,
    news: watch::Sender<()>,
}
impl Default for Catalogs {
    fn default() -> Self {
        Self { known: Mutex::default(), news: watch::channel(()).0 }
    }
}
impl Catalogs {
    pub fn get(&self, harness: &str) -> Option<Arc<Catalog>> {
        self.known.lock().get(harness).cloned()
    }
    pub fn news(&self) -> watch::Receiver<()> {
        self.news.subscribe()
    }
    pub async fn read(&self, harness: &dyn Harness, refresh: bool) -> Result<Arc<Catalog>> {
        let catalog = harness.catalog(refresh).await?;
        let before = self.known.lock().insert(harness.info().id, catalog.clone());
        if before.as_deref() != Some(&*catalog) {
            self.news.send_replace(());
        }
        Ok(catalog)
    }
}
