//! Putting projects away, bringing them back and deleting them.

use super::{missing_project, open_tasks};
use crate::{Consent, Work};
use base::{Error, Millis, ProjectId, RepoId, Result, TaskId, Topic};
use futures_util::future::join_all;
use store::{OptionalExtension, params};

fn still_running(error: Error) -> Error {
    Error::conflict(format!(
        "Not everything in the project could be stopped, so it was kept. {}",
        error.message()
    ))
    .code("project-cleanup-failed")
    .source_error(error)
}

impl Work {
    /// Hide a project and stop what runs in it. Its tasks stay open, and can
    /// be used again after [`Work::restore_project`].
    pub async fn archive_project(&self, id: ProjectId) -> Result<()> {
        let work = self.clone();
        self.detached(async move {
            // First, so that nothing new starts while the rest is stopped.
            work.set_archived(id, true).await?;
            let tasks = work.0.store.read(move |db| open_tasks(db, id, None)).await?;
            let stops = tasks.iter().map(|task| work.stop_resources(*task));
            let failed = join_all(stops).await.into_iter().find_map(Result::err);
            let Some(error) = failed else { return Ok(()) };
            work.set_archived(id, false).await?;
            tasks.iter().for_each(|task| work.resume_resources(*task));
            Err(still_running(error))
        })
        .await
    }

    pub async fn restore_project(&self, id: ProjectId) -> Result<()> {
        let work = self.clone();
        self.detached(async move {
            work.set_archived(id, false).await?;
            let tasks = work.0.store.read(move |db| open_tasks(db, id, None)).await?;
            for task in tasks {
                work.resume_resources(task);
                // Preparing refuses to go on in an archived project.
                work.begin(task);
            }
            Ok(())
        })
        .await
    }

    async fn set_archived(&self, id: ProjectId, archived: bool) -> Result<()> {
        let now = Millis::now().0;
        let write = self.0.store.write(move |db| {
            db.query_row(
                "UPDATE project SET archived_at = CASE WHEN ?2 THEN coalesce(archived_at, ?3) END,
                        updated_at = ?3 WHERE id = ?1 RETURNING id",
                params![id.get(), archived, now],
                |_| Ok(()),
            )
            .optional()?
            .ok_or_else(|| missing_project().into())
        });
        write.await?;
        self.0.bus.publish(Topic::Projects);
        Ok(())
    }

    /// Close every open task of a project, stopping what runs in it, and then
    /// delete the project with its history. No folder is deleted, and a
    /// checkout with uncommitted files is left where it is.
    pub async fn delete_project(&self, id: ProjectId) -> Result<()> {
        let work = self.clone();
        self.detached(async move {
            work.0.store.read(move |db| super::detail(db, id)).await?;
            work.close_all(id, None).await?;
            let write = work.0.store.write(move |db| {
                refuse_open(db, id, None)?;
                db.execute("DELETE FROM project WHERE id = ?1", [id.get()])?;
                Ok(())
            });
            write.await?;
            work.0.bus.publish(Topic::Projects);
            Ok(())
        })
        .await
    }

    /// Unlink a repository. Its closed tasks and their conversations leave the
    /// project with it; the repository on disk stays as it is.
    pub async fn remove_repository(&self, id: RepoId) -> Result<()> {
        let write = self.0.store.write(move |db| {
            let project: Option<i64> = db
                .query_row("SELECT project_id FROM repo WHERE id = ?1", [id.get()], |row| {
                    row.get(0)
                })
                .optional()?;
            let project = project.map(ProjectId::from_row).ok_or_else(super::missing_repository)?;
            refuse_open(db, project, Some(id))?;
            db.execute("DELETE FROM repo WHERE id = ?1", [id.get()])?;
            Ok(project)
        });
        write.await?;
        self.0.bus.publish(Topic::Projects);
        Ok(())
    }

    /// One after another: each may wait for Git in the same repository.
    async fn close_all(&self, id: ProjectId, repo: Option<RepoId>) -> Result<()> {
        let consent = Consent { stop: true, apps: None };
        let tasks = self.0.store.read(move |db| open_tasks(db, id, repo)).await?;
        for task in tasks {
            self.close_for_deletion(task, consent).await.map_err(still_running)?;
        }
        Ok(())
    }
}

/// Another window may have opened a task since everything was closed.
fn refuse_open(
    db: &store::Connection,
    project: ProjectId,
    repo: Option<RepoId>,
) -> store::Outcome<()> {
    let open: Vec<TaskId> = open_tasks(db, project, repo)?;
    if open.is_empty() {
        return Ok(());
    }
    Err(Error::conflict("There are still open tasks. Close them first.")
        .code("active-tasks")
        .into())
}
