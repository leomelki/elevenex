//! Inbox provisions writers in a separate task, using only already available
//! commits. The session service owns capacity, authorization and delivery.

use super::{NewTask, StartWith, accept::before};
use crate::{
    State, TaskFacts, Work,
    task::{self, Issue},
    text,
};
use base::{Error, Millis, ProjectId, RepoId, Result, TaskId, digest_hex};
use git::Oid;
use std::time::Duration;
use store::params;

impl Work {
    /// One checkout per operation, even across a lost reply or a moving ref.
    /// A delegate starts at the parent's committed HEAD, without private edits.
    pub async fn managed_task(
        &self,
        project: ProjectId,
        repo: Option<RepoId>,
        parent: Option<TaskId>,
        name: &str,
        operation: &str,
    ) -> Result<TaskFacts> {
        self.recover_allocations().await?;
        let name = task::name(name)?;
        let operation = text::line(operation, 256, "a managed operation id")?;
        // The service has already namespaced this key by authenticated actor.
        // Changing the project under it must conflict before another allocation.
        let key = digest_hex([operation.as_bytes()]);
        let request_id = format!("inbox:{key}");
        // The resolved commit is a consequence of this request, not an input.
        let digest = digest_hex([
            b"inbox".as_slice(),
            &project.get().to_le_bytes(),
            &repo.map_or(0, RepoId::get).to_le_bytes(),
            &parent.map_or(0, TaskId::get).to_le_bytes(),
            name.as_bytes(),
        ]);
        let known = {
            let (key, digest) = (request_id.clone(), digest.clone());
            self.0.store.read(move |db| before(db, &key, &digest)).await?
        };
        let id = if let Some(id) = known {
            id
        } else {
            let (repo, commit) = self.managed_base(project, repo, parent).await?;
            let new = NewTask {
                repo,
                name,
                start: StartWith::NewBranch { name: None, base: Some(commit.to_string()) },
                request_id,
                creator: None,
                temporary: false,
                draft: String::new(),
            };
            let work = self.clone();
            self.detached(async move { work.accept(new, digest, true).await }).await?
        };
        let task = self.settled(id, Duration::from_secs(120)).await?;
        if task.state != State::Ready {
            if task.state == State::Failed {
                self.release_managed_task(id).await?;
            }
            let problem = task.setup_issue.map(|issue| issue.message).unwrap_or_else(|| {
                "Check the task's state before resuming the outcome.".to_owned()
            });
            return Err(Error::conflict(format!("Task {id} is not ready. {problem}"))
                .code("managed-task-pending"));
        }
        let row = self.row(id).await?;
        row.check_open()?;
        if row.project != project
            || row.state != State::Ready
            || !row.setup.managed
            || row.external
            || row.checkout().is_none()
            || row.start_commit.is_none()
        {
            return Err(Error::conflict("This outcome no longer has an isolated checkout.")
                .code("managed-task-changed"));
        }
        self.checkout(id).await?;
        Ok(TaskFacts::from(&row))
    }

    /// Release a provision whose caller lost its authority before binding an
    /// owner. Creating the dedicated session and binding it are one transaction.
    /// A concurrent, successful claim therefore makes this a no-op.
    pub async fn release_managed_task(&self, id: TaskId) -> Result<()> {
        self.release_unclaimed(Some(id)).await
    }

    /// Runs once before the first new allocation. An interrupted provision
    /// must never start a fresh agent or run ordinary checkout hooks on restart.
    pub(super) async fn recover_allocations(&self) -> Result<()> {
        self.0.recovered_allocations.get_or_try_init(|| self.release_unclaimed(None)).await.copied()
    }

    async fn release_unclaimed(&self, id: Option<TaskId>) -> Result<()> {
        let changed = self.0.store.write(move |db| {
            let reason = Issue::Other {
                message: "Inbox setup ended before an owner was assigned. Your files were kept. Retry to open this as an ordinary task.".into(),
            };
            // Leave all files, the branch and any partial checkout intact.
            // Only startup can reconcile an attempt which is still preparing.
            let mut release = db.prepare(
                "UPDATE task SET state='failed', setup=json_remove(setup,'$.managed'),
                     issue=coalesce(issue,?2), updated_at=?3
                 WHERE request_id GLOB 'inbox:*' AND json_valid(setup) AND json_extract(setup,'$.managed')=1
                   AND ((?1 IS NULL AND state='preparing')
                     OR ((?1 IS NULL OR id=?1) AND state IN ('ready','failed')))
                   AND NOT EXISTS (SELECT 1 FROM session WHERE task_id=task.id)
                 RETURNING id",
            )?;
            let args = params![id.map(TaskId::get), serde_json::to_string(&reason)?, Millis::now().0];
            let rows = release.query_map(args, |row| Ok(TaskId::from_row(row.get(0)?)))?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        }).await?;
        for task in changed {
            self.0.announce(task);
        }
        Ok(())
    }

    async fn managed_base(
        &self,
        project: ProjectId,
        wanted: Option<RepoId>,
        parent: Option<TaskId>,
    ) -> Result<(RepoId, Oid)> {
        let scope = || Error::forbidden("Choose a repository in this project.").code("inbox-scope");
        let missing = || {
            Error::conflict("Choose or fetch a base commit in this repository first.")
                .code("missing-ref")
        };
        if let Some(task) = parent {
            let row = self.row(task).await?;
            if row.project != project || wanted.is_some_and(|id| id != row.repo) {
                return Err(scope());
            }
            let checkout = self.checkout(task).await?;
            let tree = self.0.git.worktree(checkout.path).await?.managed().await?;
            let commit = tree.head().await?.commit.ok_or_else(missing)?;
            return Ok((checkout.repo, commit));
        }
        let detail = self.project(project).await?;
        let choices = &detail.repositories.items;
        let selected = match wanted {
            Some(id) => choices.iter().find(|repo| repo.id == id).ok_or_else(scope)?,
            None if choices.len() == 1 => &choices[0],
            None => {
                return Err(Error::conflict("Choose which repository this work belongs to.")
                    .code("inbox-repository-required"));
            }
        };
        let repository = self.repository_of(selected.id).await?.managed().await?;
        let base = match &selected.default_base {
            Some(base) => base.clone(),
            None => repository.default_base().await?.ok_or_else(missing)?,
        };
        let commit = match base.parse::<Oid>() {
            Ok(id) => id,
            Err(_) => repository.find_ref(&base).await?.ok_or_else(missing)?,
        };
        Ok((selected.id, commit))
    }
}
