//! Turning what a person chose into repositories on disk.

use crate::{Work, task::path_text};
use base::{Context, Error, Kind, Life, Result};
use futures_util::future::try_join_all;
use git::{Git, Opened};
use serde::Deserialize;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

/// `WorkspaceRepositorySetup` in `packages/shared`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Source {
    /// Absolute, or below `~`.
    pub path: String,
    /// Clone this address into `path`, which must not exist yet or be empty.
    #[serde(default)]
    pub clone: Option<String>,
    /// Make `path` a repository if it is not one. Its files stay uncommitted.
    #[serde(default)]
    pub initialize: bool,
}

/// A repository as it is linked to a project.
#[derive(Debug)]
pub(super) struct Linked {
    pub name: String,
    pub path: String,
    pub common_dir: String,
}

pub(super) struct Prepared {
    repositories: Vec<Linked>,
    clones: Clones,
}

impl Prepared {
    pub fn into_parts(self) -> (Vec<Linked>, Clones) {
        (self.repositories, self.clones)
    }
}

const FIRST_COMMIT: Duration = Duration::from_secs(30);

/// Look at everything first, so that a mistake in one choice changes nothing.
/// Then clone, which can fail and be undone, and only then make repositories.
pub(super) async fn prepare(work: &Work, sources: Vec<Source>) -> Result<Prepared> {
    let git = &work.0.git;
    let checks = sources.into_iter().map(|source| check(git, source));
    let choices = try_join_all(checks).await?;
    let mut seen: Vec<&Path> = choices.iter().map(Choice::identity).collect();
    seen.sort_unstable();
    if seen.windows(2).any(|pair| pair[0] == pair[1]) {
        return Err(Error::invalid("The same repository was chosen twice.").code("duplicate-path"));
    }

    let clones = Clones { made: Arc::default(), git: git.clone(), life: work.0.life.clone() };
    let cloning = choices.iter().filter_map(|choice| match choice {
        Choice::Clone { url, folder } => Some(clones.make(url, folder)),
        _ => None,
    });
    try_join_all(cloning).await?;

    let mut repositories = Vec::new();
    for choice in &choices {
        let opened = match choice {
            Choice::Linked(opened) => opened.clone(),
            Choice::Clone { folder, .. } => git.open(folder).await?,
            Choice::Initialize { folder } => {
                let opened = git.init(folder).await?;
                if let Some(worktree) = &opened.worktree {
                    let turn = opened.repository.exclusive("Preparing it", FIRST_COMMIT).await?;
                    worktree.first_commit(&turn).await?;
                }
                opened
            }
        };
        repositories.push(linked(&opened)?);
    }
    Ok(Prepared { repositories, clones })
}

enum Choice {
    Linked(Opened),
    Clone { url: String, folder: PathBuf },
    Initialize { folder: PathBuf },
}

impl Choice {
    fn identity(&self) -> &Path {
        match self {
            Self::Linked(opened) => opened.repository.common_dir(),
            Self::Clone { folder, .. } | Self::Initialize { folder } => folder,
        }
    }
}

async fn check(git: &Git, source: Source) -> Result<Choice> {
    let folder = absolute(&source.path)?;
    if let Some(url) = source.clone {
        if source.initialize {
            return Err(Error::invalid("Clone a repository or create one, not both.")
                .code("invalid-repositories"));
        }
        if !is_empty_or_missing(&folder).await {
            return Err(Error::conflict(format!(
                "{} already exists. Choose that folder instead of cloning.",
                folder.display()
            ))
            .code("path-exists"));
        }
        return Ok(Choice::Clone { url, folder });
    }
    let found = match tokio::fs::metadata(&folder).await {
        Ok(found) if !found.is_dir() => {
            let message = format!("{} is not a folder.", folder.display());
            return Err(Error::invalid(message).code("invalid-path"));
        }
        Ok(_) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => {
            let message = format!("{} could not be opened.", folder.display());
            return Err(error).context(Kind::Forbidden, message);
        }
    };
    if !found && !source.initialize {
        let message = format!("{} does not exist.", folder.display());
        return Err(Error::not_found(message).code("missing-directory"));
    }
    if !found {
        return Ok(Choice::Initialize { folder });
    }
    let folder = git::canonical(&folder)?;
    match git.open(&folder).await {
        Ok(opened) if top(&opened) == folder => Ok(Choice::Linked(opened)),
        // Inside another repository. Only an explicit wish makes one in there.
        Ok(opened) if !source.initialize => Err(Error::invalid(format!(
            "{} is inside a repository. Choose its top folder, {}.",
            folder.display(),
            top(&opened).display()
        ))
        .code("not-repository-top")),
        Err(error) if !(source.initialize && error.has_code("not-a-repository")) => Err(error),
        _ => Ok(Choice::Initialize { folder }),
    }
}

