//! The record of what was started, which outlives the apps and the engine.

use crate::{launch::Launch, problem::Problem};
use base::{Millis, Result, SessionId, TaskId};
use serde::Serialize;
use store::{Connection, OptionalExtension, Outcome, Row, Store, params};

/// Finished runs are forgotten after a month, and beyond this many per task.
const KEEP: Millis = Millis(30 * 24 * 60 * 60 * 1000);
const KEEP_RUNS: u32 = 100;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    /// Waits for the person, to allow it or to prepare the machine.
    Asking,
    Starting,
    Running,
    Stopping,
    /// It ended by itself.
    Exited,
    Stopped,
    Declined,
    /// It never ran, or its helper broke down.
    Failed,
    /// The engine ended while it ran, and the app with it.
    Lost,
}
const NAMES: [(State, &str); 8] = [
    (State::Asking, "asking"),
    (State::Starting, "starting"),
    (State::Running, "running"),
    (State::Exited, "exited"),
    (State::Stopped, "stopped"),
    (State::Declined, "declined"),
    (State::Failed, "failed"),
    (State::Lost, "lost"),
];
impl State {
    pub fn has_ended(self) -> bool {
        !matches!(self, Self::Asking | Self::Starting | Self::Running | Self::Stopping)
    }
    fn name(self) -> &'static str {
        NAMES.iter().find(|(known, _)| *known == self).map_or("running", |(_, name)| name)
    }
}

/// Everything that is known about a run apart from its output.
#[derive(Clone, Debug)]
pub(crate) struct Record {
    pub id: String,
    pub task: TaskId,
    pub session: Option<SessionId>,
    pub request: String,
    pub digest: String,
    pub launch: Launch,
    pub now: Now,
    pub created_at: Millis,
}
/// What changes about it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Now {
    pub state: State,
    pub problem: Option<Problem>,
    pub detail: Option<String>,
    pub exit_code: Option<i32>,
    /// Whether it has shown a window, while it runs. Helpers of a Mac do not say.
    pub window: Option<bool>,
    pub ended_at: Option<Millis>,
}
impl Now {
    pub fn new(state: State) -> Self {
        Self { state, problem: None, detail: None, exit_code: None, window: None, ended_at: None }
    }
}

const COLUMNS: &str = "id, task_id, session_id, request_id, digest, launch, state, problem, detail, exit_code, created_at, ended_at";

fn read(row: &Row<'_>) -> store::rusqlite::Result<Option<Record>> {
    let (state, launch): (String, String) = (row.get(6)?, row.get(5)?);
    // Only a newer version could have written something else.
    let Ok(launch) = serde_json::from_str(&launch) else { return Ok(None) };
    let state = NAMES.iter().find(|(_, name)| *name == state).map_or(State::Lost, |(s, _)| *s);
    Ok(Some(Record {
        id: row.get(0)?,
        task: TaskId::from_row(row.get(1)?),
        session: row.get::<_, Option<i64>>(2)?.map(SessionId::from_row),
        request: row.get(3)?,
        digest: row.get(4)?,
        launch,
        now: Now {
            state,
            problem: row.get::<_, Option<String>>(7)?.as_deref().and_then(Problem::named),
            detail: row.get(8)?,
            exit_code: row.get(9)?,
            window: None,
            ended_at: row.get::<_, Option<i64>>(11)?.map(Millis),
        },
        created_at: Millis(row.get(10)?),
    }))
}

#[derive(Clone)]
pub(crate) struct Journal(Store);

impl Journal {
    /// Settle what an engine that is gone left open, and return what still
    /// waits for the person.
    pub async fn open(store: Store) -> Result<(Self, Vec<Record>)> {
        let asking = store
            .write(|db| {
                db.execute(
                    "UPDATE app_run SET state = 'lost', ended_at = ?1
                     WHERE ended_at IS NULL AND state <> 'asking'",
                    [Millis::now().0],
                )?;
                list(db, "ended_at IS NULL ORDER BY created_at LIMIT 256", &[])
            })
            .await?;
        Ok((Self(store), asking))
    }

