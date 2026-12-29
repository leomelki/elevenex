use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use std::{collections::BTreeMap, sync::Arc};
use tokio::sync::{broadcast, watch};

use crate::{SessionId, TaskId};

/// Something a reader may be showing has changed.
///
/// Facts are small and carry no data: the reader fetches what it displays.
/// Losing one is therefore never worse than reading once more.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Topic {
    /// The project list, a project's settings or its repositories. Also the
    /// order of many tasks at once.
    Projects,
    /// Managed outcomes changed. This does not invalidate task or project pages.
    Inbox,
    /// A task was added, moved, edited or changed state.
    Task(TaskId),
    /// The row of a conversation: its title, place, archive state or status, or
    /// whether it exists. Whoever shows its parent looks at that as well.
    Session(TaskId, SessionId),
    /// Live conversation state or items. High frequency; not a change of rows.
    Chat(SessionId),
    /// Saved history was rewritten, for example by editing an earlier prompt.
    History(SessionId),
    /// What a finished turn of this conversation changed is on record.
    Changes(SessionId),
    /// HEAD, index, refs or working files of this task's checkout. Known only
    /// while somebody follows the task.
    Git(TaskId),
    Terminals(TaskId),
    Apps(TaskId),
    Artefacts(TaskId),
    Browser(TaskId),
    /// Presets, defaults and other machine-wide preferences.
    Settings,
}

