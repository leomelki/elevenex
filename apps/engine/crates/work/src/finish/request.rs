//! A conversation closing its own task: later, when it has said its last word.

use super::{Because, Work};
use crate::task::{FinishRequest, Issue, Row, State};
use base::{Error, Result, SessionId, TaskId};
use store::params;

impl Work {
    /// Close the task once `session`, which works in it, is idle. Only for a
    /// conversation whose person asked for that. `stop` says that the person
    /// also agreed to stop other work; without it, other work refuses this now.
    pub async fn finish_after(&self, id: TaskId, session: SessionId, stop: bool) -> Result<()> {
        let mut others = self.running(id);
        // The one asking is running, or it could not ask.
        let busy = self.0.hooks().is_some_and(|hooks| !hooks.conversations.is_idle(session));
        others.conversations = others.conversations.saturating_sub(usize::from(busy));
        if others.any() && !stop {
            return Err(Error::conflict(format!("{others} still running in this task."))
                .code("running-work"));
        }
        let write = self.0.store.write(move |db| {
            let row = Row::load(db, id)?;
            row.check_open()?;
            let member = "SELECT EXISTS (SELECT 1 FROM session
                          WHERE id = ?1 AND task_id = ?2 AND archived_at IS NULL)";
            if !db.query_row(member, [session.get(), id.get()], |row| row.get(0))? {
                return Err(Error::forbidden("Only a conversation of this task can do that.")
                    .code("other-task")
                    .into());
            }
            if row.state != State::Ready {
                return Err(Error::conflict("Only a task that is ready can be closed later.")
                    .code("task-not-ready")
                    .into());
            }
            let mut request = FinishRequest { id: base::uuid(), session: session.get(), stop };
            match row.finish_request {
                Some(known) if known.session != request.session => {
                    return Err(Error::conflict(
                        "Another conversation has already asked for this task to be closed.",
                    )
                    .code("finish-requested")
                    .into());
                }
                // Asking again may add consent, but does not take it back.
                Some(known) => request.stop |= known.stop,
                None => {}
            }
            db.execute(
                "UPDATE task SET finish_request = ?2, issue = NULL WHERE id = ?1",
                params![id.get(), serde_json::to_string(&request)?],
            )?;
            Ok(())
        });
        write.await?;
        self.0.announce(id);
        Ok(())
    }

    /// Take the request back. False if there is none. Fails once closing has
    /// begun, because then it cannot be stopped.
    pub async fn cancel_finish(&self, id: TaskId, session: SessionId) -> Result<bool> {
        let write = self.0.store.write(move |db| {
            let row = Row::load(db, id)?;
            if matches!(row.state, State::Finishing | State::Finished) {
                return Err(Error::conflict("The task is already being closed.")
                    .code("finish-started")
                    .into());
            }
            match row.finish_request {
                None => Ok(false),
                Some(request) if request.session != session.get() => {
                    Err(Error::forbidden("Another conversation asked for that.")
                        .code("other-session")
                        .into())
                }
                Some(_) => {
                    db.execute("UPDATE task SET finish_request = NULL WHERE id = ?1", [id.get()])?;
                    Ok(true)
                }
            }
        });
        let cancelled = write.await?;
        if cancelled {
            self.0.announce(id);
        }
        Ok(cancelled)
    }

    /// Say that a conversation has nothing left to do: no turn, no queue about
    /// to continue, no detached command. Call it whenever that becomes true.
    pub fn conversation_idle(&self, session: SessionId) {
        let work = self.clone();
        self.0.life.spawn(async move {
            let read = work.0.store.read(move |db| {
                let mut select = db.prepare_cached(
                    "SELECT id, finish_request FROM task WHERE finish_request IS NOT NULL",
                )?;
                let rows = select.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
                let mut asked = Vec::new();
                for row in rows {
                    let (id, json): (i64, String) = row?;
                    let request: FinishRequest = serde_json::from_str(&json)?;
                    if request.session == session.get() {
                        asked.push((TaskId::from_row(id), request));
                    }
                }
                Ok(asked)
            });
            match read.await {
                Ok(asked) => {
                    for (id, request) in asked {
                        work.finish_as_asked(id, request).await;
                    }
                }
                Err(error) => tracing::error!(?error, "a scheduled close was not looked up"),
            }
        });
    }

    pub(crate) async fn finish_as_asked(&self, id: TaskId, request: FinishRequest) {
        let Err(error) = self.finish(id, Because::Asked(request.clone())).await else { return };
        // It will be idle again, or the next start continues.
        if error.has_code("still-working") || error.has_code("closing") {
            return;
        }
        // Not tried again: somebody is using the task, and must not see it
        // disappear at some later moment.
        tracing::info!(?error, task = %id, "a scheduled close did not happen");
        let reason = format!("The task was not closed as asked. {}", error.message());
        let write = self.0.store.write(move |db| {
            let row = Row::load(db, id)?;
            if row.state != State::Ready || row.finish_request.as_ref() != Some(&request) {
                return Ok(false);
            }
            let issue = serde_json::to_string(&Issue::NotFinished { reason })?;
            db.execute(
                "UPDATE task SET finish_request = NULL, issue = ?2 WHERE id = ?1",
                params![id.get(), issue],
            )?;
            Ok(true)
        });
        match write.await {
            Ok(true) => self.0.announce(id),
            Ok(false) => {}
            Err(error) => tracing::error!(?error, "a dropped request was not recorded"),
        }
    }
}
