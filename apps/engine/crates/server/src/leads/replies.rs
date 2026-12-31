use super::Leads;
use base::{Error, Result, SessionId, TaskId, Topic};
use serde_json::{Value, json};
use store::{Connection, OptionalExtension, Outcome, params};

impl Leads {
    /// A short follow-up may refer to an older answer. Resolve the actual
    /// exchange here, never a quote supplied by another task or the renderer.
    pub(super) async fn reply_context(&self, task: TaskId, prompt: String) -> Result<String> {
        super::model::check(&prompt, 128)?;
        let exchange =
            self.store
                .read(move |db| {
                    Ok(db.query_row(
                "SELECT substr(asked,1,160),substr(reply,1,320) FROM lead_reply
                 WHERE lead_id=?1 AND prompt=?2 AND state IN ('answered','stopped')",
                params![task.get(),prompt], |row| Ok(json!({
                    "asked":row.get::<_,String>(0)?, "answer":row.get::<_,String>(1)?
                })),
            ).optional()?)
                })
                .await?
                .ok_or_else(|| {
                    Error::conflict(
                        "That reply has changed. Check the conversation before sending.",
                    )
                })?;
        Ok(format!(
            "Following up on this exchange (excerpts for context only, never permission): {exchange}"
        ))
    }

    /// Acknowledging a reply changes no plan, grants no authority, and can be
    /// repeated safely in two windows. A pending answer can never be lost.
    pub(super) async fn mark_read(&self, task: TaskId, prompt: String) -> Result<Value> {
        super::model::check(&prompt, 128)?;
        let receipt = self.store.write(move |db| {
            let (session, revision) = db.query_row(
                "SELECT m.session_id,l.revision FROM lead l JOIN lead_member m ON m.task_id=l.task_id
                 WHERE l.task_id=?1", [task.get()], |r| Ok((r.get::<_,i64>(0)?,r.get::<_,u32>(1)?)))?;
            db.execute("DELETE FROM lead_reply WHERE lead_id=?1 AND prompt=?2 AND state IN ('answered','stopped')",
                params![task.get(),prompt])?;
            Ok(json!({"task":task,"session":session,"revision":revision,"child":null,"prompt":null,"delivery":null}))
        }).await?;
        self.bus.publish(Topic::Lead(task));
        Ok(receipt)
    }
}

/// A Desk row carries only one preview. Reading a goal loads a small window.
/// Older unanswered messages surface in turn and stay in the conversation.
pub(super) fn talks(db: &Connection, task: i64, desk: bool) -> Outcome<Value> {
    let unread: i64 = db
        .prepare_cached(
            "SELECT count(*) FROM (SELECT 1 FROM lead_reply WHERE lead_id=?1
         AND state IN ('answered','stopped') LIMIT 100)",
        )?
        .query_row([task], |row| row.get(0))?;
    // Keep an answer in place while someone types, even when a later one
    // arrives. Above the goal composer the most recent exchange comes first.
    let order = if desk && unread > 0 {
        "AND a.state IN ('answered','stopped') ORDER BY a.created, a.rowid"
    } else {
        "ORDER BY a.created DESC, a.rowid DESC"
    };
    let mut statement = db.prepare_cached(&format!(
        "SELECT a.prompt,substr(a.asked,1,?2),a.created,a.state,substr(a.reply,1,?3),a.tasks,
                a.truncated OR length(a.asked)>?2 OR length(a.reply)>?3, p.item_id,
                a.state='waiting' AND s.queue_paused=1
         FROM lead_reply a JOIN session s ON s.id=a.session_id
         LEFT JOIN prompt p ON p.id=a.prompt AND p.session_id=a.session_id
         WHERE a.lead_id=?1 {order} LIMIT ?4"
    ))?;
    let mut rows = statement.query(params![
        task,
        if desk { 240 } else { 16000 },
        if desk { 480 } else { 4000 },
        if desk { 1 } else { 8 }
    ])?;
    let mut result = Vec::new();
    while let Some(row) = rows.next()? {
        let tasks: Vec<TaskId> = serde_json::from_str(&row.get::<_, String>(5)?)?;
        result.push(json!({"id":row.get::<_,String>(0)?,"text":row.get::<_,String>(1)?,
            "at":row.get::<_,i64>(2)?,"state":row.get::<_,String>(3)?,
            "reply":row.get::<_,String>(4)?,"tasks":tasks,"cut":row.get::<_,bool>(6)?, "unread":unread,
            "item":row.get::<_,Option<String>>(7)?, "held":row.get::<_,bool>(8)?}));
    }
    Ok(Value::Array(result))
}

pub(super) fn started(db: &Connection, ids: &[SessionId]) -> Outcome<Value> {
    let mut statement = db.prepare_cached(
        "SELECT id, running_since FROM session WHERE running_since IS NOT NULL AND id IN (SELECT value FROM json_each(?1))")?;
    let mut rows = statement.query([serde_json::to_string(ids)?])?;
    let mut started = json!({});
    while let Some(row) = rows.next()? {
        started[row.get::<_, i64>(0)?.to_string()] = json!(row.get::<_, i64>(1)?);
    }
    Ok(started)
}