impl Topic {
    /// Whether it is remembered for windows that were away. The others are
    /// followed one by one and have a memory of their own.
    fn is_kept(self) -> bool {
        !matches!(self, Self::Chat(_) | Self::History(_) | Self::Changes(_) | Self::Browser(_))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Change {
    pub revision: u64,
    pub topic: Topic,
}

/// Announces changes to everyone interested, without waiting for them.
///
/// `revision` starts at 1 and counts the changes that windows show. It does not
/// advance on every streamed token.
#[derive(Clone)]
pub struct Bus(Arc<Inner>);

struct Inner {
    log: Mutex<Log>,
    revision: watch::Sender<u64>,
    changes: broadcast::Sender<Change>,
}

/// When each topic changed last. Repeated changes take no more room, so this
/// reaches back much further than a list of what happened would.
#[derive(Default)]
struct Log {
    topics: BTreeMap<u64, Topic>,
    last: FxHashMap<Topic, u64>,
    /// Changes up to this revision may be forgotten.
    forgotten: u64,
}

const KEPT: usize = 4096;

impl Log {
    fn note(&mut self, topic: Topic, revision: u64) {
        if let Some(before) = self.last.insert(topic, revision) {
            self.topics.remove(&before);
        }
        self.topics.insert(revision, topic);
        if self.topics.len() > KEPT
            && let Some((oldest, topic)) = self.topics.pop_first()
        {
            self.last.remove(&topic);
            self.forgotten = oldest;
        }
    }
}

/// One reader's view of the bus.
pub struct Feed(broadcast::Receiver<Change>);

impl Default for Bus {
    fn default() -> Self {
        Self(Arc::new(Inner {
            log: Mutex::default(),
            revision: watch::channel(1).0,
            changes: broadcast::channel(1024).0,
        }))
    }
}

impl Bus {
    pub fn new() -> Self {
        Self::default()
    }

    /// Announce a change. Call after the change is durable and readable.
    pub fn publish(&self, topic: Topic) {
        let inner = &self.0;
        let revision = if topic.is_kept() {
            let mut log = inner.log.lock();
            let revision = *inner.revision.borrow() + 1;
            log.note(topic, revision);
            // Whoever learns of the revision finds it in the log.
            inner.revision.send_replace(revision);
            revision
        } else {
            self.revision()
        };
        // No receivers is normal: nobody has a window open.
        let _ = inner.changes.send(Change { revision, topic });
    }

    pub fn revision(&self) -> u64 {
        *self.0.revision.borrow()
    }

    /// Resolves once something has changed after the revision `known`.
    pub async fn past(&self, known: u64) {
        let mut revision = self.0.revision.subscribe();
        // The sender is in `self`.
        let _ = revision.wait_for(|now| *now != known).await;
    }

    /// The revision now, and what has changed after `known`, each topic once.
    /// Without a list, anything may have changed.
    pub fn since(&self, known: u64) -> (u64, Option<Vec<Topic>>) {
        let log = self.0.log.lock();
        let now = self.revision();
        let remembered = (log.forgotten..=now).contains(&known);
        (now, remembered.then(|| log.topics.range(known + 1..).map(|(_, topic)| *topic).collect()))
    }

    pub fn subscribe(&self) -> Feed {
        Feed(self.0.changes.subscribe())
    }
}

impl Feed {
    /// The next change, or `None` if the reader fell behind and some were
    /// dropped. Treat `None` as "anything may have changed".
    pub async fn next(&mut self) -> Option<Change> {
        match self.0.recv().await {
            Ok(change) => Some(change),
            Err(broadcast::error::RecvError::Lagged(_)) => None,
            // The bus outlives its readers. If it is gone, so is the engine.
            Err(broadcast::error::RecvError::Closed) => std::future::pending().await,
        }
    }

    /// Wait for a change `wanted` accepts, or for a gap that may hide one.
    pub async fn wait(&mut self, mut wanted: impl FnMut(Topic) -> bool) -> Option<Change> {
        loop {
            match self.next().await {
                Some(change) if !wanted(change.topic) => {}
                other => return other,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn task(id: i64) -> TaskId {
        TaskId::from_row(id)
    }

    #[tokio::test]
    async fn streaming_does_not_advance_the_revision() {
        let bus = Bus::new();
        let mut feed = bus.subscribe();
        bus.publish(Topic::Chat(SessionId::from_row(1)));
        assert_eq!(bus.revision(), 1);
        bus.publish(Topic::Task(task(1)));
        assert_eq!(bus.revision(), 2);
        assert_eq!(feed.wait(|t| t == Topic::Task(task(1))).await.unwrap().revision, 2);
    }

    #[tokio::test]
    async fn whoever_waits_finds_what_changed() {
        let bus = Bus::new();
        let waiting = tokio::time::timeout(Duration::from_millis(20), bus.past(1)).await;
        assert!(waiting.is_err());
        let ((), ()) = tokio::join!(bus.past(1), async { bus.publish(Topic::Settings) });
        assert_eq!(bus.since(1), (2, Some(vec![Topic::Settings])));
        for n in [1, 2, 1, 1] {
            bus.publish(Topic::Task(task(n)));
        }
        // Each once, in the order of the last change.
        assert_eq!(bus.since(2), (6, Some(vec![Topic::Task(task(2)), Topic::Task(task(1))])));
        assert_eq!(bus.since(4), (6, Some(vec![Topic::Task(task(1))])));
        assert_eq!(bus.since(6), (6, Some(vec![])));
    }

    #[tokio::test]
    async fn a_reader_that_was_away_too_long_is_told_so() {
        let bus = Bus::new();
        for _ in 0..3 * KEPT {
            bus.publish(Topic::Settings);
        }
        assert_eq!(bus.since(1).1, Some(vec![Topic::Settings]), "repetition fills nothing");
        let known = bus.revision();
        for n in 0..KEPT as i64 {
            bus.publish(Topic::Task(task(n + 1)));
        }
        assert_eq!(bus.since(1).1, None);
        assert_eq!(bus.since(known).1.map(|topics| topics.len()), Some(KEPT));
        assert_eq!(bus.since(bus.revision() + 1).1, None, "a revision that never was");
    }

    #[tokio::test]
    async fn a_slow_reader_learns_that_it_missed_something() {
        let bus = Bus::new();
        let mut feed = bus.subscribe();
        for _ in 0..2000 {
            bus.publish(Topic::Chat(SessionId::from_row(1)));
        }
        assert_eq!(feed.next().await, None);
        assert!(feed.next().await.is_some());
    }
}
