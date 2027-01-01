use super::{Halt, Start, start::short};
use crate::{
    Work,
    setup::start::{HEADS, REMOTES},
    task::{Issue, Row, SavedBase, Step},
};
use base::{Error, Result};
use git::{Oid, Repository};
use serde::{Deserialize, Serialize};

/// Exactly what to check out. Decided once per attempt, so that going on after
/// a crash means the same thing.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Plan {
    #[serde(with = "oid")]
    pub commit: Oid,
    /// `None` for a detached checkout.
    pub branch: Option<String>,
    pub how: How,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum How {
    /// Make the branch at the commit.
    New,
    Existing,
    /// Make the branch, following this remote one.
    Follow(String),
    /// The local branch only lacks what this remote one has.
    CatchUp(String),
    Detached,
}

mod oid {
    use git::Oid;
    use serde::{Deserialize, Deserializer, Serializer, de::Error};

    pub fn serialize<S: Serializer>(id: &Oid, ser: S) -> Result<S::Ok, S::Error> {
        ser.collect_str(id)
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(de: D) -> Result<Oid, D::Error> {
        String::deserialize(de)?.parse().map_err(D::Error::custom)
    }
}

impl Work {
    /// Decide what to check out, after bringing the remote branch it depends on
    /// up to date. Needs no turn: other tasks can be prepared meanwhile. With
    /// `known`, a new branch starts there and nothing is fetched here.
    pub(super) async fn plan(
        &self,
        row: &Row,
        repository: &Repository,
        known: Option<Oid>,
    ) -> Result<Plan, Halt> {
        if let Some(plan) = &row.setup.plan {
            return Ok(plan.clone());
        }
        let start = &row.setup.start;
        let branch = start.branch(repository).await?;
        let plan = |commit, how| Plan { commit, branch: branch.clone(), how };
        let plan = match start {
            Start::New { branch, base, .. } => {
                // Made for this task before it was called off.
                let tip = repository.find_ref(&format!("{HEADS}{branch}")).await?;
                if let Some(made) = tip.filter(|tip| row.setup.has_made(*tip)) {
                    return Ok(plan(made, How::Existing));
                }
                if let Some(known) = known {
                    return Ok(plan(known, How::New));
                }
                let base = match base.clone().or_else(|| row.base_ref.clone()) {
                    Some(base) => base,
                    None => match repository.default_base().await? {
                        Some(base) => base,
                        None => self.checked_out(row).await?.ok_or_else(|| {
                            Error::conflict(
                                "This repository has no usual main branch. Choose what the task should start from.",
                            )
                        })?,
                    },
                };
                plan(self.commit_of(row, repository, &base).await?, How::New)
            }
            Start::Snapshot(name) => {
                plan(self.commit_of(row, repository, name).await?, How::Detached)
            }
            Start::Branch(full) if full.starts_with(HEADS) => {
                let Some(commit) = repository.find_ref(full).await? else {
                    let commit = row.final_commit.or(row.start_commit).map(|id| id.to_string());
                    return Err(Issue::BranchMissing { branch: short(full).into(), commit }.into());
                };
                plan(commit, How::Existing)
            }
            Start::Branch(remote) => {
                let theirs = self.commit_of(row, repository, remote).await?;
                let name = branch.clone().unwrap_or_default();
                match repository.find_ref(&format!("{HEADS}{name}")).await? {
                    None => plan(theirs, How::Follow(remote.clone())),
                    Some(ours) => {
                        let apart = repository.divergence(ours, theirs).await?;
                        match (apart.ahead, apart.behind) {
                            (_, 0) => plan(ours, How::Existing),
                            (0, _) => plan(theirs, How::CatchUp(remote.clone())),
                            _ => return Err(diverged(&name, remote).into()),
                        }
                    }
                }
            }
        };
        Ok(plan)
    }

    /// For a first message, with which nobody chose anything: what the person's
    /// own checkout is on.
    async fn checked_out(&self, row: &Row) -> Result<Option<String>> {
        if row.start.is_none() {
            return Ok(None);
        }
        let Some(own) = self.0.git.open(&row.repo_path).await?.worktree else { return Ok(None) };
        Ok(own.head().await?.commit.map(|commit| commit.to_string()))
    }

    /// The commit a stored name is on now, as its server says.
    async fn commit_of(&self, row: &Row, repository: &Repository, name: &str) -> Result<Oid, Halt> {
        if !name.starts_with("refs/") {
            let commit: Oid = name.parse()?;
            return match repository.commit(commit).await? {
                Some(_) => Ok(commit),
                None => Err(Error::not_found("The commit to start from no longer exists.").into()),
            };
        }
        if name.starts_with(REMOTES) {
            if let Some(saved) = &row.setup.consent.saved {
                return Ok(saved.parse()?);
            }
            self.enter(row, Step::Fetching).await?;
            if let Err(error) = self.refresh(repository, name).await {
                let saved = repository.saved(name).await?.map(|saved| SavedBase {
                    commit: saved.commit.id.to_string(),
                    at: saved.updated_at.unwrap_or(saved.commit.committed_at).0,
                });
                let name = short(name).to_owned();
                return Err(Issue::Fetch { name, reason: error.message().into(), saved }.into());
            }
        }
        let found = repository.find_ref(name).await?;
        found.ok_or_else(|| {
            Error::not_found(format!("“{}” no longer exists. Choose another start.", short(name)))
                .into()
        })
    }
}

pub(super) fn diverged(branch: &str, remote: &str) -> Issue {
    Issue::Diverged { branch: branch.to_owned(), remote: short(remote).to_owned() }
}
