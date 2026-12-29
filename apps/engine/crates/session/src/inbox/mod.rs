//! Managed work lives beside ordinary conversations. The actor owns the running
//! turn, this module owns the promise, who can act on it and why to run a turn.
//! Only the authenticated workspace API may call the user command surface.
mod actions;
mod commands;
mod context;
mod dispatch;
mod ledger;
mod mcp;
mod reads;

pub use commands::{Command, Request};
pub(crate) use dispatch::{ended, recover, started, uncertain};
pub use reads::Query;

use crate::Sessions;
use base::{Error, Result, SessionId, TaskId};
use serde::{Deserialize, Serialize};
use store::{Connection, OptionalExtension, Outcome, params};

/// A point-in-time comparison captured by the host. A snapshot proves what
/// was available in the checkout, never that a claimed test actually ran.
#[derive(Debug)]
pub struct Candidate {
    pub base: String,
    pub tree: String,
    pub changed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    Main,
    Lead,
    Worker,
    Revoked,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Intent {
    Question,
    Reply,
    Inform,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Action {
    Delegate {
        title: String,
        brief: String,
    },
    Send {
        target: i64,
        intent: Intent,
        text: String,
        reply_to: Option<i64>,
    },
    Record {
        subject: String,
        finding: String,
        #[serde(default)]
        evidence: String,
        #[serde(default)]
        depends_on: Vec<i64>,
        #[serde(default)]
        update_brief: bool,
    },
    Ask {
        question: String,
        #[serde(default)]
        choices: Vec<String>,
        recommendation: String,
        affected: String,
    },
    ResumeWhen {
        target: i64,
        after: i64,
        #[serde(default)]
        cancel: bool,
        timeout_seconds: Option<i64>,
    },
    Present {
        output: String,
        #[serde(default)]
        evidence: String,
        #[serde(default)]
        gaps: String,
        #[serde(default)]
        based_on: Vec<i64>,
    },
    Handoff {
        brief: String,
    },
}

impl Sessions {
    /// Distinguish an ordinary session from a retired or paused managed one.
    /// The latter must never fall back to ordinary MCP permissions.
    pub async fn inbox_access(&self, id: SessionId) -> Result<Option<Access>> {
        self.0.store.read(move |db| access(db, id)).await
    }

    pub async fn inbox_task_managed(&self, task: TaskId) -> Result<bool> {
        self.0.store.read(move |db| crate::managed::reserved(db, task)).await
    }

    pub async fn inbox_candidate(
        &self,
        id: SessionId,
        result: i64,
    ) -> Result<(TaskId, String, String)> {
        self.0
            .store
            .read(move |db| {
                let from = ledger::actor(db, id)?;
                Ok(db.query_row(
                    "SELECT o.task_id,e.base_commit,e.candidate FROM inbox_event e
                 JOIN inbox_outcome o ON o.id=e.outcome_id
                 WHERE e.id=?1 AND e.kind='result' AND o.project_id=?2 AND e.candidate IS NOT NULL
                 AND o.state<>'stopped' AND (o.id=?3 OR o.parent_id=?3 OR ?4='lead')",
                    params![result, from.project, from.id, from.role],
                    |r| Ok((TaskId::from_row(r.get(0)?), r.get(1)?, r.get(2)?)),
                )?)
            })
            .await
    }
}

fn access(db: &Connection, id: SessionId) -> Outcome<Option<Access>> {
    Ok(db
        .query_row(
            "SELECT m.role, m.active AND o.owner_id=m.session_id AND m.generation=o.generation
             AND o.state IN ('active','ready') AND t.state='ready' AND s.archived_at IS NULL
             AND m.role=o.role AND s.harness='codex' AND s.task_id=o.task_id
             AND p.archived_at IS NULL AND (o.role='main' OR p.id=o.project_id)
             FROM inbox_member m JOIN inbox_outcome o ON o.id=m.outcome_id
             JOIN session s ON s.id=m.session_id JOIN task t ON t.id=s.task_id
             JOIN repo r ON r.id=t.repo_id JOIN project p ON p.id=r.project_id WHERE m.session_id=?1",
            [id.get()],
            |row| {
                Ok(match (row.get::<_, String>(0)?.as_str(), row.get::<_, bool>(1)?) {
                    ("main", true) => Access::Main,
                    ("lead", true) => Access::Lead,
                    ("worker", true) => Access::Worker,
                    _ => Access::Revoked,
                })
            },
        )
        .optional()?)
}

/// A background return, checkpoint or revoked attempt must never produce
/// a "New reply" badge on the ordinary task outline.
pub(crate) fn personal_turn(
    db: &Connection,
    session: SessionId,
    prompt: Option<&str>,
) -> Outcome<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM inbox_delivery d JOIN inbox_outcome o ON o.id=d.outcome_id
           WHERE d.id=?1 AND d.session_id=?2 AND d.purpose='user' AND d.revision=o.revision
           AND d.generation=o.generation AND o.owner_id=d.session_id AND d.handoff IS NULL)",
        params![prompt, session.get()],
        |row| row.get(0),
    )?)
}

fn invalid_state() -> Error {
    Error::conflict(
        "This work changed. Review the current owner, decision and result before continuing.",
    )
    .code("inbox-changed")
}

fn check_text(text: &str, limit: usize) -> Result<()> {
    if text.trim().is_empty() || text.contains('\0') || base::utf16_len(text) > limit {
        return Err(Error::invalid(format!("Use 1 to {limit} characters.")));
    }
    Ok(())
}
