//! The record of what agents ran, which outlives the terminals and the engine.

use crate::terminal::RunState;
use base::{Error, Millis, Result, SessionId, TaskId};
use store::{Connection, OptionalExtension, Outcome, Row, Store, params};

/// Finished runs are forgotten after a month, and beyond this many per task.
const KEEP: Millis = Millis(30 * 24 * 60 * 60 * 1000);
const KEEP_RUNS: u32 = 500;

#[derive(Clone, Debug)]
pub struct Run {
    pub id: String,
    pub request: String,
    pub digest: String,
    pub title: String,
    pub command: String,
    pub cwd: String,
    pub state: RunState,
    pub detail: Option<String>,
    pub exit_code: Option<i32>,
    /// The end of its output, once it has ended.
    pub tail: String,
    pub created_at: Millis,
}

const COLUMNS: &str =
    "id, request_id, digest, title, command, cwd, state, detail, exit_code, tail, created_at";

impl Run {
    fn from_row(row: &Row<'_>) -> store::rusqlite::Result<Self> {
        let state: String = row.get(6)?;
        Ok(Self {
            id: row.get(0)?,
            request: row.get(1)?,
            digest: row.get(2)?,
            title: row.get(3)?,
            command: row.get(4)?,
            cwd: row.get(5)?,
            // Unknown only if a newer version wrote it. It says that much.
            state: STATES
                .iter()
                .find(|(_, name)| *name == state)
                .map_or(RunState::Lost, |(state, _)| *state),
            detail: row.get(7)?,
            exit_code: row.get(8)?,
            tail: row.get(9)?,
            created_at: Millis(row.get(10)?),
        })
    }
}

const STATES: [(RunState, &str); 8] = [
    (RunState::Asking, "asking"),
    (RunState::Starting, "starting"),
    (RunState::Running, "running"),
    (RunState::Exited, "exited"),
    (RunState::Stopped, "stopped"),
    (RunState::Declined, "declined"),
    (RunState::Failed, "failed"),
    (RunState::Lost, "lost"),
];

fn name(state: RunState) -> &'static str {
    STATES.iter().find(|(known, _)| *known == state).map_or("lost", |(_, name)| name)
}

#[derive(Clone)]
pub struct Journal(Store);

impl Journal {
    /// Settle what an engine that is gone left open. Nobody saw how it went.
    pub async fn open(store: Store) -> Result<Self> {
        store
            .write(|db| {
                db.execute(
                    "UPDATE terminal_run
                     SET state = CASE state WHEN 'asking' THEN 'stopped' ELSE 'lost' END, ended_at = ?1
                     WHERE ended_at IS NULL",
                    [Millis::now().0],
                )?;
                Ok(())
            })
            .await?;
        Ok(Self(store))
    }

    /// Record a run that is about to start. An error means it must not.
    pub async fn add(&self, task: TaskId, session: SessionId, run: Run) -> Result<()> {
        self.0
            .write(move |db| {
                db.prepare_cached(
                    "DELETE FROM terminal_run WHERE ended_at IS NOT NULL AND id IN (
                       SELECT id FROM terminal_run WHERE task_id = ?1 AND created_at < ?2
                       UNION ALL
                       SELECT id FROM (SELECT id FROM terminal_run WHERE task_id = ?1
                                       ORDER BY created_at DESC LIMIT -1 OFFSET ?3))",
                )?
                .execute(params![task.get(), run.created_at.0 - KEEP.0, KEEP_RUNS])?;
                db.prepare_cached(
                    "INSERT INTO terminal_run
                       (id, task_id, session_id, request_id, digest, title, command, cwd, state, created_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                )?
                .execute(params![
                    run.id,
                    task.get(),
                    session.get(),
                    run.request,
                    run.digest,
                    run.title,
                    run.command,
                    run.cwd,
                    name(run.state),
                    run.created_at.0
                ])?;
                Ok(())
            })
            .await
    }

    pub async fn update(&self, id: String, state: RunState) -> Result<()> {
        self.0
            .write(move |db| {
                db.prepare_cached(
                    "UPDATE terminal_run SET state = ?2 WHERE id = ?1 AND ended_at IS NULL",
                )?
                .execute(params![id, name(state)])?;
                Ok(())
            })
            .await
    }
    pub async fn finish(
        &self,
        id: String,
        state: RunState,
        exit_code: Option<i32>,
        detail: Option<String>,
        tail: String,
    ) -> Result<()> {
        self.0
            .write(move |db| {
                db.prepare_cached(
                    "UPDATE terminal_run SET state = ?2, exit_code = ?3, detail = ?4, tail = ?5, ended_at = ?6
                     WHERE id = ?1",
                )?
                .execute(params![id, name(state), exit_code, detail, tail, Millis::now().0])?;
                Ok(())
            })
            .await
    }

    pub async fn find(&self, task: TaskId, session: SessionId, id: String) -> Result<Run> {
        let run = self
            .0
            .read(move |db| {
                one(
                    db,
                    "id = ?1 AND session_id = ?2 AND task_id = ?3",
                    params![id, session.get(), task.get()],
                )
            })
            .await?;
        run.ok_or_else(unknown)
    }
    pub async fn by_request(&self, session: SessionId, request: String) -> Result<Option<Run>> {
        self.0
            .read(move |db| {
                one(db, "session_id = ?1 AND request_id = ?2", params![session.get(), request])
            })
            .await
    }

    /// Newest first, starting after `before`.
    pub async fn recent(
        &self,
        task: TaskId,
        session: SessionId,
        before: Option<(Millis, String)>,
        limit: u32,
    ) -> Result<Vec<Run>> {
        let (at, id) = before.unwrap_or((Millis(i64::MAX), String::new()));
        self.0
            .read(move |db| {
                let sql = format!(
                    "SELECT {COLUMNS} FROM terminal_run
                     WHERE task_id = ?1 AND session_id = ?2 AND (created_at, id) < (?3, ?4)
                     ORDER BY created_at DESC, id DESC LIMIT ?5"
                );
                let mut statement = db.prepare_cached(&sql)?;
                let rows = statement.query_map(
                    params![task.get(), session.get(), at.0, id, limit],
                    Run::from_row,
                )?;
                Ok(rows.collect::<Result<_, _>>()?)
            })
            .await
    }
}

fn one(
    db: &Connection,
    condition: &str,
    values: &[&dyn store::rusqlite::ToSql],
) -> Outcome<Option<Run>> {
    let sql = format!("SELECT {COLUMNS} FROM terminal_run WHERE {condition}");
    Ok(db.prepare_cached(&sql)?.query_row(values, Run::from_row).optional()?)
}

pub fn unknown() -> Error {
    Error::not_found("There is no terminal with that handle in this conversation and task.")
        .code("unknown-terminal")
}