    /// Record one that is about to start or to ask. An error means it must not.
    pub async fn add(&self, record: &Record) -> Result<()> {
        let record = record.clone();
        let launch = serde_json::to_string(&record.launch)?;
        self.0
            .write(move |db| {
                let (task, at) = (record.task.get(), record.created_at.0);
                db.prepare_cached(
                    "DELETE FROM app_run WHERE ended_at IS NOT NULL AND id IN (
                       SELECT id FROM app_run WHERE task_id = ?1 AND created_at < ?2
                       UNION ALL
                       SELECT id FROM (SELECT id FROM app_run WHERE task_id = ?1
                                       ORDER BY created_at DESC LIMIT -1 OFFSET ?3))",
                )?
                .execute(params![task, at - KEEP.0, KEEP_RUNS])?;
                db.prepare_cached(
                    "INSERT INTO app_run
                       (id, task_id, session_id, request_id, digest, launch, state, created_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                )?
                .execute(params![
                    record.id,
                    task,
                    record.session.map(SessionId::get),
                    record.request,
                    record.digest,
                    launch,
                    record.now.state.name(),
                    at
                ])?;
                Ok(())
            })
            .await
    }

    /// `output` is the end of what it printed, and how much there was before.
    pub async fn save(&self, id: &str, now: &Now, output: Option<(String, u64)>) -> Result<()> {
        let (id, now) = (id.to_owned(), now.clone());
        self.0
            .write(move |db| {
                let (tail, before) = output.unzip();
                db.prepare_cached(
                    "UPDATE app_run SET state = ?2, problem = ?3, detail = ?4, exit_code = ?5, ended_at = ?6,
                       tail = coalesce(?7, tail), tail_from = coalesce(?8, tail_from)
                     WHERE id = ?1",
                )?
                .execute(params![
                    id,
                    now.state.name(),
                    now.problem.map(Problem::name),
                    now.detail,
                    now.exit_code,
                    now.ended_at.map(|at| at.0),
                    tail,
                    before.and_then(|before| i64::try_from(before).ok()),
                ])?;
                Ok(())
            })
            .await
    }

    pub async fn by_request(&self, session: SessionId, request: &str) -> Result<Option<Record>> {
        let request = request.to_owned();
        self.0
            .read(move |db| {
                let found = list(
                    db,
                    "session_id = ?1 AND request_id = ?2",
                    params![session.get(), request],
                )?;
                Ok(found.into_iter().next())
            })
            .await
    }
    pub async fn find(&self, task: TaskId, id: &str) -> Result<Option<Record>> {
        let id = id.to_owned();
        self.0
            .read(move |db| {
                let found = list(db, "id = ?1 AND task_id = ?2", params![id, task.get()])?;
                Ok(found.into_iter().next())
            })
            .await
    }
    /// Newest first.
    pub async fn recent(&self, task: TaskId, limit: u32) -> Result<Vec<Record>> {
        let found = move |db: &Connection| {
            list(
                db,
                "task_id = ?1 ORDER BY created_at DESC, id DESC LIMIT ?2",
                params![task.get(), limit],
            )
        };
        self.0.read(found).await
    }
    pub async fn tail(&self, id: &str) -> Result<(String, u64)> {
        let id = id.to_owned();
        self.0
            .read(move |db| {
                let found = db
                    .prepare_cached("SELECT tail, tail_from FROM app_run WHERE id = ?1")?
                    .query_row([id], |row| Ok((row.get(0)?, row.get::<_, i64>(1)?)))
                    .optional()?;
                let (tail, before) = found.unwrap_or_default();
                Ok((tail, u64::try_from(before).unwrap_or(0)))
            })
            .await
    }
}

fn list(
    db: &Connection,
    condition: &str,
    values: &[&dyn store::rusqlite::ToSql],
) -> Outcome<Vec<Record>> {
    let sql = format!("SELECT {COLUMNS} FROM app_run WHERE {condition}");
    let mut statement = db.prepare_cached(&sql)?;
    let rows = statement.query_map(values, read)?;
    Ok(rows.filter_map(Result::transpose).collect::<store::rusqlite::Result<_>>()?)
}
