//! Conversations as rows: what lists show and how a person arranges them.

mod edit;
mod list;
pub(crate) mod threads;

pub(crate) use edit::{NewRow, insert, rename, reparent, see};
pub use list::{ListQuery, Outline, Page, View};
pub(crate) use list::{list, one, outline, several};

use crate::{Completion, CompletionKind, Settings};
use base::{Millis, SessionId, TaskId};
use harness::{Json, Saved, Selection};
use std::sync::Arc;
use store::{Connection, Outcome};

/// One conversation in a list, with its live status.
#[derive(Clone, Debug)]
pub struct Row {
    pub id: SessionId,
    pub task: TaskId,
    /// `None` until someone or something names it.
    pub name: Option<String>,
    pub named_by: NamedBy,
    pub parent: Option<SessionId>,
    /// Its place among those with the same parent, smallest first.
    pub order: i64,
    /// The conversation that handed it work. Independent of nesting.
    pub delegated_by: Option<Brief>,
    pub harness: String,
    pub selection: Selection,
    pub status: Status,
    /// Detached commands still running, whatever the status.
    pub commands: usize,
    /// What it is doing. Changes often and is not announced by itself.
    pub activity: Option<Arc<crate::Activity>>,
    /// Never given to an agent. Otherwise it can only be archived.
    pub can_delete: bool,
    pub children: Children,
    pub completion: Option<Completion>,
    pub archived_at: Option<Millis>,
    pub created_at: Millis,
    pub updated_at: Millis,
}

/// Enough to show a conversation someone refers to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Brief {
    pub id: SessionId,
    pub task: TaskId,
    pub name: Option<String>,
    pub harness: String,
    pub selection: Selection,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NamedBy {
    Auto,
    Person,
    Agent,
}

impl NamedBy {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Person => "person",
            Self::Agent => "agent",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    /// Nothing was sent yet.
    New,
    /// Prompts wait for a person to resume.
    Queued,
    Running,
    /// The agent needs a decision.
    Waiting,
    /// The last turn failed or was lost, and nobody has looked.
    Failed,
    /// Finished, and nobody has looked.
    Unseen,
    Done,
    Archived,
}

/// One priority order for the sidebar and the workspace directory. A detached
/// command alone leaves the conversation's completion visible.
impl Status {
    fn current(
        self,
        archived: bool,
        pulse: Option<&Pulse>,
        completion: Option<Completion>,
        queued: bool,
    ) -> Self {
        let missed = completion.filter(|completion| !completion.seen);
        match (pulse.and_then(|pulse| pulse.status), missed.map(|completion| completion.kind)) {
            _ if archived => Self::Archived,
            (Some(status), _) => status,
            (None, Some(CompletionKind::Failed | CompletionKind::Interrupted)) => Self::Failed,
            _ if queued => Self::Queued,
            (None, Some(CompletionKind::Done)) => Self::Unseen,
            (None, None) => self,
        }
    }
}

/// Open conversations nested under one.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Children {
    pub total: usize,
    pub running: usize,
    pub waiting: usize,
    pub failed: usize,
    pub unseen: usize,
    /// Those that archiving the group would stop. Consent names them.
    pub live: Vec<SessionId>,
}

/// The live part of a row. Only conversations doing something have one.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Pulse {
    pub task: TaskId,
    /// `None` when only detached commands are left.
    pub status: Option<Status>,
    pub commands: usize,
    pub activity: Arc<crate::Activity>,
}

impl Pulse {
    /// Whether a list would draw both the same.
    pub fn looks_like(&self, other: &Self) -> bool {
        self.status == other.status && self.commands == other.commands
    }
}

/// What the actor of a conversation starts from.
pub(crate) struct Facts {
    pub task: TaskId,
    pub harness: String,
    pub native_id: Option<String>,
    pub native_state: Option<Json>,
    pub cwd: Option<String>,
    pub settings: Settings,
    pub started: bool,
    pub named: bool,
    pub paused: bool,
    pub completion: Option<Completion>,
    /// Why the last turn failed, if it did.
    pub failure: Option<String>,
    pub archived: bool,
    pub delegated: bool,
    /// It handed work to others, or still has to hear about some.
    pub delegates: bool,
}

impl Facts {
    pub fn load(db: &Connection, id: SessionId) -> Outcome<Self> {
        Ok(db
            .prepare_cached(
                "SELECT task_id, harness, native_id, native_state, cwd, settings_revision,
                        selection, permission_mode, plan, started_at IS NOT NULL,
                        name IS NOT NULL, queue_paused, completed_at, completed_kind, seen_at,
                        archived_at IS NOT NULL, delegated_by IS NOT NULL,
                        EXISTS (SELECT 1 FROM delegation WHERE caller_id = session.id),
                        completed_error
                 FROM session WHERE id = ?1",
            )?
            .query_row([id.get()], |row| {
                let harness: String = row.get(1)?;
                // Imported conversations and older sessions can have no saved mode.
                let permission_mode = row
                    .get::<_, Option<String>>(7)?
                    .or_else(|| crate::choice::default_permission_mode(&harness));
                Ok(Self {
                    task: TaskId::from_row(row.get(0)?),
                    harness,
                    native_id: row.get(2)?,
                    native_state: row.get::<_, Option<String>>(3)?.and_then(|text| json(&text)),
                    cwd: row.get(4)?,
                    settings: Settings {
                        revision: row.get(5)?,
                        selection: selection(&row.get::<_, String>(6)?),
                        permission_mode,
                        plan: row.get(8)?,
                    },
                    started: row.get(9)?,
                    named: row.get(10)?,
                    paused: row.get(11)?,
                    completion: completion(row.get(12)?, row.get(13)?, row.get(14)?),
                    archived: row.get(15)?,
                    delegated: row.get(16)?,
                    delegates: row.get(17)?,
                    failure: row.get(18)?,
                })
            })?)
    }

    /// Where its history is, if the agent ever named the conversation.
    pub fn saved(&self) -> Option<Saved> {
        Some(Saved {
            native_id: self.native_id.clone()?,
            state: self.native_state.clone(),
            cwd: self.cwd.clone()?.into(),
        })
    }
}

fn json(text: &str) -> Option<Json> {
    serde_json::from_str::<Box<serde_json::value::RawValue>>(text)
        .ok()
        .map(|raw| Json::from_raw(&raw))
}

/// Unreadable settings leave the choice to the agent, like missing ones.
fn selection(text: &str) -> Selection {
    serde_json::from_str(text).unwrap_or_default()
}

fn completion(at: Option<i64>, kind: Option<String>, seen: Option<i64>) -> Option<Completion> {
    let at = at?;
    Some(Completion {
        at: Millis(at),
        kind: CompletionKind::read(kind.as_deref().unwrap_or("done")),
        seen: seen.is_some_and(|seen| seen >= at),
    })
}
