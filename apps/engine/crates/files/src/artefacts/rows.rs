use super::{Artefact, Format, Part, SavedFile};
use base::{Error, Millis, SessionId, TaskId};
use store::{Connection, OptionalExtension, Outcome, Row, params, rusqlite};

/// A revision about to be recorded.
pub struct NewRow {
    pub task: TaskId,
    pub session: SessionId,
    pub id: String,
    pub title: String,
    pub folder: Vec<String>,
    pub entry: bool,
    pub format: Format,
    pub label: Option<String>,
    pub parts: Vec<Part>,
    pub files: Vec<SavedFile>,
    /// Of everything above that the author chose.
    pub digest: String,
    pub request_id: Option<String>,
    pub expected: Option<u32>,
}

const COLUMNS: &str = "seq, task_id, id, revision, session_id, title, folder, entry, format, \
                       label, parts, files, bytes, digest, created_at";

/// A saved revision with the two columns that stay inside.
pub struct Saved {
    pub artefact: Artefact,
    pub digest: String,
}

fn read(row: &Row<'_>) -> rusqlite::Result<Saved> {
    fn json<T: serde::de::DeserializeOwned>(row: &Row<'_>, at: usize) -> rusqlite::Result<T> {
        let text = row.get_ref(at)?.as_str()?;
        serde_json::from_str(text).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(at, rusqlite::types::Type::Text, error.into())
        })
    }
    let format: String = row.get(8)?;
    let format = Format::parse(&format).ok_or(rusqlite::Error::InvalidQuery)?;
    Ok(Saved {
        artefact: Artefact {
            cursor: row.get(0)?,
            task_id: TaskId::from_row(row.get(1)?),
            id: row.get(2)?,
            revision: row.get(3)?,
            session_id: row.get::<_, Option<i64>>(4)?.map(SessionId::from_row),
            title: row.get(5)?,
            folder: json(row, 6)?,
            entry: row.get(7)?,
            format,
            version_label: row.get(9)?,
            parts: json(row, 10)?,
            files: json(row, 11)?,
            bytes: row.get::<_, i64>(12)?.unsigned_abs(),
            published_at: Millis(row.get(14)?),
        },
        digest: row.get(13)?,
    })
}

/// Only a conversation of the task may write, and only while the task is in use.
pub fn check_author(db: &Connection, task: TaskId, session: SessionId) -> Outcome<()> {
    let state: Option<String> = db
        .prepare_cached(
            "SELECT t.state FROM session s JOIN task t ON t.id = s.task_id
             WHERE s.id = ?1 AND s.task_id = ?2 AND s.archived_at IS NULL",
        )?
        .query_row([session.get(), task.get()], |row| row.get(0))
        .optional()?;
    match state.as_deref() {
        Some("ready") => Ok(()),
        Some(_) => Err(Error::conflict("This task is not ready for new artefacts.")
            .code("task-not-ready")
            .into()),
        None => {
            Err(Error::forbidden("Artefacts can only be saved from a conversation of their task.")
                .code("artefact-scope")
                .into())
        }
    }
}

