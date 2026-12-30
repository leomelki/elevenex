//! What is on disk now of the repositories and checkouts the earlier engine knew.

use crate::earlier::{Earlier, Repo, Task};
use base::{Error, Result};
use futures_util::future::try_join_all;
use git::{Git, Registered, Repository};
use rustc_hash::FxHashMap;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

/// A linked repository as the engine would link it today.
pub struct Ground {
    pub path: String,
    pub common_dir: String,
    /// A full name, or a commit.
    pub base: Option<String>,
    /// `None` when the repository cannot be read, so that nothing is known.
    pub checkouts: Option<Vec<Registered>>,
    repository: Option<Repository>,
}

/// Where a task was, looked at now.
#[derive(Debug, PartialEq, Eq)]
pub enum Place {
    /// It had no checkout of its own.
    None,
    Here {
        root: String,
        branch: Option<String>,
    },
    /// The folder is gone.
    Missing {
        branch: Option<String>,
    },
    /// The folder is there, but not a checkout of this repository.
    Changed,
    /// It cannot be told now. The engine looks again when it is needed.
    Unknown,
}

pub struct Places {
    pub grounds: FxHashMap<i64, Ground>,
    pub tasks: FxHashMap<i64, Place>,
    /// What tasks that never began were to start from.
    pub starts: FxHashMap<i64, Value>,
}

pub async fn look(git: &Git, earlier: &Earlier) -> Result<Places> {
    let grounds = earlier
        .repos
        .iter()
        .map(|repo| async move { Ok::<_, Error>((repo.id, ground(git, repo).await?)) });
    let grounds: FxHashMap<_, _> = try_join_all(grounds).await?.into_iter().collect();
    let mut tasks = FxHashMap::default();
    let mut starts = FxHashMap::default();
    for task in &earlier.tasks {
        let Some(ground) = grounds.get(&task.repo) else { continue };
        if task.linked && !task.is_main && !task.path.is_empty() {
            let (path, listed) = (PathBuf::from(&task.path), ground.checkouts.clone());
            let place = tokio::task::spawn_blocking(move || place(&path, listed.as_deref()));
            let place = place.await.map_err(|error| {
                Error::internal("A look at a folder stopped.").source_error(error)
            })?;
            tasks.insert(task.id, place);
        }
        if task.finished.is_none()
            && task.start.is_none()
            && let Some(start) = ground.start(task).await
        {
            starts.insert(task.id, start);
        }
    }
    Ok(Places { grounds, tasks, starts })
}

async fn ground(git: &Git, repo: &Repo) -> Result<Ground> {
    let opened = match git.open(&repo.path).await {
        Ok(opened) => opened,
        // Without Git nothing can be told about any of them.
        Err(error)
            if ["missing-program", "git-broken", "git-too-old"]
                .iter()
                .any(|code| error.has_code(code)) =>
        {
            return Err(error);
        }
        Err(error) => {
            tracing::info!(?error, repo = repo.id, "a repository could not be opened");
            return Ok(Ground {
                path: repo.path.clone(),
                common_dir: usual_common_dir(&repo.path),
                base: repo.base.clone().filter(|base| is_full(base)),
                checkouts: None,
                repository: None,
            });
        }
    };
    let repository = opened.repository;
    let root = opened.worktree.as_ref().map_or(repository.common_dir(), git::Worktree::root);
    let checkouts = repository.worktrees().await;
    let mut ground = Ground {
        path: written(root),
        common_dir: written(repository.common_dir()),
        base: None,
        checkouts: checkouts
            .inspect_err(|error| tracing::warn!(?error, repo = repo.id, "no list of worktrees"))
            .ok(),
        repository: Some(repository),
    };
    if let Some(base) = &repo.base {
        ground.base = ground.full(base).await;
    }
    Ok(ground)
}

/// Right if the folder comes back as what it was in all but unusual cases. In
/// those the engine says that the repository has to be added again.
fn usual_common_dir(path: &str) -> String {
    let path = Path::new(path);
    if path.extension().is_some_and(|end| end == "git") {
        return written(path);
    }
    written(&path.join(".git"))
}

/// Everything the earlier engine stored went through text already.
fn written(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn is_full(name: &str) -> bool {
    name.starts_with("refs/") || is_commit(name)
}
pub fn is_commit(name: &str) -> bool {
    name.parse::<git::Oid>().is_ok()
}

impl Ground {
    /// A branch may have been stored by its short name.
    async fn full(&self, name: &str) -> Option<String> {
        if is_full(name) {
            return Some(name.to_owned());
        }
        for place in ["refs/heads/", "refs/remotes/"] {
            let full = format!("{place}{name}");
            if let Some(repository) = &self.repository
                && repository.find_ref(&full).await.is_ok_and(|found| found.is_some())
            {
                return Some(full);
            }
        }
        None
    }

    /// `work`'s own words for what a task is to be on, from the choices that
    /// were made when it was created.
    async fn start(&self, task: &Task) -> Option<Value> {
        let text = |key: &str| task.setup[key].as_str().filter(|text| !text.is_empty());
        let branch = text("branchName")?;
        let short = |name: &str| name.strip_prefix("refs/heads/").unwrap_or(name).to_owned();
        if task.snapshot || text("checkoutMode") == Some("snapshot") {
            let full = match text("resolvedCommit").filter(|commit| is_commit(commit)) {
                Some(commit) => commit.to_owned(),
                None => self.full(branch).await?,
            };
            return Some(json!({ "snapshot": full }));
        }
        if text("mode") == Some("new") {
            let name = short(text("localBranch").unwrap_or(branch));
            if task.setup["branchPrepared"] == true {
                return Some(json!({ "branch": format!("refs/heads/{name}") }));
            }
            let base = match text("baseRef") {
                Some(base) => self.full(base).await,
                None => None,
            };
            return Some(json!({ "new": { "branch": name, "base": base, "named": true } }));
        }
        let full = self.full(branch).await;
        Some(json!({ "branch": full.unwrap_or_else(|| format!("refs/heads/{branch}")) }))
    }
}

/// Blocking.
fn place(path: &Path, listed: Option<&[Registered]>) -> Place {
    let Some(listed) = listed else { return Place::Unknown };
    let gone = |error: &std::io::Error| {
        use std::io::ErrorKind::{NotADirectory, NotFound};
        matches!(error.kind(), NotFound | NotADirectory)
    };
    let real = match git::canonical(path) {
        Ok(real) if real.is_dir() => real,
        Ok(_) => return Place::Missing { branch: None },
        Err(error) if gone(&error) => {
            let entry = listed.iter().find(|entry| entry.root == path);
            return Place::Missing { branch: entry.and_then(|entry| entry.holds.clone()) };
        }
        Err(_) => return Place::Unknown,
    };
    match listed.iter().find(|entry| entry.root == real) {
        Some(entry) if real.join(".git").exists() => {
            Place::Here { root: written(&entry.root), branch: entry.head.branch.clone() }
        }
        _ => Place::Changed,
    }
}
