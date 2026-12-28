//! Where tasks work: finding a task's folder, and the pool folders come from.

mod debris;
pub(crate) mod pool;
mod slots;

pub use pool::{PoolEntry, PoolState, Pooled};
pub(crate) use slots::put_to_rest;

use crate::{
    Work,
    task::{Issue, Row, State, Step, path_text},
};
use base::{Context, Error, Kind, Millis, ProjectId, RepoId, Result, TaskId};
use git::{Oid, Worktree};
use std::{
    io::ErrorKind,
    path::{Path, PathBuf},
};
use store::params;

/// A place where work can be done now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Checkout {
    pub task: TaskId,
    pub project: ProjectId,
    pub repo: RepoId,
    pub path: PathBuf,
    /// The branch last seen here. `None` when detached.
    pub branch: Option<String>,
    /// Project override for branch comparisons, already read with the task.
    pub base_ref: Option<String>,
    /// What the task's changes are compared with.
    pub start_commit: Option<Oid>,
    /// The project's own, for every agent working in it.
    pub instructions: Option<String>,
}

/// What one look at a folder tells.
#[derive(Debug)]
pub(crate) enum Look {
    There,
    Missing,
    /// The folder is there, but not a checkout.
    Changed,
    /// It cannot be told. Nothing may be concluded from that.
    Unclear(Error),
}

/// What is really in a folder that should be a checkout of ours.
pub(crate) enum Found {
    Ours(Worktree),
    Missing,
    Changed,
    Unclear(Error),
}

/// One file system call when all is well.
async fn look(path: &Path) -> Look {
    let gone = |error: &std::io::Error| {
        matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
    };
    let unclear = |error| {
        let message = format!("{} cannot be opened right now.", path.display());
        Look::Unclear(Error::unavailable(message).code("folder-unreachable").source_error(error))
    };
    match tokio::fs::symlink_metadata(path.join(".git")).await {
        Ok(_) => Look::There,
        Err(error) if gone(&error) => match tokio::fs::metadata(path).await {
            Ok(found) if found.is_dir() => Look::Changed,
            Ok(_) => Look::Missing,
            Err(error) if gone(&error) => Look::Missing,
            Err(error) => unclear(error),
        },
        Err(error) => unclear(error),
    }
}

impl Work {
    /// Where a task's work can be done, or why it cannot be now. Costs one row
    /// and one look at the folder, so ask every time instead of keeping it.
    pub async fn checkout(&self, id: TaskId) -> Result<Checkout> {
        let read = self.0.store.read(move |db| {
            let instructions = db
                .prepare_cached(
                    "SELECT p.instructions FROM task t JOIN repo r ON r.id = t.repo_id
                     JOIN project p ON p.id = r.project_id WHERE t.id = ?1",
                )?
                .query_row([id.get()], |row| row.get::<_, Option<String>>(0));
            // The row first: it has the better words for a missing task.
            Ok((Row::load(db, id)?, instructions?))
        });
        let (mut row, instructions) = read.await?;
        row.check_open()?;
        match self.look_and_note(&row).await? {
            Look::There => {}
            Look::Unclear(error) => return Err(error),
            Look::Missing | Look::Changed => row = self.row(id).await?,
        }
        if row.state == State::Failed {
            // It may have come back.
            row = self.row(id).await?;
        }
        check_usable(&row)?;
        let path = row.checkout().map(Path::to_path_buf).ok_or_else(|| {
            Error::internal("The task is ready but has no workspace.").code("folder-missing")
        })?;
        Ok(Checkout {
            task: row.id,
            project: row.project,
            repo: row.repo,
            path,
            branch: row.branch,
            base_ref: row.base_ref,
            start_commit: row.start_commit,
            instructions,
        })
    }

    /// The task that works in the checkout containing `path`.
    pub async fn task_at(&self, path: &Path) -> Result<Option<TaskId>> {
        let path = path.to_path_buf();
        let real = tokio::task::spawn_blocking(move || git::canonical(&path)).await;
        let Ok(Ok(real)) = real else { return Ok(None) };
        let read = self.0.store.read(move |db| {
            let mut owned = db.prepare_cached(
                "SELECT id, path FROM task WHERE finished_at IS NULL AND path IS NOT NULL
                   AND (worktree_id IS NOT NULL OR external = 1)",
            )?;
            let mut rows = owned.query([])?;
            let mut deepest: Option<(PathBuf, TaskId)> = None;
            while let Some(row) = rows.next()? {
                let root = PathBuf::from(row.get::<_, String>(1)?);
                let inside = real.starts_with(&root);
                if inside && deepest.as_ref().is_none_or(|(other, _)| root.starts_with(other)) {
                    deepest = Some((root, TaskId::from_row(row.get(0)?)));
                }
            }
            Ok(deepest.map(|(_, id)| id))
        });
        read.await
    }

