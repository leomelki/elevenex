//! Where conversations run.

use base::{ProjectId, RepoId, Result, TaskId};
use harness::Later;
use session::Place;
use std::path::PathBuf;
use work::Work;

pub struct Checkouts {
    pub work: Work,
    /// Agents read what people attach from here.
    pub uploads: PathBuf,
}

impl session::Workplace for Checkouts {
    fn current_tree(&self, task: TaskId) -> Later<'_, Result<String>> {
        Box::pin(async move { Ok(self.work.current_managed_tree(task).await?.to_string()) })
    }

    fn release_managed_task(&self, task: TaskId) -> Later<'_, Result<()>> {
        Box::pin(async move { self.work.release_managed_task(task).await })
    }

    fn managed_task(
        &self,
        project: ProjectId,
        repo: Option<RepoId>,
        parent: Option<TaskId>,
        name: String,
        operation: String,
    ) -> Later<'_, Result<TaskId>> {
        Box::pin(async move {
            Ok(self.work.managed_task(project, repo, parent, &name, &operation).await?.task.id)
        })
    }

    fn candidate(&self, task: TaskId) -> Later<'_, Result<session::inbox::Candidate>> {
        Box::pin(async move {
            let (base, tree) = self.work.managed_candidate(task).await?;
            Ok(session::inbox::Candidate {
                base: base.to_string(),
                tree: tree.tree.to_string(),
                changed: !tree.status.is_clean() || tree.status.head.commit.as_ref() != Some(&base),
            })
        })
    }

    fn place(&self, task: TaskId) -> Later<'_, Result<Place>> {
        Box::pin(async move {
            let checkout = self.work.checkout(task).await?;
            Ok(Place {
                cwd: checkout.path,
                instructions: checkout.instructions,
                extra_dirs: vec![self.uploads.clone()],
            })
        })
    }
}