/// Record a revision, or find that it is recorded already. True if it is new.
pub fn insert(db: &Connection, new: &NewRow) -> Outcome<(Artefact, bool)> {
    check_author(db, new.task, new.session)?;
    if let Some(request) = &new.request_id {
        let earlier = db
            .prepare_cached(&format!(
                "SELECT {COLUMNS} FROM artefact WHERE task_id = ?1 AND request_id = ?2"
            ))?
            .query_row(params![new.task.get(), request], read)
            .optional()?;
        match earlier {
            Some(earlier) if earlier.digest == new.digest => return Ok((earlier.artefact, false)),
            Some(_) => {
                return Err(Error::conflict("This request id was used for something else.")
                    .code("request-reused")
                    .into());
            }
            None => {}
        }
    }
    let latest = find(db, new.task, &new.id, None)?;
    let current = latest.as_ref().map(|latest| latest.artefact.revision);
    if let Some(latest) = latest.filter(|latest| latest.digest == new.digest) {
        // Saving the same thing again changes nothing.
        return Ok((latest.artefact, false));
    }
    if current != new.expected {
        return Err(match current {
            Some(current) => Error::conflict(format!(
                "This artefact is at revision {current}. Read it before replacing it."
            )),
            None => Error::conflict("This artefact does not exist yet. Leave out the revision."),
        }
        .code("artefact-conflict")
        .into());
    }
    let bytes: u64 = new.files.iter().map(|file| file.bytes).sum();
    db.prepare_cached(
        "INSERT INTO artefact (task_id, id, revision, session_id, title, folder, entry, format,
                               label, parts, files, bytes, digest, request_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
    )?
    .execute(params![
        new.task.get(),
        new.id,
        current.unwrap_or(0) + 1,
        new.session.get(),
        new.title,
        serde_json::to_string(&new.folder)?,
        new.entry,
        new.format.as_str(),
        new.label,
        serde_json::to_string(&new.parts)?,
        serde_json::to_string(&new.files)?,
        bytes as i64,
        new.digest,
        new.request_id,
        Millis::now().0,
    ])?;
    let saved = find(db, new.task, &new.id, None)?;
    let saved = saved.ok_or_else(|| Error::internal("The artefact was not recorded."))?;
    Ok((saved.artefact, true))
}

pub fn find(
    db: &Connection,
    task: TaskId,
    id: &str,
    revision: Option<u32>,
) -> Outcome<Option<Saved>> {
    Ok(db
        .prepare_cached(&format!(
            "SELECT {COLUMNS} FROM artefact WHERE task_id = ?1 AND id = ?2
             AND (?3 IS NULL OR revision = ?3) ORDER BY revision DESC LIMIT 1"
        ))?
        .query_row(params![task.get(), id, revision], read)
        .optional()?)
}

/// The newest revision of each artefact, the most recently saved first.
pub fn list(
    db: &Connection,
    task: TaskId,
    before: Option<i64>,
    limit: usize,
) -> Outcome<Vec<Artefact>> {
    let mut query = db.prepare_cached(&format!(
        "SELECT {COLUMNS} FROM artefact a WHERE task_id = ?1 AND seq < ?2
         AND NOT EXISTS (SELECT 1 FROM artefact n
                         WHERE n.task_id = a.task_id AND n.id = a.id AND n.revision > a.revision)
         ORDER BY seq DESC LIMIT ?3"
    ))?;
    let rows =
        query.query_map(params![task.get(), before.unwrap_or(i64::MAX), limit as i64], read)?;
    Ok(rows.map(|row| row.map(|saved| saved.artefact)).collect::<rusqlite::Result<_>>()?)
}

pub fn revisions(
    db: &Connection,
    task: TaskId,
    id: &str,
    before: Option<i64>,
    limit: usize,
) -> Outcome<Vec<Artefact>> {
    let mut query = db.prepare_cached(&format!(
        "SELECT {COLUMNS} FROM artefact WHERE task_id = ?1 AND id = ?2 AND seq < ?3
         ORDER BY revision DESC LIMIT ?4"
    ))?;
    let before = before.unwrap_or(i64::MAX);
    let rows = query.query_map(params![task.get(), id, before, limit as i64], read)?;
    Ok(rows.map(|row| row.map(|saved| saved.artefact)).collect::<rusqlite::Result<_>>()?)
}

/// Digests of every file that any revision in this task refers to.
pub fn used(db: &Connection, task: TaskId) -> Outcome<std::collections::HashSet<String>> {
    let mut query = db.prepare_cached(
        "SELECT DISTINCT f.value ->> 'digest' FROM artefact a, json_each(a.files) f WHERE a.task_id = ?1",
    )?;
    let rows = query.query_map([task.get()], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
