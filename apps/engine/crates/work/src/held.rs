//! A person's first message, held until its workspace can take it.
//!
//! The message is saved in the same transaction as its task. Nobody works on
//! the task before the conversation exists that the message is for, because
//! preparing would otherwise open one of its own. Who sends the message, and to
//! whom, is decided above this crate: here it is kept, shown and dropped.
//!
//! ```text
//!  accept_start ─► attach_start ─► waiting ─► sent
//!                                  │  ▲  │
//!                     fail_start   ▼  │  └─ closing the task ─► dropped
//!                                 failed
//!                                     └ retry_task
//! ```

use crate::{
    NewTask, Task, Work,
    task::{Row, State},
};
use base::{Error, Millis, ProjectId, RepoId, Result, SessionId, TaskId};
use serde::Serialize;
use store::{Connection, OptionalExtension, Outcome, Transaction, params};

/// A message to hold. `files` and `agent` are JSON of the caller's.
#[derive(Clone, Debug)]
pub struct NewStart {
    /// Of everything that was asked for. The same request with another one is refused.
    pub digest: String,
    pub text: String,
    pub files: String,
    pub agent: String,
}

/// What a request made. The same for as long as the task exists.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Started {
    pub task: TaskId,
    /// `None` only if the engine stopped before there was one.
    pub session: Option<SessionId>,
    pub project: ProjectId,
    pub repo: RepoId,
}

/// A message that nobody has yet.
#[derive(Clone, Debug)]
pub struct HeldStart {
    pub request: String,
    pub session: Option<SessionId>,
    pub text: String,
    pub files: String,
    pub agent: String,
    /// The request that was about to be made for it.
    pub handover: Option<String>,
    /// Counts the tries that are known to have sent nothing.
    pub attempt: u32,
    pub failed: bool,
    /// The workspace can take it.
    pub ready: bool,
}

/// `WorkspaceTaskStart` in `packages/shared`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskStart {
    pub request_id: String,
    pub text: String,
    pub state: StartState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StartState {
    Waiting,
    Failed,
}

/// As it is read with every task.
#[derive(Clone, Debug)]
pub(crate) struct Waiting {
    pub request: String,
    pub text: String,
    pub failed: bool,
    pub message: Option<String>,
    /// Its conversation exists.
    pub attached: bool,
}

impl Waiting {
    /// A workspace that failed holds the message up as well, and says why.
    pub fn view(&self, row: &Row) -> Option<TaskStart> {
        let setup = match row.state {
            State::Finishing | State::Finished => return None,
            State::Failed => row.issue.as_ref().map(crate::task::Issue::message),
            State::Preparing | State::Ready => None,
        };
        let failed = self.failed || row.state == State::Failed;
        Some(TaskStart {
            request_id: self.request.clone(),
            text: self.text.clone(),
            state: if failed { StartState::Failed } else { StartState::Waiting },
            message: setup.or_else(|| self.message.clone().filter(|_| self.failed)),
        })
    }
}

const HELD: &str = "state IN ('waiting', 'failed')";

fn reused() -> Error {
    Error::conflict("This request id was already used for another message.").code("request-reused")
}

/// What the request made before, if it did.
pub(crate) fn before(db: &Connection, request: &str, digest: &str) -> Outcome<Option<Started>> {
    let found = db
        .prepare_cached(
            "SELECT s.digest, s.task_id, s.session_id, r.project_id, r.id FROM start s
             JOIN task t ON t.id = s.task_id JOIN repo r ON r.id = t.repo_id WHERE s.request = ?1",
        )?
        .query_row([request], |row| {
            let started = Started {
                task: TaskId::from_row(row.get(1)?),
                session: row.get::<_, Option<i64>>(2)?.map(SessionId::from_row),
                project: ProjectId::from_row(row.get(3)?),
                repo: RepoId::from_row(row.get(4)?),
            };
            Ok((row.get::<_, String>(0)?, started))
        })
        .optional()?;
    match found {
        Some((known, _)) if known != digest => Err(reused().into()),
        found => Ok(found.map(|(_, started)| started)),
    }
}

pub(crate) fn insert(
    db: &Transaction<'_>,
    request: &str,
    task: TaskId,
    new: &NewStart,
) -> Outcome<()> {
    db.execute(
        "INSERT INTO start (request, digest, task_id, state, text, files, agent, created_at)
         VALUES (?1, ?2, ?3, 'waiting', ?4, ?5, ?6, ?7)",
        params![request, new.digest, task.get(), new.text, new.files, new.agent, Millis::now().0],
    )?;
    Ok(())
}

/// The person tries again. True if the message had failed by itself.
pub(crate) fn again(db: &Transaction<'_>, task: TaskId) -> Outcome<bool> {
    let sql = "UPDATE start SET state = 'waiting', message = NULL
               WHERE task_id = ?1 AND state = 'failed'";
    Ok(db.prepare_cached(sql)?.execute([task.get()])? > 0)
}

/// The task is closed, and its message with it.
pub(crate) fn drop_with(db: &Transaction<'_>, task: TaskId) -> Outcome<()> {
    over(db, task, "dropped").map(drop)
}

