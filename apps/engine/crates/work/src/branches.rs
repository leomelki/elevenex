//! Choosing a branch, and having it ready by the time it was chosen.

use crate::{
    Work,
    setup::{LONGEST_BRANCH, REMOTES},
    task::path_text,
};
use base::{RepoId, Result};
use git::{BranchQuery, Registered, Repository, Where};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde::Serialize;
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};

#[derive(Clone, Debug, Default)]
pub struct BranchSearch {
    /// Part of the name, in any letter case.
    pub text: String,
    /// At most 100.
    pub limit: usize,
    /// Also branches that only a remote has.
    pub remote: bool,
}

/// `WorkspaceBranch` in `packages/shared`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchChoice {
    /// `feature/x`, or `origin/feature/x`.
    pub name: String,
    /// `refs/heads/…` or `refs/remotes/…`.
    #[serde(rename = "ref")]
    pub full: String,
    /// Of a remote branch: the local one a task on it would use.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_branch: Option<String>,
    /// Checked out in the folder the project was made from.
    pub current: bool,
    pub is_default: bool,
    /// What a new task starts from unless something else is chosen.
    pub default_base: Option<String>,
    /// The task that has the branch, which only one can.
    pub held_task_name: Option<String>,
}

/// When remote branches were last brought up to date in this run.
#[derive(Default)]
pub(crate) struct Freshness(Mutex<FxHashMap<(PathBuf, String), Instant>>);

const REMEMBERED: usize = 512;
/// The longest a fetch may take before Git's own limits end it.
const FETCH: Duration = Duration::from_secs(20 * 60);

impl Freshness {
    pub fn is_fresh(&self, key: &(PathBuf, String), limit: Duration) -> bool {
        self.0.lock().get(key).is_some_and(|at| at.elapsed() < limit)
    }
    fn note(&self, key: (PathBuf, String)) {
        let mut fetched = self.0.lock();
        if fetched.len() >= REMEMBERED {
            fetched.clear();
        }
        fetched.insert(key, Instant::now());
    }
}

impl Work {
    /// Branches for a picker, best match first. Without a text the default
    /// comes first and local and remote ones take turns, so that neither hides
    /// the other. Opening the picker also begins to fetch the default base.
    pub async fn branches(&self, repo: RepoId, search: BranchSearch) -> Result<Vec<BranchChoice>> {
        Box::pin(self.find_branches(repo, search)).await
    }

    async fn find_branches(&self, repo: RepoId, search: BranchSearch) -> Result<Vec<BranchChoice>> {
        let limit = search.limit.clamp(1, 100);
        let repository = self.repository_of(repo).await?;
        let (path, base) = self
            .0
            .store
            .read(move |db| {
                Ok(db.query_row(
                    "SELECT path, base_ref FROM repo WHERE id = ?1",
                    [repo.get()],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
                )?)
            })
            .await?;
        let here = self.0.git.open(path).await.ok().and_then(|opened| opened.worktree);
        let default = async {
            match base {
                Some(base) => Ok(Some(base)),
                None => repository.default_base().await,
            }
        };
        let remotes =
            async { if search.remote { repository.remotes().await } else { Ok(Vec::new()) } };
        let (default, listed, remotes) =
            tokio::try_join!(default, repository.worktrees(), remotes)?;
        let page = |place| {
            let query = BranchQuery { text: search.text.clone(), place, skip: 0, limit };
            repository.branch_page(query, here.as_ref(), default.as_deref(), &listed)
        };
        let found = match (search.remote, search.text.trim().is_empty()) {
            (false, _) => page(Where::Local).await?.branches,
            (true, false) => page(Where::Everywhere).await?.branches,
            (true, true) => {
                self.warm(&repository, default.as_deref());
                let (local, remote) = tokio::try_join!(page(Where::Local), page(Where::Remote))?;
                taking_turns(local.branches, remote.branches)
            }
        };
        let holders = self.holders(&repository, listed).await?;
        let mut choices: Vec<BranchChoice> = found
            .into_iter()
            .filter(|branch| branch.name.len() <= LONGEST_BRANCH)
            .map(|branch| {
                let remote_branch =
                    branch.remote.then(|| local_name(&branch.full, &remotes)).flatten();
                let local = remote_branch.as_deref().unwrap_or(&branch.name);
                BranchChoice {
                    held_task_name: holders.get(local).cloned(),
                    current: branch.current,
                    is_default: default.as_deref() == Some(branch.full.as_str()),
                    default_base: default.clone(),
                    remote_branch,
                    name: branch.name,
                    full: branch.full,
                }
            })
            .collect();
        if search.text.trim().is_empty() {
            choices.sort_by_key(|choice| !choice.is_default);
        }
        choices.truncate(limit);
        Ok(choices)
    }

