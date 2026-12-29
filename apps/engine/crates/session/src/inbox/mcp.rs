//! Grant checks for tool discovery and dispatch. Check all ordinary destinations
//! in one store read, including lists of mentions, before exposing a transcript.

use super::{Access, access};
use crate::{ListQuery, Page, Sessions, managed, row};
use base::{Result, SessionId, TaskId};
use rustc_hash::FxHashSet;
use store::{OptionalExtension, params};

impl Sessions {
    /// An owner only has tools for the duration of a current delivery. In
    /// particular a pending handoff closes its tools before the turn ends.
    pub async fn mcp_access(&self, id: SessionId) -> Result<Option<Access>> {
        self.0
            .store
            .read(move |db| {
                let session = db
                    .prepare_cached(
                        "SELECT s.task_id, m.session_id IS NOT NULL FROM session s
                         LEFT JOIN inbox_member m ON m.session_id=s.id
                         WHERE s.id=?1 AND s.archived_at IS NULL",
                    )?
                    .query_row([id.get()], |row| Ok((TaskId::from_row(row.get(0)?), row.get::<_, bool>(1)?)))
                    .optional()?;
                let Some((task, member)) = session else { return Ok(Some(Access::Revoked)) };
                if !member {
                    return Ok(managed::reserved(db, task)?.then_some(Access::Revoked));
                }
                let grant = access(db, id)?.unwrap_or(Access::Revoked);
                if !matches!(grant, Access::Lead | Access::Worker) {
                    return Ok(Some(grant));
                }
                let mut delivery = db.prepare_cached(
                    "SELECT 1 FROM inbox_delivery d JOIN inbox_outcome o ON o.id=d.outcome_id
                     JOIN inbox_member m ON m.session_id=d.session_id AND m.outcome_id=o.id
                     WHERE d.session_id=?1 AND d.state IN ('sending','accepted') AND d.handoff IS NULL
                       AND d.revision=o.revision AND d.generation=o.generation AND m.role=o.role
                       AND o.task_id=?2",
                )?;
                let current = delivery.exists(params![id.get(), task.get()])?;
                Ok(Some(if current { grant } else { Access::Revoked }))
            })
            .await
    }

    pub async fn ordinary_mcp_allowed(
        &self,
        caller: SessionId,
        task: Option<TaskId>,
        targets: Vec<SessionId>,
        closing: bool,
    ) -> Result<bool> {
        if targets.len() > 26 {
            return Ok(false);
        }
        self.0
            .store
            .read(move |db| {
                let mut session = db.prepare_cached(
                    "SELECT s.task_id, m.session_id IS NOT NULL FROM session s
                 LEFT JOIN inbox_member m ON m.session_id=s.id WHERE s.id=?1",
                )?;
                let mut checked = FxHashSet::default();
                for id in std::iter::once(caller).chain(targets) {
                    let info = session.query_row([id.get()], |r| Ok((TaskId::from_row(r.get(0)?), r.get::<_, bool>(1)?))).optional()?;
                    let Some((at, member)) = info else {
                        // A missing destination has its usual tool-specific result.
                        if id == caller {
                            return Ok(false);
                        }
                        continue;
                    };
                    if member || (checked.insert(at) && managed::reserved(db, at)?) {
                        return Ok(false);
                    }
                }
                if let Some(task) = task {
                    if !checked.contains(&task) && managed::reserved(db, task)? {
                        return Ok(false);
                    }
                    // Main can be hosted on an ordinary task. It uses no files,
                    // but an agent must not close that task to interrupt Main.
                    if closing
                        && db
                            .prepare_cached(
                                "SELECT 1 FROM inbox_outcome o JOIN inbox_delivery d ON d.outcome_id=o.id
                     WHERE o.task_id=?1 AND o.role='main' AND d.state IN ('waiting','sending','accepted') LIMIT 1",
                            )?
                            .exists([task.get()])?
                    {
                        return Ok(false);
                    }
                }
                Ok(true)
            })
            .await
    }

    /// Keep a private Main or a retired owner out of ordinary tool results.
    /// The cursor still covers the full bounded page.
    pub async fn ordinary_mcp_list(&self, query: ListQuery) -> Result<Page> {
        let live = self.0.pulses(Some(query.task));
        self.0
            .store
            .read(move |db| {
                let mut page = row::list(db, &query, &live)?;
                let ids = page.rows.iter().chain(&page.parents).map(|row| row.id).collect::<Vec<_>>();
                let mut members = db.prepare_cached("SELECT session_id FROM inbox_member WHERE session_id IN (SELECT value FROM json_each(?1))")?;
                let rows = members.query_map(params![serde_json::to_string(&ids)?], |row| Ok(SessionId::from_row(row.get(0)?)))?;
                let hidden = rows.collect::<Result<FxHashSet<_>, _>>()?;
                page.rows.retain(|row| !hidden.contains(&row.id));
                page.parents.retain(|row| !hidden.contains(&row.id));
                Ok(page)
            })
            .await
    }
}
