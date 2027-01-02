use super::{Issue, Stage, State, Step};
use crate::{Work, held::Waiting, setup::Setup};
use base::{Error, Millis, ProjectId, RepoId, Result, SessionId, TaskId, WorktreeId};
use git::Oid;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::path::{Path, PathBuf};
use store::{Connection, Outcome, rusqlite};

/// A task with what is needed of its repository and project.
#[derive(Clone, Debug)]
pub(crate) struct Row {
    pub id: TaskId,
    pub name: String,
    /// `None` when detached, or when something else has the branch it wants.
    pub branch: Option<String>,
    pub stage: Stage,
    pub state: State,
    pub step: Option<Step>,
    pub setup: Setup,
    pub issue: Option<Issue>,
    pub path: Option<PathBuf>,
    pub worktree: Option<WorktreeId>,
    pub external: bool,
    pub start_commit: Option<Oid>,
    pub final_commit: Option<Oid>,
    pub temporary: bool,
    pub created_by: Option<SessionId>,
    pub finish_request: Option<FinishRequest>,
    pub updated_at: Millis,
    pub finished_at: Option<Millis>,
    pub position: f64,
    /// The message the task was made for, while nobody has it.
    pub start: Option<Waiting>,

    pub repo: RepoId,
    pub repo_name: String,
    pub repo_path: PathBuf,
    pub common_dir: String,
    pub base_ref: Option<String>,
    pub project: ProjectId,
    pub project_name: String,
    pub project_archived: bool,
    pub repositories: i64,
}

/// Finish the task once this conversation has nothing left to do.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct FinishRequest {
    /// Tells a new request from one that was withdrawn.
    pub id: String,
    pub session: i64,
    /// The person agreed that other work in the task is stopped.
    pub stop: bool,
}

const COLUMNS: &str = "t.id, t.name, t.branch, t.stage, t.state, t.step, t.setup, t.issue,
    t.path, t.worktree_id, t.external, t.start_commit, t.final_commit, t.temporary, t.created_by,
    t.finish_request, t.updated_at, t.finished_at,
    r.id, r.name, r.path, r.common_dir, r.base_ref, p.id, p.name, p.archived_at IS NOT NULL,
    (SELECT count(*) FROM repo WHERE project_id = p.id), t.position,
    h.request, h.text, h.state = 'failed', h.message, h.session_id IS NOT NULL";

impl Row {
    /// `rest` comes after the joins and starts with `WHERE`. The joins are
    /// written so that SQLite begins with the tasks and can use their order.
    pub fn select(rest: &str) -> String {
        format!(
            "SELECT {COLUMNS} FROM task t
             CROSS JOIN repo r ON r.id = t.repo_id
             CROSS JOIN project p ON p.id = r.project_id
             LEFT JOIN start h ON h.task_id = t.id AND h.state IN ('waiting', 'failed') {rest}"
        )
    }

    pub fn load(db: &Connection, id: TaskId) -> Outcome<Self> {
        let mut query = db.prepare_cached(&Self::select("WHERE t.id = ?1"))?;
        let mut rows = query.query([id.get()])?;
        let row = rows
            .next()?
            .ok_or_else(|| Error::not_found("That task no longer exists.").code("missing-task"))?;
        Self::read(row)
    }

    pub fn read(row: &rusqlite::Row<'_>) -> Outcome<Self> {
        Ok(Self {
            id: TaskId::from_row(row.get(0)?),
            name: row.get(1)?,
            branch: Some(row.get::<_, String>(2)?).filter(|branch| !branch.is_empty()),
            stage: word(row, 3, Stage::parse)?,
            state: word(row, 4, State::parse)?,
            step: row.get::<_, Option<String>>(5)?.as_deref().and_then(Step::parse),
            setup: serde_json::from_str(&row.get::<_, String>(6)?)?,
            issue: json(row, 7)?,
            path: row.get::<_, Option<String>>(8)?.map(PathBuf::from),
            worktree: row.get::<_, Option<i64>>(9)?.map(WorktreeId::from_row),
            external: row.get(10)?,
            start_commit: commit(row, 11)?,
            final_commit: commit(row, 12)?,
            temporary: row.get(13)?,
            created_by: row.get::<_, Option<i64>>(14)?.map(SessionId::from_row),
            finish_request: json(row, 15)?,
            updated_at: Millis(row.get(16)?),
            finished_at: row.get::<_, Option<i64>>(17)?.map(Millis),
            repo: RepoId::from_row(row.get(18)?),
            repo_name: row.get(19)?,
            repo_path: PathBuf::from(row.get::<_, String>(20)?),
            common_dir: row.get(21)?,
            base_ref: row.get(22)?,
            project: ProjectId::from_row(row.get(23)?),
            project_name: row.get(24)?,
            project_archived: row.get(25)?,
            repositories: row.get(26)?,
            position: row.get(27)?,
            start: match row.get::<_, Option<String>>(28)? {
                Some(request) => Some(Waiting {
                    request,
                    text: row.get(29)?,
                    failed: row.get(30)?,
                    message: row.get(31)?,
                    attached: row.get(32)?,
                }),
                None => None,
            },
        })
    }

    /// The task has worked in the checkout it owns, or could have. What is in
    /// it is the task's. Before that only preparing has touched it.
    pub fn has_arrived(&self) -> bool {
        self.checkout().is_some()
    }
    /// Where the task's files are, if it owns any place.
    pub fn checkout(&self) -> Option<&Path> {
        self.path.as_deref().filter(|_| self.worktree.is_some() || self.external)
    }
    pub fn check_open(&self) -> Result<()> {
        if self.finished_at.is_some() || self.state == State::Finished {
            return Err(
                Error::conflict("This task is closed. Reopen it to change it.").code("task-closed")
            );
        }
        self.check_project()
    }
    pub fn check_project(&self) -> Result<()> {
        if self.project_archived {
            return Err(Error::conflict(
                "This project is archived. Restore it to continue its tasks.",
            )
            .code("project-archived"));
        }
        Ok(())
    }
}

fn word<T>(row: &rusqlite::Row<'_>, at: usize, parse: fn(&str) -> Option<T>) -> Outcome<T> {
    let text: String = row.get(at)?;
    parse(&text).ok_or_else(|| Error::internal(format!("Unknown task state “{text}”.")).into())
}
fn json<T: DeserializeOwned>(row: &rusqlite::Row<'_>, at: usize) -> Outcome<Option<T>> {
    let text: Option<String> = row.get(at)?;
    Ok(text.map(|text| serde_json::from_str(&text)).transpose()?)
}
fn commit(row: &rusqlite::Row<'_>, at: usize) -> Outcome<Option<Oid>> {
    Ok(row.get::<_, Option<String>>(at)?.map(|id| id.parse()).transpose()?)
}

/// Paths are stored as text, compared and shown.
pub(crate) fn path_text(path: &Path) -> Result<String> {
    path.to_str().map(str::to_owned).ok_or_else(|| {
        Error::invalid(format!("“{}” has a name that is not valid text.", path.display()))
            .code("invalid-path")
    })
}

impl Work {
    pub(crate) async fn row(&self, id: TaskId) -> Result<Row> {
        self.0.store.read(move |db| Row::load(db, id)).await
    }
}
