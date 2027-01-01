use super::{Issue, Row, SetupIssue, Stage, State, Step};
use crate::{Kept, TaskStart, Work, checkout::Look};
use base::{Millis, ProjectId, RepoId, Result, SessionId, TaskId, clip_utf16};
use git::Oid;
use serde::Serialize;
use std::path::PathBuf;

/// `WorkspaceTask` in `packages/shared`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: TaskId,
    pub project_id: ProjectId,
    pub repo_id: RepoId,
    pub name: String,
    /// Empty while the checkout is detached.
    pub branch_name: String,
    pub stage: Stage,
    pub state: State,
    /// Of preparing: where it is, or where it stopped.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup_step: Option<Step>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup_issue: Option<SetupIssue>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub temporary: bool,
    pub project_name: String,
    pub repo_name: String,
    pub project_repository_count: i64,
    /// Open tasks are listed by this and then by id, smallest first.
    pub position: f64,
    pub archived_at: Option<Millis>,
    pub updated_at: Millis,
    /// A closed task that still has its checkout, and why.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kept_workspace: Option<Kept>,
    /// The first message, which is held until the workspace is ready.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start: Option<TaskStart>,
}

/// Everything about one task that is not for a list.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskFacts {
    #[serde(flatten)]
    pub task: Task,
    /// Where its files are, or were.
    pub path: Option<PathBuf>,
    /// The checkout is a person's own, used with their consent.
    pub external: bool,
    pub start_commit: Option<Oid>,
    pub final_commit: Option<Oid>,
    pub created_by: Option<SessionId>,
    /// Only the original creator can resume this as a temporary task.
    #[serde(skip)]
    pub released_by: Option<SessionId>,
    /// It will be closed once this conversation has nothing left to do.
    pub finish_requested_by: Option<SessionId>,
    /// Something a person or agent should know that is not a failed setup.
    pub note: Option<String>,
}

impl From<&Row> for Task {
    fn from(row: &Row) -> Self {
        let setting_up = matches!(row.state, State::Preparing | State::Failed);
        // Until it is checked out, what a person asked for says more than nothing.
        let wanted = || row.setup.start.shown().filter(|_| setting_up && !row.has_arrived());
        let branch = row.branch.clone().or_else(wanted).unwrap_or_default();
        let kept = match &row.issue {
            Some(Issue::Kept { reason }) if row.state == State::Finished => {
                row.path.clone().map(|path| Kept { path, reason: reason.clone() })
            }
            _ => None,
        };
        Self {
            id: row.id,
            project_id: row.project,
            repo_id: row.repo,
            name: row.name.clone(),
            branch_name: clip_utf16(&branch, 240).text.to_owned(),
            stage: row.stage,
            state: row.state,
            setup_step: row.step.filter(|step| setting_up && *step != Step::Releasing),
            setup_issue: row
                .issue
                .as_ref()
                .filter(|_| row.state == State::Failed)
                .and_then(Issue::view),
            temporary: row.temporary && row.state != State::Finished,
            project_name: row.project_name.clone(),
            repo_name: row.repo_name.clone(),
            project_repository_count: row.repositories,
            position: row.position,
            archived_at: row.finished_at,
            updated_at: row.updated_at,
            kept_workspace: kept,
            start: row.start.as_ref().and_then(|start| start.view(row)),
        }
    }
}

impl From<&Row> for TaskFacts {
    fn from(row: &Row) -> Self {
        Self {
            task: Task::from(row),
            path: row.path.clone(),
            external: row.external,
            start_commit: row.start_commit,
            final_commit: row.final_commit,
            created_by: row.created_by,
            released_by: row.created_by.filter(|_| row.temporary && row.state == State::Finished),
            finish_requested_by: row
                .finish_request
                .as_ref()
                .map(|request| SessionId::from_row(request.session)),
            note: match &row.issue {
                Some(Issue::NotFinished { reason }) => Some(reason.clone()),
                _ => None,
            },
        }
    }
}

impl Work {
    /// One task, after a look at whether its folder still exists.
    pub async fn task(&self, id: TaskId) -> Result<Task> {
        Ok(Task::from(&self.seen(id).await?))
    }
    /// Only a new branch made for this checkout can be an integration target.
    /// A task following an existing branch may be on main or another shared ref.
    pub async fn private_branch(&self, id: TaskId, branch: &str) -> Result<bool> {
        let row = self.row(id).await?;
        Ok(
            matches!(row.setup.start, crate::setup::Start::New { branch: ref created, .. } if created == branch)
                && !matches!(branch, "main" | "master" | "trunk"),
        )
    }

    pub async fn task_facts(&self, id: TaskId) -> Result<TaskFacts> {
        Ok(TaskFacts::from(&self.seen(id).await?))
    }

    async fn seen(&self, id: TaskId) -> Result<Row> {
        let row = self.row(id).await?;
        match self.look_and_note(&row).await? {
            Look::There if row.state == State::Ready => Ok(row),
            _ => self.row(id).await,
        }
    }
}
