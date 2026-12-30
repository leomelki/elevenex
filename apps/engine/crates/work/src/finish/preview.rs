//! What a person should know before closing a task.

use crate::{
    Work,
    checkout::Found,
    task::{Row, State},
};
use base::{ResourceKind, Result, TaskId};
use serde::Serialize;
use std::{fmt, path::PathBuf};

/// `WorkspaceClosePreview` in `packages/shared`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClosePreview {
    pub task_id: TaskId,
    /// Open conversations, running or not.
    pub sessions: u32,
    pub running: usize,
    pub terminals: usize,
    /// Always zero. The shared type still has it.
    pub actions: usize,
    pub apps: usize,
    /// Commits its remote branch does not have, or without one, commits since
    /// the task began. They stay on the branch.
    pub unpushed: usize,
    /// These files would stay in the workspace, which stays with the task.
    pub uncommitted: usize,
}

/// A closed task's checkout that is still its own, and why.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Kept {
    pub path: PathBuf,
    pub reason: String,
}

/// What would be interrupted. The browser and caches do not count: nobody
/// misses them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Running {
    pub conversations: usize,
    pub terminals: usize,
    pub apps: usize,
}

impl Running {
    pub fn any(self) -> bool {
        self != Self::default()
    }
}

/// `2 conversations and 1 terminal are`
impl fmt::Display for Running {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let kinds = [
            (self.conversations, "conversation"),
            (self.terminals, "terminal"),
            (self.apps, "app"),
        ];
        let counted: Vec<String> = kinds
            .into_iter()
            .filter(|(count, _)| *count > 0)
            .map(|(count, what)| format!("{count} {what}{}", if count == 1 { "" } else { "s" }))
            .collect();
        let total = self.conversations + self.terminals + self.apps;
        let last = counted.len().saturating_sub(1);
        let (first, last) = counted.split_at(last);
        let text = [first.join(", "), last.concat()];
        let text: Vec<&str> = text.iter().map(String::as_str).filter(|t| !t.is_empty()).collect();
        write!(f, "{} {}", text.join(" and "), if total == 1 { "is" } else { "are" })
    }
}

impl Work {
    pub(super) fn running(&self, id: TaskId) -> Running {
        let mut running = Running::default();
        for resource in self.0.resources() {
            let count = match resource.kind() {
                ResourceKind::Conversations => &mut running.conversations,
                ResourceKind::Terminals => &mut running.terminals,
                ResourceKind::Apps => &mut running.apps,
                ResourceKind::Browser | ResourceKind::Background => continue,
            };
            *count += resource.running(id);
        }
        running
    }

    /// Changes nothing, and does not wait for other work in the repository.
    pub async fn close_preview(&self, id: TaskId) -> Result<ClosePreview> {
        let read = self.0.store.read(move |db| {
            let sql = "SELECT count(*) FROM session WHERE task_id = ?1 AND archived_at IS NULL";
            let sessions: u32 = db.prepare_cached(sql)?.query_row([id.get()], |row| row.get(0))?;
            Ok((Row::load(db, id)?, sessions))
        });
        let (row, sessions) = read.await?;
        let running = self.running(id);
        let mut preview = ClosePreview {
            task_id: id,
            sessions,
            running: running.conversations,
            terminals: running.terminals,
            actions: 0,
            apps: running.apps,
            unpushed: 0,
            uncommitted: 0,
        };
        // Without a checkout there is nothing in it to lose. A task that needs
        // attention can be closed too, so its folder may be anything.
        if let Some(path) = row.checkout().filter(|_| row.state != State::Finished)
            && let Found::Ours(worktree) = self.find_checkout(path, &row.common_dir).await
        {
            let status = worktree.status().await?;
            preview.uncommitted = status.total;
            preview.unpushed = crate::summary::ahead(&worktree, &status, row.start_commit).await?;
        }
        Ok(preview)
    }
}

#[cfg(test)]
mod tests {
    use super::Running;

    #[test]
    fn says_what_is_running() {
        let say =
            |conversations, terminals, apps| Running { conversations, terminals, apps }.to_string();
        assert_eq!(say(1, 0, 0), "1 conversation is");
        assert_eq!(say(2, 1, 0), "2 conversations and 1 terminal are");
        assert_eq!(say(1, 2, 1), "1 conversation, 2 terminals and 1 app are");
    }
}
