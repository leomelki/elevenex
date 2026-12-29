//! What a task is to be on.

use super::Plan;
use crate::task::Row;
use base::{Error, Result};
use git::{Oid, Repository};
use serde::{Deserialize, Serialize};

pub(crate) const HEADS: &str = "refs/heads/";
pub(crate) const REMOTES: &str = "refs/remotes/";
/// What the clients accept, and longer than any branch a person can read.
pub(crate) const LONGEST_BRANCH: usize = 240;

/// As a person or an agent asks for it. Branches may be given by their short
/// or full name.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub enum StartWith {
    NewBranch {
        /// Made from the task's name if it is not given.
        name: Option<String>,
        /// A branch or commit. The repository's default if it is not given.
        base: Option<String>,
    },
    /// An existing branch. For a remote one, a local branch follows it.
    Branch(String),
    /// The commit a branch or any other revision is on, without a branch.
    Snapshot(String),
}

/// The same with everything a name can mean decided. Stored with the task.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Start {
    New {
        branch: String,
        /// A full ref name or a commit id.
        base: Option<String>,
        /// A person chose the name. Any other may give way to one that exists.
        named: bool,
    },
    /// `refs/heads/…` or `refs/remotes/…`.
    Branch(String),
    /// A full ref name or a commit id.
    Snapshot(String),
}

/// How to prepare a task. Survives restarts, so that preparing goes on with
/// the same commit and the same consent.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Setup {
    pub start: Start,
    /// Inbox allocates the conversation with its grant. Recovery must not
    /// accidentally open an ordinary conversation or run project programs.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub managed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<Plan>,
    /// The new branch was about to be made at this commit. Found there, and
    /// nowhere else, it is ours and not somebody's with the same idea.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub made: Option<String>,
    #[serde(flatten)]
    pub consent: Allowed,
}

/// What a person agreed to for this attempt.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Allowed {
    /// Only the checkout the person was shown. A branch can move elsewhere.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_path: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub over_limit: bool,
    /// Give up a folder that is not the task's checkout any more.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub leave_folder: bool,
    /// Start from this commit without asking the remote.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved: Option<String>,
}

impl Setup {
    pub fn new(start: Start) -> Self {
        Self { start, managed: false, plan: None, made: None, consent: Allowed::default() }
    }
    pub fn has_made(&self, tip: Oid) -> bool {
        self.made.as_ref().is_some_and(|made| *made == tip.to_string())
    }
}

impl Start {
    /// For showing it before there is a checkout.
    pub fn shown(&self) -> Option<String> {
        match self {
            Self::New { branch, .. } => Some(branch.clone()),
            Self::Branch(full) | Self::Snapshot(full) => {
                full.starts_with("refs/").then(|| short(full).to_owned())
            }
        }
    }

    /// Back to where a task was: its branch, wherever that is now, or the
    /// commit it was on. What it once started from does not matter any more.
    pub fn back(row: &Row) -> Self {
        let commit = row.final_commit.or(row.start_commit);
        match (&row.branch, commit) {
            (Some(branch), _) => Self::Branch(format!("{HEADS}{branch}")),
            (None, Some(commit)) => Self::Snapshot(commit.to_string()),
            (None, None) => row.setup.start.clone(),
        }
    }

    pub async fn decide(
        with: &StartWith,
        title: &str,
        repository: &Repository,
        taken: &[String],
    ) -> Result<Self> {
        Ok(match with {
            StartWith::NewBranch { name, base } => {
                let base = match base {
                    Some(base) => Some(full_name(repository, base).await?),
                    None => None,
                };
                let branch = match name {
                    Some(name) => {
                        let name = name.trim();
                        repository.check_new_branch(name).await?;
                        name.to_owned()
                    }
                    None => repository.unique_branch(title, taken).await?,
                };
                Self::New { branch, base, named: name.is_some() }
            }
            StartWith::Branch(name) => {
                let full = full_name(repository, name).await?;
                if !full.starts_with("refs/") {
                    return Err(missing(name));
                }
                Self::Branch(full)
            }
            StartWith::Snapshot(name) => Self::Snapshot(full_name(repository, name).await?),
        })
    }

    /// The local branch the task needs for itself.
    pub async fn branch(&self, repository: &Repository) -> Result<Option<String>> {
        let branch = match self {
            Self::New { branch, .. } => Some(branch.clone()),
            Self::Snapshot(_) => None,
            Self::Branch(full) => match full.strip_prefix(HEADS) {
                Some(branch) => Some(branch.to_owned()),
                None => {
                    let remote = repository.split_remote_ref(full).await?;
                    let without = || short(full).split_once('/').map(|(_, name)| name.to_owned());
                    remote.map(|(_, branch)| branch).or_else(without)
                }
            },
        };
        if branch.as_ref().is_some_and(|branch| branch.len() > LONGEST_BRANCH) {
            return Err(
                Error::invalid("The name of that branch is too long.").code("invalid-branch")
            );
        }
        Ok(branch)
    }
}

/// Without `refs/heads/` or `refs/remotes/`.
pub(crate) fn short(full: &str) -> &str {
    full.strip_prefix(HEADS).or_else(|| full.strip_prefix(REMOTES)).unwrap_or(full)
}

fn missing(name: &str) -> Error {
    Error::not_found(format!("“{name}” is not a branch of this repository.")).code("missing-ref")
}

/// The one thing a name means, as a full ref or a commit id. A remote branch
/// may be unknown here; fetching will tell.
pub(crate) async fn full_name(repository: &Repository, name: &str) -> Result<String> {
    let name = name.trim();
    if name.starts_with(REMOTES) {
        return Ok(name.to_owned());
    }
    if let Some(branch) = name.strip_prefix(HEADS) {
        let found = repository.find_ref(name).await?;
        return found.map(|_| name.to_owned()).ok_or_else(|| missing(branch));
    }
    if let Ok(commit) = name.parse::<Oid>() {
        return Ok(commit.to_string());
    }
    for place in [HEADS, REMOTES] {
        let full = format!("{place}{name}");
        if repository.find_ref(&full).await?.is_some() {
            return Ok(full);
        }
    }
    let commit = repository
        .resolve(name)
        .await
        .map_err(|error| if error.has_code("missing-ref") { missing(name) } else { error })?;
    Ok(commit.to_string())
}
