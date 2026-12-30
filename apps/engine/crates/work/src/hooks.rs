//! What this crate needs from those above it.

use base::{Result, SessionId, TaskId, TaskResource};
use std::{path::PathBuf, pin::Pin, sync::Arc};

pub type Later<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Given once, to [`crate::Work::start`].
pub struct Hooks {
    /// Everything that can run in a checkout and has to end with its task.
    pub resources: Vec<Arc<dyn TaskResource>>,
    pub conversations: Arc<dyn Conversations>,
    /// Without one a summary scans the checkout every time it is asked for.
    pub watcher: Option<Arc<dyn CheckoutWatcher>>,
}

/// What a task needs of its conversations beyond counting and stopping them.
pub trait Conversations: Send + Sync + 'static {
    /// The checkout is in place. Make sure the task has a conversation to open,
    /// with the task's draft in it. Asked again after a crash or a retry, and
    /// after every reopen, so an existing one has to be enough.
    fn settle(&self, task: TaskId) -> Later<'_, Result<()>>;

    /// Nothing runs in this conversation, not even a detached command. Also
    /// true for one that does not exist.
    fn is_idle(&self, session: SessionId) -> bool;
}

/// Notices changes in a checkout and its repository.
pub trait CheckoutWatcher: Send + Sync + 'static {
    /// Call `changed` after something in this place may have changed, until the
    /// returned value is dropped. Bursts should be gathered. Whatever changes
    /// after this returns must be reported; if that cannot be kept up, fail or
    /// report [`Moved::Checkout`] rather than stay silent.
    fn watch(&self, place: Watched, changed: Changed) -> Later<'_, Result<Box<dyn Send + Sync>>>;
}

pub type Changed = Arc<dyn Fn(Moved) + Send + Sync>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Watched {
    Checkout {
        /// Everything below it that Git does not ignore.
        root: PathBuf,
        /// Where its HEAD and index are, directly. Not below `root` for a linked
        /// worktree.
        git_dir: PathBuf,
        /// Where the repository's configuration and packed refs are, directly.
        common_dir: PathBuf,
    },
    /// Some of the repository's refs: what is directly in this folder.
    Refs(PathBuf),
}

/// What may be different now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Moved {
    /// The files, HEAD, the index or the repository's configuration.
    Checkout,
    /// Refs, which other checkouts of the repository move as well.
    Refs,
    /// The place does not exist any more, and is not watched.
    Gone,
}
