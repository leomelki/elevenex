//! What everything in this crate shares.

use crate::{chat::Options, feed::Feed};
use base::{Error, Result};
use harness::{Catalog, Harness};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use std::{sync::Arc, time::Duration};
use tokio::sync::watch;

pub struct Context {
    pub options: Options,
    pub catalogs: watch::Sender<Catalogs>,
    /// Every conversation in use, those used last at the end.
    pub feeds: Mutex<Vec<Arc<Feed>>>,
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

impl Options {
    pub(crate) fn harness(&self, id: &str) -> Result<&Arc<dyn Harness>> {
        self.harnesses.iter().find(|harness| harness.info().id == id).ok_or_else(|| {
            Error::unavailable("This agent is not available in this version of Elevenex.")
                .code("no-harness")
        })
    }
}

/// The models of each harness as last heard. Asking can start the agent, so a
/// conversation opens without them and gets them when they are there.
pub type Catalogs = FxHashMap<&'static str, Arc<Catalog>>;

impl Context {
    pub async fn catalog(&self, harness: &dyn Harness, refresh: bool) -> Result<Arc<Catalog>> {
        let catalog = harness.catalog(refresh).await?;
        self.catalogs.send_if_modified(|known| {
            known.insert(harness.info().id, catalog.clone()).as_ref() != Some(&catalog)
        });
        Ok(catalog)
    }

    /// Check under the lock that hands out leases, so nobody gets a dead one.
    pub fn retire(&self, feed: &Arc<Feed>) -> bool {
        let mut feeds = self.feeds.lock();
        if feed.is_used() && !feed.is_over() {
            return false;
        }
        feeds.retain(|known| !Arc::ptr_eq(known, feed));
        true
    }
}
