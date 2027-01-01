//! Turning what a person chose into repositories on disk.

use crate::{Work, task::path_text};
use base::{Context, Error, Kind, Life, Result};
use futures_util::future::{join_all, try_join_all};
use git::{Git, Opened};
use serde::Deserialize;
use std::{
    path::{Path, PathBuf},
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

    let clones = Clones { made: Default::default(), git: git.clone(), life: work.0.life.clone() };
    let cloning = choices.iter().filter_map(|choice| match choice {
        Choice::Clone { url, folder } => Some(clones.make(url, folder)),
        _ => None,
    });
    // Let each concurrent clone report whether it published a folder. Dropping
    // one between publication and registration would strand it on disk.
    for result in join_all(cloning).await {
        result?;
    }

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
    absolute_in(path, std::env::home_dir())
}

/// Below `home` if the path begins with `~`.
pub(crate) fn absolute_in(path: &str, home: Option<PathBuf>) -> Result<PathBuf> {
    let refused = || Error::invalid("Choose a folder with a full path.").code("invalid-path");
    let path = path.trim();
    if path.contains('\0') {
        return Err(refused());
    }
    let path = match path.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with(['/', '\\']) => {
            let home = home.ok_or_else(refused)?;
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
    made: parking_lot::Mutex<Vec<(PathBuf, bool, git::Head)>>,
    git: Git,
    life: Life,
}

impl Clones {
    async fn make(&self, url: &str, folder: &Path) -> Result<()> {
        let existed = tokio::fs::try_exists(folder).await?;
        // Git owns the staging folder until publication. A requested path
        // alone is no proof that a repository found there is ours.
        let opened = self.git.clone_repository(url, folder, None).await?;
        if let Some(clone) = opened.worktree {
            let head = clone.head().await?;
            self.made.lock().push((clone.root().to_owned(), existed, head));
        }
        Ok(())
    }
    pub fn keep(self) {
        self.made.lock().clear();
    }
}

impl Drop for Clones {
    fn drop(&mut self) {
        for (folder, existed, start) in self.made.get_mut().drain(..) {
            let git = self.git.clone();
            self.life.spawn_graceful(async move {
                if !is_untouched(&git, &folder, &start).await {
                    return;
                }
                // Never retry deletion at a destination that may already
                // belong to the next attempt.
                let aside =
                    folder.with_file_name(format!(".elevenex-clone-{}", base::hex_token(12)));
                if let Err(error) = tokio::fs::rename(&folder, &aside).await {
                    tracing::warn!(?error, ?folder, "a clone was left behind");
                    return;
                }
                if existed {
                    let _ = tokio::fs::create_dir(&folder).await;
                }
                if let Err(error) = tokio::fs::remove_dir_all(&aside).await {
                    tracing::warn!(?error, ?aside, "a clone was left behind");
                }
            });
        }
    }
}

/// A whole clone that nobody has begun to use.
async fn is_untouched(git: &Git, folder: &Path, start: &git::Head) -> bool {
    let Ok(clone) = git.worktree(folder).await else { return false };
    clone.root() == folder
        && !clone.is_linked()
        && clone
            .safety()
            .await
            .is_ok_and(|now| now.is_disposable() && now.unpushed == 0 && &now.head == start)
}
