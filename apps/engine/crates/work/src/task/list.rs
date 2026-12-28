use super::{Row, Task};
use crate::{Page, Work};
use base::{Error, ProjectId, Result, TaskId};
use serde::Serialize;
use store::{
    Connection, OptionalExtension, params,
    rusqlite::types::{FromSql, Value},
};

/// Which tasks to list: open ones in the order a person gave them, new ones
/// first, or closed ones, the last closed first.
#[derive(Clone, Debug, Default)]
pub struct TaskQuery {
    /// `None` for all projects that are not archived.
    pub project: Option<ProjectId>,
    pub finished: bool,
    /// At most 100.
    pub limit: usize,
    /// Continue after the page that returned this.
    pub cursor: Option<String>,
    /// Begin with this task instead, wherever it is.
    pub from: Option<TaskId>,
}

/// `WorkspaceTaskMatch` in `packages/shared`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskMatch {
    pub id: TaskId,
    pub project_id: ProjectId,
    pub name: String,
    pub branch_name: String,
}

const MATCHES: usize = 24;

/// Where a task is in one of the two orders, if it is.
fn place<T: FromSql>(db: &Connection, id: i64, column: &str) -> store::Outcome<Option<T>> {
    let sql = format!("SELECT {column} FROM task WHERE id = ?1");
    let found = db.prepare_cached(&sql)?.query_row([id], |row| row.get(0)).optional()?;
    Ok(found.flatten())
}

fn stale() -> Error {
    Error::conflict("The list has changed. Load it again.").code("stale-cursor")
}

impl Work {
    /// Reads rows only. A folder that disappeared is noticed when a task is
    /// opened or used, so a list never waits for a disk.
    pub async fn tasks(&self, query: TaskQuery) -> Result<Page<Task>> {
        let limit = query.limit.clamp(1, 100);
        let cursor =
            query.cursor.as_deref().map(|cursor| cursor.parse::<i64>().map_err(|_| stale()));
        let cursor = cursor.transpose()?;
        let rows = self.0.store.read(move |db| {
            let project = "p.archived_at IS NULL AND (?1 IS NULL OR t.repo_id IN
                           (SELECT id FROM repo WHERE project_id = ?1))";
            let filter = if query.finished {
                format!("WHERE t.finished_at IS NOT NULL AND t.finished_at < ?2 AND {project} AND ?3 = 0
                         ORDER BY t.finished_at DESC LIMIT ?4")
            } else {
                format!("WHERE t.finished_at IS NULL AND (t.position, t.id) > (?2, ?3) AND {project}
                         ORDER BY t.position, t.id LIMIT ?4")
            };
            let (after, id): (Value, i64) = match (query.from, cursor) {
                (Some(from), _) if query.finished => {
                    let at: Option<i64> = place(db, from.get(), "finished_at")?;
                    (at.ok_or_else(stale)?.saturating_add(1).into(), 0)
                }
                (None, cursor) if query.finished => (cursor.unwrap_or(i64::MAX).into(), 0),
                // The task before `from` does not matter, only that it is included.
                (Some(from), _) => {
                    let at: Option<f64> = place(db, from.get(), "position")?;
                    (at.ok_or_else(stale)?.into(), from.get() - 1)
                }
                (None, Some(id)) => {
                    let at: Option<f64> = place(db, id, "position")?;
                    (at.ok_or_else(stale)?.into(), id)
                }
                (None, None) => (f64::NEG_INFINITY.into(), 0),
            };
            let mut select = db.prepare_cached(&Row::select(&filter))?;
            let more = i64::try_from(limit + 1).unwrap_or(i64::MAX);
            let mut rows =
                select.query(params![query.project.map(ProjectId::get), after, id, more])?;
            let mut found = Vec::new();
            while let Some(row) = rows.next()? {
                found.push(Row::read(row)?);
            }
            Ok(found)
        });
        Ok(Page::cut(rows.await?, limit, |row| match row.finished_at {
            Some(at) => at.0.to_string(),
            None => row.id.to_string(),
        })
        .map(|row| Task::from(&row)))
    }

    /// Find tasks by words in their name or branch, best match first. For
    /// typing in a search field: looks at names only and returns at most 24.
    pub async fn search_tasks(
        &self,
        text: &str,
        project: Option<ProjectId>,
        finished: bool,
    ) -> Result<Vec<TaskMatch>> {
        let wanted = text.trim().to_lowercase();
        let words: Vec<String> = wanted.split_whitespace().map(str::to_owned).collect();
        if words.is_empty() {
            return Ok(Vec::new());
        }
        let read = self.0.store.read(move |db| {
            let mut select = db.prepare_cached(
                "SELECT t.id, r.project_id, t.name, t.branch FROM task t
                 CROSS JOIN repo r ON r.id = t.repo_id CROSS JOIN project p ON p.id = r.project_id
                 WHERE (t.finished_at IS NOT NULL) = ?2 AND p.archived_at IS NULL
                   AND (?1 IS NULL OR r.project_id = ?1)
                 ORDER BY t.id DESC",
            )?;
            let mut rows = select.query(params![project.map(ProjectId::get), finished])?;
            let mut found: Vec<(u8, TaskMatch)> = Vec::new();
            while let Some(row) = rows.next()? {
                let (name, branch) = (row.get_ref(2)?.as_str(), row.get_ref(3)?.as_str());
                let (Ok(name), Ok(branch)) = (name, branch) else { continue };
                let Some(rank) = rank(name, branch, &wanted, &words) else { continue };
                // Newer tasks come first, so an equal one cannot get in later.
                if found.len() == MATCHES && found.last().is_some_and(|worst| worst.0 <= rank) {
                    continue;
                }
                found.truncate(MATCHES - 1);
                let at = found.partition_point(|better| better.0 <= rank);
                let matched = TaskMatch {
                    id: TaskId::from_row(row.get(0)?),
                    project_id: ProjectId::from_row(row.get(1)?),
                    name: name.to_owned(),
                    branch_name: branch.to_owned(),
                };
                found.insert(at, (rank, matched));
            }
            Ok(found.into_iter().map(|(_, matched)| matched).collect())
        });
        read.await
    }
}

/// Exactly the name, its beginning, the name anywhere, or partly the branch.
fn rank(name: &str, branch: &str, wanted: &str, words: &[String]) -> Option<u8> {
    let name = name.to_lowercase();
    if name.starts_with(wanted) {
        return Some(u8::from(name.len() != wanted.len()));
    }
    if words.iter().all(|word| name.contains(word)) {
        return Some(2);
    }
    let branch = branch.to_lowercase();
    words.iter().all(|word| name.contains(word) || branch.contains(word)).then_some(3)
}
