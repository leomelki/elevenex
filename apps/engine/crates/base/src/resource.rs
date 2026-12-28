use crate::{Result, TaskId};
use std::pin::Pin;

/// Something that runs on behalf of a task and must end before its checkout can
/// be reused: conversations, terminals, apps, browsers.
///
/// Each owner registers one of these with `work` at start-up. That keeps `work`
/// below them while finishing a task still reaches everything.
pub trait TaskResource: Send + Sync + 'static {
    /// How it is counted for the person closing the task.
    fn kind(&self) -> ResourceKind;

    /// How many are running now. Must be quick and must not start anything.
    fn running(&self, task: TaskId) -> usize;

    /// Stop everything for the task and refuse new work for it, then return
    /// once nothing is left. An error means something may still be running and
    /// the checkout must not be touched.
    fn stop(&self, task: TaskId) -> Pin<Box<dyn Future<Output = Result<()>> + Send + '_>>;

    /// The task is usable again after a failed finish or a reopen.
    fn resume(&self, task: TaskId);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ResourceKind {
    Conversations,
    Terminals,
    Apps,
    Browser,
    /// Caches and watchers. Never counted as running work.
    Background,
}
