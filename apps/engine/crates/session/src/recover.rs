//! What an earlier run of the engine left behind.

use crate::hub::Hub;
use base::{Millis, Result};
use std::path::PathBuf;
use store::{Outcome, Transaction, params};

/// Receipts answer repeated sends for this long.
const KEPT: i64 = 30 * 24 * 3600 * 1000;

/// Settle what can no longer be settled by events. No agent of the earlier run
/// is connected, so nothing is running, whatever the rows say.
///
/// * A prompt that was being handed over is unconfirmed. It is never resent.
/// * A turn that was running is interrupted, and not seen yet by anyone.
/// * Every queue waits for a person. The world may have changed since, and
///   nothing should start because an application was opened.
/// * Delegated work whose turn was lost has failed, unless the child had given
///   its answer. The caller hears of it when a person resumes the caller.
pub(crate) async fn run(hub: &Hub) -> Result<()> {
    hub.store.write(settle).await?;
    let images = hub.images.clone();
    let open = hub.store.read(move |db| {
        let mut bodies = db.prepare(
            "SELECT json_extract(image.value, '$.file') FROM prompt, json_each(body, '$.images') image
             WHERE body IS NOT NULL",
        )?;
        let files = bodies.query_map([], |row| row.get::<_, String>(0))?;
        let mut open = rustc_hash::FxHashSet::default();
        for file in files {
            open.extend(images.path(&file?).parent().map(PathBuf::from));
        }
        Ok(open)
    });
    hub.images.sweep(open.await?).await;
    Ok(())
}

fn settle(db: &Transaction<'_>) -> Outcome<()> {
    let now = Millis::now().0;
    let doubt = "Elevenex stopped before the agent confirmed this message.";
    let lost = "Elevenex stopped while this was in progress.";
    // In this order: each step reads what the next one clears.
    db.execute(
        "UPDATE session SET queue_paused = 1 WHERE queue_paused = 0 AND (
           running_since IS NOT NULL
           OR id IN (SELECT session_id FROM prompt WHERE body IS NOT NULL
                       AND state IN ('queued', 'pending'))
           OR id IN (SELECT caller_id FROM delegation WHERE reported_at IS NULL))",
        [],
    )?;
    db.execute(
        "UPDATE session SET started_at = ?1 WHERE started_at IS NULL AND id IN (
           SELECT session_id FROM prompt WHERE body IS NOT NULL AND state = 'pending')",
        [now],
    )?;
    db.execute(
        "UPDATE delegation SET state = 'failed', result = ?2, settled_at = ?1
         WHERE state = 'starting' AND prompt_id IN (
           SELECT id FROM prompt WHERE body IS NOT NULL AND state = 'pending')",
        params![now, doubt],
    )?;
    db.execute(
        "UPDATE delegation SET state = CASE WHEN result IS NULL THEN 'failed' ELSE 'done' END,
                result = coalesce(result, ?2), ask_id = NULL, settled_at = ?1
         WHERE state IN ('running', 'waiting')",
        params![now, lost],
    )?;
    db.execute(
        "UPDATE prompt SET state = 'unconfirmed', error = ?2, settled_at = ?1
         WHERE body IS NOT NULL AND state = 'pending'",
        params![now, doubt],
    )?;
    // Managed work resumes only from a new, authorized Inbox delivery. A
    // second copy in the ordinary queue must never wake on the next send.
    db.execute(
        "UPDATE prompt SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE state END,
                           body=NULL, settled_at=coalesce(settled_at,?1)
         WHERE body IS NOT NULL AND state IN ('queued','failed','unconfirmed')
         AND session_id IN (SELECT session_id FROM inbox_member)",
        [now],
    )?;
    db.execute(
        "UPDATE session SET running_since = NULL, completed_kind = 'interrupted', completed_error = NULL,
                completed_at = max(?1, coalesce(completed_at, 0) + 1), updated_at = ?1
         WHERE running_since IS NOT NULL",
        [now],
    )?;
    // What was never delivered stays until a person dismisses it.
    db.execute("DELETE FROM prompt WHERE settled_at < ?1 AND body IS NULL", [now - KEPT])?;
    Ok(())
}
