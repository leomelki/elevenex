use super::{Setup, Start, StartWith};
use crate::{
    Work,
    checkout::pool,
    held,
    task::{Issue, Row, State, Task},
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
        let start = match &retry.start {
            Some(start) => Some(self.other_start(id, start).await?),
            None => None,
        };
        let work = self.clone();
        self.detached(async move {
            let write = work.0.store.write(move |db| {
                let row = Row::load(db, id)?;
                row.check_open()?;
                let changes = retry.recovery.is_some() || start.is_some();
                let resumed = held::again(db, id)?;
                match row.state {
                    State::Failed => {}
                    // The workspace is fine. Only the message failed.
                    State::Preparing | State::Ready if resumed && !changes => return Ok(true),
                    State::Preparing | State::Ready if !changes => return Ok(false),
                    _ => return Err(changed().into()),
                }
                let setup = again(&row, retry.recovery.as_ref(), start)?;
                let separate = retry.recovery == Some(Recovery::Snapshot);
                if separate && let Some(slot) = row.worktree {
                    // A locked or interrupted checkout stays registered with Git.
                    // It is neither debris to clean up nor a clean slot to reuse.
                    db.execute(
                        "UPDATE worktree SET building = 0, rest_commit = NULL WHERE id = ?1",
                        [slot.get()],
                    )?;
                }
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
                    Start::Snapshot(_) if separate || !row.has_arrived() => Some(String::new()),
                    _ => None,
                };
                db.execute(
                    "UPDATE task SET state = 'preparing', step = 'queued', issue = NULL, setup = ?2,
                            branch = coalesce(?3, branch), updated_at = ?4,
                            worktree_id = CASE WHEN NOT ?5 THEN worktree_id END,
                            path = CASE WHEN NOT ?5 THEN path END
                     WHERE id = ?1",
                    params![id.get(), serde_json::to_string(&setup)?, branch, Millis::now().0, separate],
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

    async fn other_start(&self, id: TaskId, start: &StartWith) -> Result<Start> {
        let row = self.row(id).await?;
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

/// A task with its own checkout may have moved on from the branch it began on.
/// Otherwise resolve the requested branch as usual, including a remote fetch.
fn snapshot_revision(row: &Row, issue: &Issue) -> Result<String> {
    match issue {
        Issue::Interrupted { commit, .. } | Issue::Unreachable { commit: Some(commit), .. } => {
            Ok(commit.clone())
        }
        // Earlier engines recorded only the name of the locked branch.
        Issue::Unreachable { branch, .. } if row.has_arrived() => {
            if branch.is_empty() {
                Ok(row.final_commit.or(row.start_commit).ok_or_else(changed)?.to_string())
            } else {
                Ok(format!("refs/heads/{branch}"))
            }
        }
        _ => match &row.setup.start {
            Start::Branch(full) => Ok(full.clone()),
            _ => Ok(row.setup.plan.as_ref().ok_or_else(changed)?.commit.to_string()),
        },
    }
}

fn again(row: &Row, recovery: Option<&Recovery>, start: Option<Start>) -> Result<Setup> {
    let mut setup = row.setup.clone();
    if let Some(recovery) = recovery {
        let issue =
            row.issue.as_ref().filter(|issue| issue.allows(recovery)).ok_or_else(changed)?;
        let commit = || match issue {
            Issue::Fetch { saved: Some(saved), .. } => Some(saved.commit.clone()),
            Issue::BranchMissing { commit, .. } => commit.clone(),
            _ => None,
        };
        match recovery {
            Recovery::UseExisting => {
                if let Issue::External { path, .. } = issue {
                    setup.consent.external_path = Some(path.clone());
                }
            }
            Recovery::ExceedWorktreeLimit => setup.consent.over_limit = true,
            Recovery::NewWorkspace => setup.consent.leave_folder = true,
            Recovery::UseSavedRef { .. } => setup.consent.saved = commit(),
            Recovery::Snapshot => {
                setup.start = Start::Snapshot(snapshot_revision(row, issue)?);
                setup.plan = None;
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