    /// Task names by the branch they claim or really have.
    async fn holders(
        &self,
        repository: &Repository,
        listed: Vec<Registered>,
    ) -> Result<FxHashMap<String, String>> {
        let common = path_text(repository.common_dir())?;
        let checked_out: FxHashMap<_, _> = listed
            .into_iter()
            .filter_map(|entry| {
                Some((entry.root.into_os_string().into_string().ok()?, entry.holds))
            })
            .collect();
        let read = self.0.store.read(move |db| {
            let mut select = db.prepare_cached(
                "SELECT t.name, t.branch, t.path, t.finished_at IS NOT NULL FROM repo r
                 JOIN task t ON t.repo_id = r.id
                 WHERE r.common_dir = ?1 AND (t.finished_at IS NULL OR t.worktree_id IS NOT NULL)",
            )?;
            let mut rows = select.query([common])?;
            let mut holders = FxHashMap::default();
            while let Some(row) = rows.next()? {
                let (name, branch): (String, String) = (row.get(0)?, row.get(1)?);
                let place: Option<String> = row.get(2)?;
                let real = place.and_then(|path| checked_out.get(&path));
                // What is checked out counts, not what was last seen.
                let holds = match real {
                    Some(holds) => holds.clone(),
                    None => Some(branch).filter(|branch| !branch.is_empty()),
                };
                holders.extend(holds.map(|branch| (branch, name)));
            }
            Ok(holders)
        });
        read.await
    }

    /// Fetch what the next task will probably start from, before it is asked
    /// for. Preparing it then joins the fetch or finds it done.
    fn warm(&self, repository: &Repository, base: Option<&str>) {
        let Some(base) = base.filter(|base| base.starts_with(REMOTES)) else { return };
        let (work, repository, base) = (self.clone(), repository.background(), base.to_owned());
        self.0.life.spawn(async move {
            if let Err(error) = work.refresh(&repository, &base).await {
                tracing::debug!(?error, "a base was not fetched in advance");
            }
        });
    }

    /// The same for somebody who is about to write a first message, which will
    /// probably be about this repository.
    pub async fn warm_repository(&self, repo: RepoId) -> Result<()> {
        let repository = self.repository_of(repo).await?;
        let base = self.0.store.read(move |db| {
            let sql = "SELECT base_ref FROM repo WHERE id = ?1";
            Ok(db.query_row(sql, [repo.get()], |row| row.get::<_, Option<String>>(0))?)
        });
        let base = match base.await? {
            Some(base) => Some(base),
            None => repository.default_base().await?,
        };
        self.warm(&repository, base.as_deref());
        Ok(())
    }

    /// Bring a remote branch up to date, unless that has just been done or
    /// there is no remote to ask any more.
    pub(crate) async fn refresh(&self, repository: &Repository, full: &str) -> Result<()> {
        let key = (repository.common_dir().to_path_buf(), full.to_owned());
        if !self.0.fresh.is_fresh(&key, self.0.limits.fresh)
            && repository.fetch_if_configured(full, FETCH).await?.is_some()
        {
            self.0.fresh.note(key);
        }
        Ok(())
    }
}

/// `refs/remotes/origin/feature/x` is `feature/x` here.
fn local_name(full: &str, remotes: &[String]) -> Option<String> {
    let rest = full.strip_prefix(REMOTES)?;
    let names = remotes.iter().filter_map(|remote| rest.strip_prefix(remote)?.strip_prefix('/'));
    names.min_by_key(|name| name.len()).map(str::to_owned)
}

fn taking_turns<T>(first: Vec<T>, second: Vec<T>) -> Vec<T> {
    let (mut first, mut second) = (first.into_iter(), second.into_iter());
    let mut mixed = Vec::new();
    loop {
        let pair = [first.next(), second.next()];
        if pair.iter().all(Option::is_none) {
            return mixed;
        }
        mixed.extend(pair.into_iter().flatten());
    }
}