fn top(opened: &Opened) -> &Path {
    opened.worktree.as_ref().map_or(opened.repository.common_dir(), |worktree| worktree.root())
}

fn linked(opened: &Opened) -> Result<Linked> {
    let path = top(opened);
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned());
    let name = name.unwrap_or_else(|| "repository".to_owned());
    let bare = opened.worktree.is_none();
    Ok(Linked {
        name: name.strip_suffix(".git").filter(|_| bare).unwrap_or(&name).to_owned(),
        path: path_text(path)?,
        common_dir: path_text(opened.repository.common_dir())?,
    })
}

fn absolute(path: &str) -> Result<PathBuf> {
    let refused = || Error::invalid("Choose a folder with a full path.").code("invalid-path");
    let path = path.trim();
    if path.contains('\0') {
        return Err(refused());
    }
    let path = match path.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with(['/', '\\']) => {
            let home = std::env::home_dir().ok_or_else(refused)?;
            home.join(rest.trim_start_matches(['/', '\\']))
        }
        _ => PathBuf::from(path),
    };
    // Also resolves `..`, so that one folder has one spelling.
    let path = std::path::absolute(&path).ok().filter(|_| path.is_absolute());
    path.ok_or_else(refused)
}

async fn is_empty_or_missing(folder: &Path) -> bool {
    match tokio::fs::read_dir(folder).await {
        Ok(mut entries) => matches!(entries.next_entry().await, Ok(None)),
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

/// Clones made for something that is not saved yet. Dropped before that, it
/// removes them again: trying once more would otherwise find them in the way.
pub(super) struct Clones {
    made: Arc<parking_lot::Mutex<Vec<(PathBuf, bool)>>>,
    git: Git,
    life: Life,
}

impl Clones {
    async fn make(&self, url: &str, folder: &Path) -> Result<()> {
        let existed = tokio::fs::try_exists(folder).await?;
        // Before it begins: it may be done at the moment this is given up, and
        // then neither side would feel responsible.
        self.made.lock().push((folder.to_path_buf(), existed));
        let cloned = self.git.clone_repository(url, folder, None).await;
        if cloned.is_err() {
            self.made.lock().retain(|(made, _)| made != folder);
        }
        cloned.map(drop)
    }
    pub fn keep(self) {
        self.made.lock().clear();
    }
}

impl Drop for Clones {
    fn drop(&mut self) {
        for (folder, existed) in std::mem::take(&mut *self.made.lock()) {
            let git = self.git.clone();
            self.life.spawn_graceful(async move {
                // It may still be ending, and virus scanners hold new files for
                // a moment.
                let mut untouched = false;
                for wait in [0, 50, 200, 800, 3200] {
                    tokio::time::sleep(Duration::from_millis(wait)).await;
                    untouched = untouched || is_untouched(&git, &folder).await;
                    if untouched {
                        let _ = tokio::fs::remove_dir_all(&folder).await;
                    }
                    if tokio::fs::try_exists(&folder).await.is_ok_and(|exists| !exists) {
                        if existed {
                            let _ = tokio::fs::create_dir(&folder).await;
                        }
                        return;
                    }
                }
                tracing::warn!(?folder, "a clone that nobody uses was left behind");
            });
        }
    }
}

/// A whole clone that nobody has begun to use.
async fn is_untouched(git: &Git, folder: &Path) -> bool {
    match git.worktree(folder).await {
        Ok(clone) => clone.status().await.is_ok_and(|status| status.is_clean()),
        Err(_) => false,
    }
}
