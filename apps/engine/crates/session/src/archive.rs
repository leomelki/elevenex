//! Putting conversations away, bringing them back, and releasing a task's
//! checkout.

use crate::{
    Sessions,
    actor::{Command, Then},
    hub::Hub,
};
use base::{Error, Millis, ResourceKind, Result, SessionId, TaskId, TaskResource};
use futures_util::future::join_all;
use std::{pin::Pin, sync::Arc};
use store::{OptionalExtension, Transaction, params};

/// What a person agreed to when archiving.
#[derive(Clone, Debug, Default)]
pub struct Consent {
    /// Stop the conversation if it is running.
    pub stop: bool,
    /// Archive the conversations nested under it too. Without this they move
    /// to the top level.
    pub children: bool,
    /// Nested conversations that may be stopped, from [`crate::Children::live`].
    /// One that began since then is not stopped by surprise.
    pub stop_children: Vec<SessionId>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArchivedBy {
    Person,
    Agent(SessionId),
    Task,
}

/// Lets actors appear again, however archiving ends.
struct Closing<'a>(&'a Hub, Vec<SessionId>);
impl Drop for Closing<'_> {
    fn drop(&mut self) {
        self.0.reopen_sessions(&self.1);
    }
}

impl Sessions {
    /// Block a new turn without killing the reporting agent mid-tool-call.
    pub fn hold_after_report(&self, task: TaskId) {
        for session in self.0.reserve(task, None) {
            // A reminder to report may be on its way.
            self.0.nudge(session, Command::Wake);
        }
    }

    /// Fence dispatch first, then wait for every other agent and its detached
    /// work to leave. Unlike closing a task, this preserves open conversations.
    pub async fn reserve_checkout(&self, task: TaskId, writer: Option<SessionId>) -> Result<()> {
        let leaving = self.0.reserve(task, writer);
        self.leave(&leaving, Then::Stay).await
    }

    /// Archive a conversation and end its agent. Refused with `confirm-stop`
    /// if something runs that `consent` does not cover. From the moment this
    /// succeeds no prompt is accepted, and none was in between.
    pub async fn archive(&self, id: SessionId, consent: Consent, by: ArchivedBy) -> Result<()> {
        let hub = &self.0;
        let children = consent.children;
        let (task, group) = hub
            .store
            .read(move |db| {
                let (task, archived): (i64, bool) = db
                    .prepare_cached(
                        "SELECT task_id, archived_at IS NOT NULL FROM session WHERE id = ?1",
                    )?
                    .query_row([id.get()], |row| Ok((row.get(0)?, row.get(1)?)))?;
                let mut group = if archived { vec![] } else { vec![id] };
                if children && !archived {
                    let mut open = db.prepare_cached(
                        "SELECT id FROM session WHERE parent_id = ?1 AND archived_at IS NULL",
                    )?;
                    for child in open.query_map([id.get()], |row| row.get(0))? {
                        group.push(SessionId::from_row(child?));
                    }
                }
                Ok((TaskId::from_row(task), group))
            })
            .await?;
        if group.is_empty() {
            return Ok(());
        }
        let alive = hub.close_sessions(&group)?;
        let _closing = Closing(hub, group.clone());
        let mut held = Vec::new();
        for session in alive {
            let agreed =
                if session == id { consent.stop } else { consent.stop_children.contains(&session) };
            match hub.ask(session, |reply| Command::Hold { consent: agreed, reply }).await {
                Ok(()) => held.push(session),
                // It ended by itself in the meantime.
                Err(error) if error.has_code("session-closing") => {}
                Err(error) => {
                    held.iter().for_each(|held| hub.nudge(*held, Command::Release));
                    return Err(error);
                }
            }
        }
        let ids = group.clone();
        let PutAway { rows, callers } =
            match hub.store.write(move |db| put_away(db, &ids, by)).await {
                Ok(done) => done,
                Err(error) => {
                    held.iter().for_each(|held| hub.nudge(*held, Command::Release));
                    return Err(error);
                }
            };
        self.leave(&held, Then::Archived).await?;
        hub.stir();
        hub.listed(task, rows);
        for caller in callers {
            // One that is archived itself has nothing to be told.
            let _ = hub.tell(caller, Command::News).await;
        }
        Ok(())
    }

    /// End these agents and wait until they are gone.
    async fn leave(&self, ids: &[SessionId], then: Then) -> Result<()> {
        let leaving = ids.iter().map(|id| self.0.ask(*id, |reply| Command::Leave { then, reply }));
        for left in join_all(leaving).await {
            match left {
                // It retired before it was asked, so it had no agent.
                Err(error) if !error.has_code("session-closing") => return Err(error),
                _ => {}
            }
        }
        Ok(())
    }