    /// Look at a task's folder and keep its state true: a folder that is gone
    /// needs a person, one that is back needs nobody.
    pub(crate) async fn look_and_note(&self, row: &Row) -> Result<Look> {
        let folder_problem =
            matches!(row.issue, Some(Issue::FolderMissing | Issue::FolderChanged { .. }));
        let path = match (row.checkout(), row.state) {
            (Some(path), State::Ready) => path,
            (Some(path), State::Failed) if folder_problem => path,
            _ => return Ok(Look::There),
        };
        // A replacement repository and a junction to another checkout both
        // have a .git marker. Check the physical root and common directory.
        let look = match self.find_checkout(path, &row.common_dir).await {
            Found::Ours(_) => Look::There,
            Found::Changed => Look::Changed,
            Found::Missing => Look::Missing,
            Found::Unclear(error) => Look::Unclear(error),
        };
        let issue = match (&look, row.state) {
            (Look::There, State::Failed) => None,
            (Look::Missing, State::Ready) => Some(Issue::FolderMissing),
            (Look::Changed, State::Ready) => {
                Some(Issue::FolderChanged { path: path.display().to_string() })
            }
            _ => return Ok(look),
        };
        let (id, text, from) = (row.id, path_text(path)?, row.state);
        let write = self.0.store.write(move |db| {
            let state = if issue.is_some() { State::Failed } else { State::Ready };
            let issue = issue.map(|issue| serde_json::to_string(&issue)).transpose()?;
            // Only if it is still about the same folder.
            Ok(db.execute(
                "UPDATE task SET state = ?4, issue = ?5, step = NULL, updated_at = ?6
                 WHERE id = ?1 AND path = ?2 AND state = ?3",
                params![id.get(), text, from.as_str(), state.as_str(), issue, Millis::now().0],
            )?)
        });
        if write.await? > 0 {
            // A watch on the folder as it was tells nothing about this one.
            self.unfollow(id).await;
            Box::pin(self.refollow(id)).await;
            self.0.announce(id);
        }
        Ok(look)
    }

    /// Open a checkout and make sure it is the one that was there: the folder
    /// may have lost its `.git`, or be a link or another repository by now.
    pub(crate) async fn find_checkout(&self, path: &Path, common_dir: &str) -> Found {
        match look(path).await {
            Look::There => {}
            Look::Missing => return Found::Missing,
            Look::Changed => return Found::Changed,
            Look::Unclear(error) => return Found::Unclear(error),
        }
        match self.0.git.open(path).await {
            Ok(opened) => match opened.worktree {
                Some(worktree)
                    if worktree.root() == path
                        && opened.repository.common_dir().to_str() == Some(common_dir) =>
                {
                    Found::Ours(worktree)
                }
                _ => Found::Changed,
            },
            Err(error) if error.has_code("missing-directory") => Found::Missing,
            Err(error)
                if error.has_code("broken-worktree") || error.has_code("not-a-repository") =>
            {
                Found::Changed
            }
            Err(error) => Found::Unclear(error),
        }
    }
}

fn check_usable(row: &Row) -> Result<()> {
    let (code, message) = match row.state {
        State::Ready => return Ok(()),
        // Everything is in place; conversations are being opened.
        State::Preparing if row.step == Some(Step::Sessions) && row.has_arrived() => return Ok(()),
        State::Preparing => {
            return Err(
                Error::unavailable("The workspace is still being prepared.").code("task-preparing")
            );
        }
        State::Finishing => ("task-closing", "The task is being closed.".to_owned()),
        State::Finished => ("task-closed", "The task is closed. Reopen it to continue.".to_owned()),
        State::Failed => {
            let code = match row.issue {
                Some(Issue::FolderMissing) => "folder-missing",
                _ => "task-needs-attention",
            };
            let message = row.issue.as_ref().map(Issue::message);
            (code, message.unwrap_or_else(|| "The workspace needs attention.".to_owned()))
        }
    };
    Err(Error::conflict(message).code(code))
}

/// Create a folder, or tell that this place cannot be written.
fn make_folder(path: &Path) -> Result<bool> {
    match std::fs::create_dir_all(path) {
        Ok(()) => Ok(true),
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem
            ) =>
        {
            Ok(false)
        }
        Err(error) => {
            Err(error).context(Kind::Conflict, format!("{} could not be created.", path.display()))
        }
    }
}
