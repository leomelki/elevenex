use crate::Recovery;
use base::{Error, Millis, clip_utf16};
use serde::{Deserialize, Serialize};

/// Why a task needs a person, with what each way out needs to know.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub(crate) enum Issue {
    /// The base could not be brought up to date.
    Fetch {
        name: String,
        reason: String,
        saved: Option<SavedBase>,
    },
    /// Another task has the branch, perhaps a closed one that kept its files.
    BranchInUse {
        branch: String,
        task: String,
        closed: bool,
    },
    /// A checkout that is not ours has the branch.
    External {
        branch: String,
        path: String,
    },
    /// A checkout that has the branch is missing or locked.
    Unreachable {
        branch: String,
        path: String,
        /// HEAD of a locked checkout the task already owned.
        #[serde(skip_serializing_if = "Option::is_none")]
        commit: Option<String>,
    },
    /// Setup was interrupted and the reserved checkout has local edits.
    Interrupted {
        path: String,
        commit: String,
    },
    /// A new branch was asked for by name, and somebody made it first.
    BranchExists {
        branch: String,
    },
    BranchMissing {
        branch: String,
        commit: Option<String>,
    },
    /// Both the local and the remote branch have commits the other lacks.
    Diverged {
        branch: String,
        remote: String,
    },
    Limit {
        limit: usize,
    },
    /// The task's folder is gone.
    FolderMissing,
    /// The folder is there, but it is not the task's checkout any more.
    FolderChanged {
        path: String,
    },
    /// Something would not stop, so the checkout was not touched.
    Close {
        reason: String,
    },
    /// Not a failure: a finished task still has its checkout, and why.
    Kept {
        reason: String,
    },
    /// A scheduled finish was dropped because of other work.
    NotFinished {
        reason: String,
    },
    Other {
        message: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct SavedBase {
    pub commit: String,
    /// When this machine last saw the branch move, or else its last commit's.
    pub at: i64,
}

impl Issue {
    pub fn other(error: &Error) -> Self {
        Self::Other { message: error.message().to_owned() }
    }

    /// Whether this is a way out that makes sense now. Consent given to one
    /// problem must not apply to the next one.
    pub fn allows(&self, recovery: &Recovery) -> bool {
        match recovery {
            Recovery::UseExisting => matches!(self, Self::External { .. }),
            Recovery::Snapshot => self.can_use_snapshot(),
            Recovery::ExceedWorktreeLimit => matches!(self, Self::Limit { .. }),
            Recovery::RestoreBranch => matches!(self, Self::BranchMissing { commit: Some(_), .. }),
            Recovery::NewWorkspace => matches!(self, Self::FolderChanged { .. }),
            Recovery::UseSavedRef { commit } => match self {
                Self::Fetch { saved: Some(saved), .. } => {
                    commit.as_ref().is_none_or(|seen| *seen == saved.commit)
                }
                _ => false,
            },
        }
    }

    fn can_use_snapshot(&self) -> bool {
        matches!(
            self,
            Self::BranchInUse { .. }
                | Self::External { .. }
                | Self::Unreachable { .. }
                | Self::Interrupted { .. }
                | Self::Diverged { .. }
        )
    }

    pub fn message(&self) -> String {
        match self {
            Self::Fetch { name, reason, saved } => {
                let next = match saved {
                    Some(saved) => format!(
                        "Try again, or start from the last version this machine has ({}, {}). It may be behind.",
                        &saved.commit[..saved.commit.len().min(8)],
                        age(Millis(saved.at), Millis::now()),
                    ),
                    None => "The task is saved. Try again.".to_owned(),
                };
                let reason = if reason.contains(name) {
                    reason.clone()
                } else {
                    format!("Could not fetch {name}. {reason}")
                };
                format!("{reason} {next}")
            }
            Self::BranchInUse { branch, task, closed: false } => format!(
                "The task “{task}” is using “{branch}”. Work on its last commit in a separate workspace, or try again when that task is closed."
            ),
            Self::BranchInUse { branch, task, closed: true } => format!(
                "The closed task “{task}” still has “{branch}” with uncommitted changes. Reopen it, or work on the last commit in a separate workspace."
            ),
            Self::External { branch, .. } => format!(
                "“{branch}” is already checked out in a workspace outside Elevenex."
            ),
            Self::Unreachable { branch, .. } if branch.is_empty() => {
                "The workspace is locked and unavailable. Restore it and try again, or open its last commit in a separate workspace.".to_owned()
            }
            Self::Unreachable { branch, .. } => format!(
                "The workspace for “{branch}” is locked or missing. Restore it and try again, or open its last commit in a separate workspace."
            ),
            Self::Interrupted { .. } => {
                "Setup stopped with changes in the workspace. Review those files before retrying, or open the committed revision in a separate workspace. Your changes will stay in the original folder.".to_owned()
            }
            Self::BranchExists { branch } => {
                format!("The branch “{branch}” already exists. Choose another name.")
            }
            Self::BranchMissing { branch, commit: Some(_) } => format!(
                "The branch “{branch}” was deleted. Restore it from its last known commit to continue. Your conversations are saved."
            ),
            Self::BranchMissing { branch, commit: None } => {
                format!("The branch “{branch}” does not exist any more.")
            }
            Self::Diverged { branch, remote } => format!(
                "Your local “{branch}” and {remote} have different commits. Combine them and try again, or work on {remote} in a separate workspace."
            ),
            Self::Limit { limit } => format!(
                "This repository has reached its limit of {limit} workspaces. Close a task and try again, or allow one more."
            ),
            Self::FolderMissing => {
                "The workspace folder is missing. Prepare a new one to continue. Your conversations are saved.".to_owned()
            }
            Self::FolderChanged { path } => format!(
                "{path} is no longer this task's workspace. It is left as it is. Prepare a new one to continue."
            ),
            Self::Close { reason } => {
                format!("The task could not be closed. {reason} Its workspace is untouched. Close it again to retry.")
            }
            Self::Kept { reason } | Self::NotFinished { reason } => reason.clone(),
            Self::Other { message } => message.clone(),
        }
    }

    /// `None` for notes that are not about a task that failed.
    pub fn view(&self) -> Option<SetupIssue> {
        if matches!(self, Self::Kept { .. } | Self::NotFinished { .. }) {
            return None;
        }
        let path = match self {
            Self::External { path, .. }
            | Self::Interrupted { path, .. }
            | Self::Unreachable { path, .. } => Some(path.clone()),
            _ => None,
        };
        let saved = match self {
            Self::Fetch { saved: Some(saved), .. } => Some(saved.commit.clone()),
            _ => None,
        };
        Some(SetupIssue {
            code: match self {
                Self::External { .. } => IssueCode::ExternalCheckout,
                Self::BranchInUse { .. } => IssueCode::BranchInUse,
                _ => IssueCode::Other,
            },
            message: clip_utf16(&self.message(), 500).text.to_owned(),
            workspace_path: path.filter(|path| !path.contains(['\0', '\r', '\n'])),
            can_use_snapshot: self.can_use_snapshot(),
            can_exceed_worktree_limit: matches!(self, Self::Limit { .. }),
            can_use_saved_ref: saved.is_some(),
            saved_commit: saved,
            close_failed: matches!(self, Self::Close { .. }),
            workspace_recovery: match self {
                Self::FolderMissing => Some(WorkspaceRecovery::Prepare),
                Self::FolderChanged { .. } => Some(WorkspaceRecovery::NewWorkspace),
                Self::BranchMissing { commit: Some(_), .. } => {
                    Some(WorkspaceRecovery::RestoreBranch)
                }
                _ => None,
            },
        })
    }
}

/// `WorkspaceTaskSetupIssue` in `packages/shared`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupIssue {
    pub code: IssueCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
    pub can_use_snapshot: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub can_exceed_worktree_limit: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub can_use_saved_ref: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_commit: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub close_failed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_recovery: Option<WorkspaceRecovery>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum IssueCode {
    ExternalCheckout,
    BranchInUse,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum WorkspaceRecovery {
    /// An ordinary retry prepares another workspace.
    Prepare,
    RestoreBranch,
    NewWorkspace,
}

/// `3 hours old`
fn age(at: Millis, now: Millis) -> String {
    let minutes = (now.0 - at.0).max(0) / 60_000;
    let (count, unit) = match minutes {
        0..=1 => return "just fetched".to_owned(),
        2..=119 => (minutes, "minutes"),
        120..=2879 => (minutes / 60, "hours"),
        _ => (minutes / 1440, "days"),
    };
    format!("{count} {unit} old")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn consent_fits_only_the_problem_it_was_given_for() {
        let saved = Some(SavedBase { commit: "a".repeat(40), at: 0 });
        let fetch = Issue::Fetch { name: "origin/main".into(), reason: "Offline.".into(), saved };
        let commit = |id: &str| Recovery::UseSavedRef { commit: Some(id.repeat(40)) };
        assert!(
            fetch.allows(&commit("a")) && fetch.allows(&Recovery::UseSavedRef { commit: None })
        );
        assert!(!fetch.allows(&commit("b")), "the offer has changed since");
        assert!(!fetch.allows(&Recovery::Snapshot) && !fetch.allows(&Recovery::UseExisting));
        let external = Issue::External { branch: "x".into(), path: "/x".into() };
        assert!(external.allows(&Recovery::UseExisting) && external.allows(&Recovery::Snapshot));
        assert!(!external.allows(&Recovery::ExceedWorktreeLimit));
    }

    #[test]
    fn messages_stay_within_what_clients_accept() {
        let long = "x".repeat(2000);
        let issue = Issue::Other { message: long.clone() }.view().unwrap();
        assert_eq!(issue.message.len(), 500);
        let bad = Issue::External { branch: long, path: "a\nb".into() }.view().unwrap();
        assert_eq!(bad.workspace_path, None);
        assert_eq!(age(Millis(0), Millis(3 * 3_600_000)), "3 hours old");
    }
}