    /// Bring an archived conversation back, under its parent if that is open.
    /// Its queue is still there and waits to be resumed.
    pub async fn restore(&self, id: SessionId) -> Result<()> {
        let hub = &self.0;
        let task = self.row(id).await?.task;
        hub.place(task).await?;
        let restored = hub.store.write(move |db| {
            let parent = "SELECT parent_id FROM session s WHERE s.id = ?1 AND EXISTS (
                            SELECT 1 FROM session p WHERE p.id = s.parent_id AND p.archived_at IS NULL
                              AND p.parent_id IS NULL)";
            Ok(db.execute(
                &format!(
                    "UPDATE session SET archived_at = NULL, archived_by = NULL, updated_at = ?2,
                            queue_paused = 1, parent_id = ({parent})
                     WHERE id = ?1 AND archived_at IS NOT NULL"
                ),
                [id.get(), Millis::now().0],
            )? == 1)
        });
        if restored.await? {
            hub.inform(id, |reply| Command::Restored { reply }).await;
            hub.listed(task, [id]);
        }
        Ok(())
    }

    /// Delete a conversation that no agent was ever given. Any other can only
    /// be archived: the agent keeps its history, and so do we.
    pub async fn delete(&self, id: SessionId) -> Result<()> {
        let hub = &self.0;
        let alive = hub.close_sessions(&[id])?;
        let _closing = Closing(hub, vec![id]);
        for session in &alive {
            match hub.ask(*session, |reply| Command::Hold { consent: false, reply }).await {
                Err(error) if !error.has_code("session-closing") => return Err(error),
                _ => {}
            }
        }
        let deleted = hub.store.write(move |db| {
            Ok(db
                .prepare_cached(
                    "DELETE FROM session WHERE id = ?1 AND started_at IS NULL AND NOT EXISTS (
                       SELECT 1 FROM prompt WHERE session_id = ?1
                         AND state IN ('pending', 'accepted', 'unconfirmed'))
                     RETURNING task_id, parent_id",
                )?
                .query_row([id.get()], |row| {
                    let parent: Option<i64> = row.get(1)?;
                    Ok((TaskId::from_row(row.get(0)?), parent.map(SessionId::from_row)))
                })
                .optional()?)
        });
        let Some((task, parent)) = deleted.await? else {
            alive.iter().for_each(|session| hub.nudge(*session, Command::Release));
            return Err(Error::conflict("This conversation has started. Archive it instead.")
                .code("already-started"));
        };
        self.leave(&alive, Then::Gone).await?;
        hub.listed(task, parent.into_iter().chain([id]));
        Ok(())
    }
}

struct PutAway {
    /// Whose rows look different now.
    rows: Vec<SessionId>,
    /// Who has to hear that work they gave away has ended.
    callers: Vec<SessionId>,
}

/// Everything that archiving a group means, at once.
fn put_away(db: &Transaction<'_>, group: &[SessionId], by: ArchivedBy) -> store::Outcome<PutAway> {
    let ids: Vec<_> = group.iter().map(|id| id.to_string()).collect();
    let (ids, now) = (format!("[{}]", ids.join(",")), Millis::now().0);
    let (name, agent) = match by {
        ArchivedBy::Person => ("person", None),
        ArchivedBy::Agent(session) => ("agent", Some(session.get())),
        ArchivedBy::Task => ("task", None),
    };
    db.execute(
        "UPDATE session SET archived_at = ?2, archived_by = ?3, updated_at = ?2
         WHERE id IN (SELECT value FROM json_each(?1)) AND archived_at IS NULL",
        params![ids, now, name],
    )?;
    // An open conversation never has an archived parent.
    let mut rows = group.to_vec();
    let mut lifted = db.prepare_cached(
        "UPDATE session SET parent_id = NULL
         WHERE parent_id IN (SELECT value FROM json_each(?1)) AND archived_at IS NULL
         RETURNING id",
    )?;
    for id in lifted.query_map([&ids], |row| row.get(0))? {
        rows.push(SessionId::from_row(id?));
    }
    // Nobody will tell the archived ones anything any more.
    db.execute(
        "UPDATE delegation SET reported_at = ?2
         WHERE caller_id IN (SELECT value FROM json_each(?1)) AND reported_at IS NULL",
        params![ids, now],
    )?;
    // What they still owed ends here, and whoever waits for it hears so.
    let mut owed = db.prepare_cached(
        "UPDATE delegation SET state = 'cancelled', ask_id = NULL, settled_at = ?2,
                result = 'The conversation was archived.',
                reported_at = CASE WHEN caller_id = ?3 THEN ?2 ELSE reported_at END
         WHERE child_id IN (SELECT value FROM json_each(?1)) AND settled_at IS NULL
         RETURNING CASE WHEN reported_at IS NULL THEN caller_id END",
    )?;
    let callers = owed.query_map(params![ids, now, agent], |row| row.get::<_, Option<i64>>(0))?;
    let mut waiting: Vec<_> =
        callers.collect::<Result<Vec<_>, _>>()?.into_iter().flatten().collect();
    waiting.sort_unstable();
    waiting.dedup();
    Ok(PutAway { rows, callers: waiting.into_iter().map(SessionId::from_row).collect() })
}

/// What `work` stops before it reuses a checkout.
impl TaskResource for Sessions {
    fn kind(&self) -> ResourceKind {
        ResourceKind::Conversations
    }

    fn running(&self, task: TaskId) -> usize {
        self.0.pulses(Some(task)).len()
    }

    fn stop(&self, task: TaskId) -> Pin<Box<dyn Future<Output = Result<()>> + Send + '_>> {
        Box::pin(async move {
            // Idle agents run in the checkout as well, so all of them go.
            let actors = self.0.close_task(task);
            self.leave(&actors, Then::Stay).await
        })
    }

    fn resume(&self, task: TaskId) {
        self.0.reopen_task(task);
    }
}

#[expect(dead_code, reason = "states that the service can be registered with `work`")]
fn is_a_resource(sessions: Sessions) -> Arc<dyn TaskResource> {
    Arc::new(sessions)
}
