//! What a handler can reach.

use crate::{
    glue::{Desktops, Editors, Lookers, Uploads},
    web::{Table, clients::Clients},
};
use apps::Apps;
use base::{Bus, Life};
use browser::Browsers;
use chat::Chat;
use files::{Artefacts, Attachments, Search, Staging};
use git::Git;
use harness::Harness;
use mcp::Tools;
use remote::Key;
use review::Reviews;
use session::Sessions;
use std::sync::Arc;
use store::Store;
use term::Terminals;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use work::Work;

pub struct App {
    pub version: String,
    /// The name of its folder, if other computers use it.
    pub engine: Option<String>,
    /// On Windows: started while nobody was signed in, so apps have no screen.
    pub background: bool,
    pub desktops: Desktops,
    /// Somebody asked the engine to stop.
    pub stop: CancellationToken,
    /// Names this installation for as long as its data exists.
    pub machine: String,
    pub key: Key,
    pub table: Table,
    pub gates: Gates,
    pub clients: Clients,
    /// Of connections, streams and waits: the first to end.
    pub life: Life,
    /// Of changes that are being made. They are given time to finish.
    pub changes: Life,

    pub store: Store,
    pub git: Git,
    pub bus: Bus,
    /// Names this run of the engine: revisions of another mean nothing here.
    pub run: String,
    pub lookers: Lookers,
    pub harnesses: Vec<Arc<dyn Harness>>,
    pub work: Work,
    pub sessions: Sessions,
    pub chat: Chat,
    pub reviews: Reviews,
    pub tools: Tools,
    pub leads: crate::leads::Leads,
    pub starts: crate::start::Starts,
    pub terminals: Terminals,
    pub browsers: Browsers,
    pub apps: Apps,
    pub attachments: Attachments,
    pub uploads: Uploads,
    pub artefacts: Artefacts,
    pub staging: Staging,
    pub search: Search,
    pub editors: Editors,
}

impl App {
    /// How a window writes down how far it has followed the changes.
    pub fn position(&self, revision: u64) -> String {
        format!("{}:{revision}", self.run)
    }
    pub fn revision_of(&self, position: &str) -> Option<u64> {
        position.strip_prefix(&self.run)?.strip_prefix(':')?.parse().ok()
    }

    /// Delete the files of conversations and tasks that no longer exist.
    pub fn clean_up(&self) {
        let (store, attachments, artefacts) =
            (self.store.clone(), self.attachments.clone(), self.artefacts.clone());
        let browsers = self.browsers.clone();
        self.life.spawn(async move {
            for done in [
                attachments.collect(&store).await,
                artefacts.collect().await,
                browsers.collect().await,
            ] {
                if let Err(error) = done {
                    tracing::warn!(?error, "files of deleted conversations or tasks were kept");
                }
            }
        });
    }
}

/// How much is done at once. More is refused, not queued: whoever asks has a
/// deadline of its own.
pub struct Gates {
    pub ordinary: Arc<Semaphore>,
    /// Streams and long waits.
    pub open: Arc<Semaphore>,
}

impl Default for Gates {
    fn default() -> Self {
        Self { ordinary: Arc::new(Semaphore::new(256)), open: Arc::new(Semaphore::new(512)) }
    }
}
