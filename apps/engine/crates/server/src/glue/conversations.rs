//! What tasks need of their conversations.

use base::{Bus, Life, Result, SessionId, TaskId, Topic};
use rustc_hash::FxHashSet;
use session::{ListQuery, New, Sessions, View};
use work::{Later, Work};

pub struct Talk(pub Sessions);

impl work::Conversations for Talk {
    fn settle(&self, task: TaskId) -> Later<'_, Result<()>> {
        Box::pin(async move {
            for view in [View::Roots, View::Archived] {
                let query = ListQuery { task, view, cursor: None, limit: 1 };
                if !self.0.list(query).await?.rows.is_empty() {
                    return Ok(());
                }
            }
            let new = New { task, name: None, harness: None, selection: None, parent: None };
            self.0.create(new).await.map(drop)
        })
    }

    fn is_idle(&self, session: SessionId) -> bool {
        self.0.is_idle(session)
    }
}

/// Tell `work` whenever a conversation has nothing left to do: a task may be
/// waiting for that to be closed.
pub fn tell_when_idle(life: &Life, bus: &Bus, sessions: Sessions, work: Work) {
    let mut changes = bus.subscribe();
    life.spawn(async move {
        let mut busy: FxHashSet<SessionId> = FxHashSet::default();
        loop {
            changes.wait(|topic| matches!(topic, Topic::Session(..))).await;
            let now: FxHashSet<_> = sessions.busy().into_iter().collect();
            for idle in busy.difference(&now) {
                work.conversation_idle(*idle);
            }
            busy = now;
        }
    });
}
