use super::{Setup, Start, StartWith};
use crate::{
    Work,
    checkout::pool,
    task::{Row, State, Task},
};
use base::{Error, Millis, Result, TaskId};
use serde::Deserialize;
use store::params;

/// `WorkspaceTaskRecovery` in `packages/shared`: a way out of the problem the
/// person was shown.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "recovery", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum Recovery {
    /// Work in the person's own checkout, which already has the branch.
    UseExisting,
    /// Work on the branch's last commit in a checkout of its own.
    Snapshot,
    ExceedWorktreeLimit,
    /// Make the deleted branch again from its last known commit.
    RestoreBranch,
    /// Leave the folder that is not the task's any more, and prepare another.
    NewWorkspace,
    /// Start from what was last fetched. With `commit`, only if that is still
    /// what the person was offered.
    UseSavedRef {
        #[serde(default, rename = "savedCommit")]
        commit: Option<String>,
    },
}

/// How to try again. Without anything, the same once more.
#[derive(Clone, Debug, Default)]
pub struct Retry {
    pub recovery: Option<Recovery>,
    /// Start from something else instead.
    pub start: Option<StartWith>,
}

impl Work {
    /// Prepare a task that needed a person again. Without a recovery, a task
    /// that is being prepared or is ready stays as it is.
    pub async fn retry_task(&self, id: TaskId, retry: Retry) -> Result<Task> {
        let row = self.row(id).await?;
        let start = match &retry.start {
            Some(start) => Some(self.other_start(&row, start).await?),
            None => None,
        };
        let work = self.clone();
        self.detached(async move {
            let write = work.0.store.write(move |db| {
                let row = Row::load(db, id)?;
                row.check_open()?;
                let changes = retry.recovery.is_some() || start.is_some();
                match row.state {
                    State::Failed => {}
                    State::Preparing | State::Ready if !changes => return Ok(false),
                    _ => return Err(changed().into()),
                }
                let setup = again(&row, retry.recovery.as_ref(), start)?;
                // What it wanted before may be free for others now.
                let branch = match &setup.start {
                    Start::New { branch, .. } if row.setup.start != setup.start => {
                        if pool::claimant(db, &row.common_dir, branch, Some(id))?.is_some() {
                            return Err(Error::conflict(format!(
                                "Another task already uses the branch “{branch}”."
                            ))
                            .code("branch-exists")
                            .into());
                        }
                        Some(branch.clone())
                    }
                    Start::Snapshot(_) if !row.has_arrived() => Some(String::new()),
                    _ => None,
                };
                db.execute(
                    "UPDATE task SET state = 'preparing', step = 'queued', issue = NULL, setup = ?2,
                            branch = coalesce(?3, branch), updated_at = ?4 WHERE id = ?1",
                    params![id.get(), serde_json::to_string(&setup)?, branch, Millis::now().0],
                )?;
                Ok(true)
            });
            if write.await? {
                work.0.announce(id);
                work.begin(id);
            }
            Ok(())
        })
        .await?;
        Ok(Task::from(&self.row(id).await?))
    }

    async fn other_start(&self, row: &Row, start: &StartWith) -> Result<Start> {
        if row.start_commit.is_some() {
            return Err(
                Error::conflict("The task has already begun somewhere else.").code("task-started")
            );
        }
        let repository = self.open_repository(&row.repo_path, &row.common_dir).await?;
        let common = row.common_dir.clone();
        let taken = self.0.store.read(move |db| pool::claimed(db, &common)).await?;
        Start::decide(start, &row.name, &repository, &taken).await
    }
}

fn changed() -> Error {
    Error::conflict("The task has changed. Look at it again before choosing.").code("task-changed")
}

fn again(row: &Row, recovery: Option<&Recovery>, start: Option<Start>) -> Result<Setup> {
    let mut setup = row.setup.clone();
    if let Some(recovery) = recovery {
        if !row.issue.as_ref().is_some_and(|issue| issue.allows(recovery)) {
            return Err(changed());
        }
        let commit = || match &row.issue {
            Some(crate::task::Issue::Fetch { saved: Some(saved), .. }) => {
                Some(saved.commit.clone())
            }
            Some(crate::task::Issue::BranchMissing { commit, .. }) => commit.clone(),
            _ => None,
        };
        match recovery {
            Recovery::UseExisting => {
                if let Some(crate::task::Issue::External { path, .. }) = &row.issue {
                    setup.consent.external_path = Some(path.clone());
                }
            }
            Recovery::ExceedWorktreeLimit => setup.consent.over_limit = true,
            Recovery::NewWorkspace => setup.consent.leave_folder = true,
            Recovery::UseSavedRef { .. } => setup.consent.saved = commit(),
            Recovery::Snapshot => {
                if let Start::Branch(full) = &setup.start {
                    setup.start = Start::Snapshot(full.clone());
                }
            }
            Recovery::RestoreBranch => {
                if let Start::Branch(full) = &setup.start {
                    let branch = super::start::short(full).to_owned();
                    setup.start = Start::New { branch, base: commit(), named: true };
                }
            }
        }
    }
    if let Some(start) = start {
        setup = Setup::new(start);
    }
    // Look at the remote again, unless a checkout is already being changed
    // for the commit that was decided.
    if row.worktree.is_none() {
        setup.plan = None;
    }
    Ok(setup)
}

#[cfg(test)]
mod tests {
    use super::Recovery;

    #[test]
    fn reads_what_clients_send() {
        let read = |json| serde_json::from_str::<Recovery>(json);
        let saved = read(r#"{"recovery":"use-saved-ref","savedCommit":"ab"}"#).unwrap();
        assert_eq!(saved, Recovery::UseSavedRef { commit: Some("ab".into()) });
        let without = read(r#"{"recovery":"use-saved-ref"}"#).unwrap();
        assert_eq!(without, Recovery::UseSavedRef { commit: None });
        let more = read(r#"{"recovery":"exceed-worktree-limit"}"#).unwrap();
        assert_eq!(more, Recovery::ExceedWorktreeLimit);
        assert!(read(r#"{"recovery":"anything"}"#).is_err());
    }
}
