//! One conversation that somebody is reading, shared by all its readers.
//!
//! A [`Feed`] holds what is shown. Its [`keeper`] is the only one that changes
//! it: it follows the live conversation and reads history when that is needed.
//! Readers draw from it at their own pace.

mod keeper;
mod model;
mod viewer;

pub use keeper::{Ending, start};
pub use model::{Cursor, News, Shape, Since};
pub use viewer::{Event, Page, Update, Viewer, archived, blank, window};

use crate::{context::Context, project::Projector, row::Cache};
use base::{Error, Result, SessionId, TaskId};
use harness::{Harness, ItemId, Saved};
use model::Model;
use parking_lot::Mutex;
use serde_json::value::RawValue;
use std::{
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};
use tokio::sync::{Notify, mpsc, oneshot, watch};

pub struct Feed {
    pub session: SessionId,
    pub shown: Mutex<Shown>,
    pub rows: Mutex<Cache>,
    status: watch::Sender<Status>,
    users: watch::Sender<usize>,
    asks: mpsc::Sender<oneshot::Sender<()>>,
    /// Bytes of history held.
    weight: AtomicUsize,
    /// Its place is needed. Ignored while somebody reads.
    pub dismissed: Notify,
}

/// Everything one update is made of, so that its parts agree.
pub struct Shown {
    pub model: Model,
    pub state: Arc<RawValue>,
    pub task: Option<TaskId>,
    pub archived: bool,
    pub setting: Option<Setting>,
    /// Where the history shown was read from.
    pub saved: Option<Saved>,
}

#[derive(Clone, Debug)]
enum Status {
    Loading,
    /// Ready. Sent again whenever there is something new.
    Live,
    /// Nothing more will come, for this reason.
    Over(Arc<Error>),
}

impl Feed {
    pub fn new(session: SessionId) -> (Arc<Self>, mpsc::Receiver<oneshot::Sender<()>>) {
        let (asks, asked) = mpsc::channel(16);
        let shown = Shown {
            model: Model::new(base::uuid().into()),
            state: null(),
            task: None,
            archived: false,
            setting: None,
            saved: None,
        };
        let feed = Self {
            session,
            shown: Mutex::new(shown),
            rows: Mutex::default(),
            status: watch::channel(Status::Loading).0,
            users: watch::channel(0).0,
            asks,
            weight: AtomicUsize::new(0),
            dismissed: Notify::new(),
        };
        (Arc::new(feed), asked)
    }

    /// Readers keep the feed alive. Taken under the lock of the registry.
    pub fn lease(self: &Arc<Self>) -> Lease {
        self.users.send_modify(|users| *users += 1);
        Lease(self.clone())
    }
    pub fn is_used(&self) -> bool {
        *self.users.borrow() > 0
    }
    /// It ended with an error. The next reader starts a new one.
    pub fn is_over(&self) -> bool {
        matches!(*self.status.borrow(), Status::Over(_))
    }
    pub fn weight(&self) -> usize {
        self.weight.load(Ordering::Relaxed)
    }

    async fn ready(&self) -> Result<()> {
        let mut status = self.status.subscribe();
        match status.wait_for(|status| !matches!(status, Status::Loading)).await.as_deref() {
            Ok(Status::Over(error)) => Err(error.duplicate()),
            Ok(_) => Ok(()),
            Err(_) => Err(gone()),
        }
    }

    /// Look whether the agent's files have more than we know, for example
    /// because someone went on with the conversation in a terminal.
    async fn look_again(&self) -> Result<()> {
        let (reply, done) = oneshot::channel();
        // Without a keeper there is nothing newer to wait for.
        if self.asks.send(reply).await.is_ok() {
            drop(done.await);
        }
        self.ready().await
    }
}

/// A claim on a feed. It stays for a while after the last one is dropped.
pub struct Lease(Arc<Feed>);
impl Lease {
    /// Wait until there is something to show. `latest` also makes sure that it
    /// is what the agent has saved by now.
    pub async fn ready(&self, latest: bool) -> Result<()> {
        let loading = matches!(*self.0.status.borrow(), Status::Loading);
        self.0.ready().await?;
        // A feed that has just been loaded is as new as it gets.
        if latest && !loading { self.0.look_again().await } else { Ok(()) }
    }
}
impl std::ops::Deref for Lease {
    type Target = Arc<Feed>;
    fn deref(&self) -> &Arc<Feed> {
        &self.0
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        self.0.users.send_modify(|users| *users -= 1);
    }
}

impl Shown {
    pub fn setting(&self) -> Result<&Setting> {
        self.setting.as_ref().ok_or_else(gone)
    }
    /// Refuse a conversation that belongs to another task.
    pub fn check(&self, task: TaskId) -> Result<()> {
        if self.task == Some(task) {
            return Ok(());
        }
        Err(Error::not_found("This conversation is not part of this task.").code("no-session"))
    }
}

/// Who speaks in a conversation and where.
#[derive(Clone)]
pub struct Setting {
    pub harness: Arc<dyn Harness>,
    /// The directory the agent works in. Empty if that is not known.
    pub root: Arc<Path>,
}

pub fn projector<'a>(context: &'a Context, setting: &'a Setting) -> Projector<'a> {
    let info = setting.harness.info();
    Projector {
        harness: info.id,
        can_edit: info.can.fork,
        uploads: &context.uploads,
        changes: &*context.changes,
        root: &setting.root,
    }
}

/// The row that tells a reader which files a turn changed, for a reader that
/// watched the turn item by item. In an opening the prompt says it instead.
pub const CHANGES: &str = "changes:";
/// The item whose exchange such a row, or a group of the desktop that has no
/// prompt, stands for.
pub fn exchange_of(id: &str) -> &str {
    id.strip_prefix(CHANGES).or_else(|| id.strip_prefix("history-")).unwrap_or(id)
}
pub fn changes_row(start: &ItemId) -> ItemId {
    format!("{CHANGES}{start}").into()
}

pub fn null() -> Arc<RawValue> {
    RawValue::NULL.to_owned().into()
}

fn gone() -> Error {
    Error::not_found("This conversation is no longer open.").code("session-gone")
}