fn over(db: &Transaction<'_>, task: TaskId, state: &str) -> Outcome<bool> {
    let sql = format!(
        "UPDATE start SET state = ?2, text = '', files = '[]', handover = NULL, message = NULL
         WHERE task_id = ?1 AND {HELD}"
    );
    Ok(db.prepare_cached(&sql)?.execute(params![task.get(), state])? > 0)
}

impl Work {
    /// The receipt of an earlier request with this id. Refused if that one
    /// asked for something else.
    pub async fn started(&self, request: &str, digest: &str) -> Result<Option<Started>> {
        let (request, digest) = (request.to_owned(), digest.to_owned());
        self.0.store.read(move |db| before(db, &request, &digest)).await
    }

    /// Accept a task together with the message it is for. It is not prepared
    /// before [`Work::attach_start`] says which conversation that is for.
    pub async fn accept_start(&self, new: NewTask, start: NewStart) -> Result<Task> {
        self.create_with(new, Some(start)).await
    }

    /// The conversation exists. From here on the task gets ready.
    pub async fn attach_start(&self, task: TaskId, session: SessionId) -> Result<()> {
        let write = self.0.store.write(move |db| {
            let sql = "UPDATE start SET session_id = ?2 WHERE task_id = ?1 AND session_id IS NULL";
            Ok(db.execute(sql, [task.get(), session.get()])?)
        });
        write.await?;
        self.0.announce(task);
        self.begin(task);
        Ok(())
    }

    /// The message of this task, unless somebody has it or nobody wants it.
    pub async fn held_start(&self, task: TaskId) -> Result<Option<HeldStart>> {
        let read = self.0.store.read(move |db| {
            Ok(db
                .prepare_cached(&format!(
                    "SELECT s.request, s.session_id, s.text, s.files, s.agent, s.handover, s.attempt,
                            s.state = 'failed', t.state = 'ready' AND p.archived_at IS NULL
                     FROM start s JOIN task t ON t.id = s.task_id JOIN repo r ON r.id = t.repo_id
                     JOIN project p ON p.id = r.project_id WHERE s.task_id = ?1 AND s.{HELD}"
                ))?
                .query_row([task.get()], |row| {
                    Ok(HeldStart {
                        request: row.get(0)?,
                        session: row.get::<_, Option<i64>>(1)?.map(SessionId::from_row),
                        text: row.get(2)?,
                        files: row.get(3)?,
                        agent: row.get(4)?,
                        handover: row.get(5)?,
                        attempt: row.get(6)?,
                        failed: row.get(7)?,
                        ready: row.get(8)?,
                    })
                })
                .optional()?)
        });
        read.await
    }

    /// Tasks whose message an earlier run still held.
    pub async fn held_starts(&self) -> Result<Vec<TaskId>> {
        let read = self.0.store.read(|db| {
            let mut select =
                db.prepare(&format!("SELECT task_id FROM start WHERE {HELD} ORDER BY task_id"))?;
            let ids = select.query_map([], |row| Ok(TaskId::from_row(row.get(0)?)))?;
            Ok(ids.collect::<Result<_, _>>()?)
        });
        read.await
    }

    /// Record the request that is about to be made for the message. Returns the
    /// one recorded first for this try, which is the one to make. `None` if the
    /// message is not waiting any more.
    pub async fn hand_over_start(&self, task: TaskId, request: String) -> Result<Option<String>> {
        let write = self.0.store.write(move |db| {
            Ok(db
                .prepare_cached(
                    "UPDATE start SET handover = coalesce(handover, ?2)
                     WHERE task_id = ?1 AND state = 'waiting' RETURNING handover",
                )?
                .query_row(params![task.get(), request], |row| row.get(0))
                .optional()?)
        });
        write.await
    }

    /// Nobody got the message, which is certain. The text stays for a retry,
    /// which is another try than this one.
    pub async fn fail_start(&self, task: TaskId, message: &str) -> Result<()> {
        let message = base::clip_utf16(message, 500).text.to_owned();
        let write = self.0.store.write(move |db| {
            let sql = "UPDATE start SET state = 'failed', message = ?2, handover = NULL,
                              attempt = attempt + 1 WHERE task_id = ?1 AND state = 'waiting'";
            Ok(db.prepare_cached(sql)?.execute(params![task.get(), message])?)
        });
        if write.await? > 0 {
            self.0.announce(task);
        }
        Ok(())
    }

    /// A try ended without anybody noticing, and it is certain by now that it
    /// sent nothing. The message goes on waiting, for another try.
    pub async fn renew_start(&self, task: TaskId) -> Result<()> {
        let write = self.0.store.write(move |db| {
            let sql = "UPDATE start SET handover = NULL, attempt = attempt + 1
                       WHERE task_id = ?1 AND state = 'waiting'";
            db.prepare_cached(sql)?.execute([task.get()])?;
            Ok(())
        });
        write.await
    }

    /// The conversation has the message. What becomes of it is shown there.
    pub async fn finish_start(&self, task: TaskId) -> Result<()> {
        if self.0.store.write(move |db| over(db, task, "sent")).await? {
            self.0.announce(task);
        }
        Ok(())
    }
}
