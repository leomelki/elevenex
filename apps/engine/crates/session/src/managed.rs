//! The actor's side of the Inbox grant. Membership survives revocation. A
//! dedicated owner never becomes an ordinary, unrestricted conversation.

use base::{Error, SessionId, TaskId};
use harness::ManagedAccess;
use store::{Connection, OptionalExtension, Outcome, params};

pub(crate) fn locked() -> Error {
    Error::forbidden("Manage this conversation through Inbox.").code("managed-session")
}

pub(crate) fn access(db: &Connection, id: SessionId) -> Outcome<Option<ManagedAccess>> {
    let role: Option<String> = db
        .prepare_cached("SELECT role FROM inbox_member WHERE session_id=?1")?
        .query_row([id.get()], |row| row.get(0))
        .optional()?;
    match role.as_deref() {
        Some("main") => Ok(Some(ManagedAccess::Synthesis)),
        Some("lead" | "worker") => Ok(Some(ManagedAccess::Workspace)),
        Some(_) => Err(locked().into()),
        None => Ok(None),
    }
}

pub(crate) fn ordinary(db: &Connection, id: SessionId) -> Outcome<()> {
    if access(db, id)?.is_some() {
        return Err(locked().into());
    }
    Ok(())
}

/// Reservation starts while the dedicated task is being provisioned, before
/// the owner exists. Stop cannot open it to another writer until the previous
/// process has actually stopped. Main uses no checkout.
pub(crate) fn reserved(db: &Connection, task: TaskId) -> Outcome<bool> {
    Ok(db.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM task t WHERE t.id=?1 AND (
           EXISTS(SELECT 1 FROM inbox_outcome WHERE task_id=t.id AND role<>'main' AND state<>'stopped')
           OR (json_extract(t.setup,'$.managed')=1 AND NOT EXISTS
               (SELECT 1 FROM inbox_outcome WHERE task_id=t.id AND role<>'main'))
           OR EXISTS(SELECT 1 FROM session s JOIN inbox_member m ON m.session_id=s.id
                     WHERE s.task_id=t.id AND m.role<>'main' AND s.running_since IS NOT NULL)))"
    )?.query_row([task.get()], |row| row.get(0))?)
}

pub(crate) fn ordinary_writer(db: &Connection, task: TaskId) -> Outcome<()> {
    if reserved(db, task)? {
        return Err(Error::conflict(
            "An Inbox owner holds this checkout. Send it a message or use an isolated task.",
        )
        .code("inbox-writer")
        .into());
    }
    Ok(())
}

/// Rechecked in the transaction which records handover, after potentially
/// slow checkout, provider startup and pre-turn capture.
pub(crate) fn guard(
    db: &Connection,
    session: SessionId,
    task: TaskId,
    managed: Option<ManagedAccess>,
    prompt: Option<&str>,
) -> Outcome<()> {
    let Some(access) = managed else {
        ordinary(db, session)?;
        return ordinary_writer(db, task);
    };
    let main = access == ManagedAccess::Synthesis;
    let current: bool = db
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM inbox_delivery d
           JOIN inbox_outcome o ON o.id=d.outcome_id
           JOIN inbox_member m ON m.session_id=d.session_id AND m.outcome_id=o.id
           JOIN session s ON s.id=m.session_id JOIN task t ON t.id=s.task_id
           JOIN repo r ON r.id=t.repo_id JOIN project p ON p.id=r.project_id
           WHERE d.id=?1 AND d.session_id=?2 AND d.state='sending' AND d.handoff IS NULL
             AND s.task_id=?3 AND o.task_id=t.id AND t.state='ready' AND s.archived_at IS NULL
             AND s.harness='codex' AND p.archived_at IS NULL AND (?4 OR p.id=o.project_id)
             AND (m.role='main')=?4 AND m.role=o.role AND m.active=1 AND o.owner_id=s.id
             AND o.state IN ('active','ready') AND o.revision=d.revision
             AND o.generation=d.generation AND o.generation=m.generation)",
        )?
        .query_row(params![prompt, session.get(), task.get(), main], |row| row.get(0))?;
    if !current {
        return Err(Error::conflict(
            "The Inbox delivery is no longer authorized. Review the current work.",
        )
        .code("inbox-changed")
        .into());
    }
    Ok(())
}
