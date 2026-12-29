//! Host-side Git operations for managed outcomes. A provider's sandbox covers
//! none of these commands. Keep them local and never run project programs.

use crate::{
    Repository, Snapshot, Worktree, call::Call, canonical, discover::line, path::from_git,
    repository::blocking,
};
use base::{Error, Result};
use std::{path::PathBuf, sync::Arc};

impl Repository {
    /// A handle for one local checkout, snapshot or comparison. It shares the
    /// same repository lock as ordinary work. Never change the user's config.
    pub async fn managed(&self) -> Result<Self> {
        self.repo.toolchain.require(37, "A managed checkout")?;
        let repository = Self { managed: true, ..self.clone() };
        repository.check_managed_config().await?;
        Ok(repository)
    }

    pub(crate) async fn check_managed_config(&self) -> Result<()> {
        if self.managed {
            check_config(self.read(CONFIG)).await?;
        }
        Ok(())
    }

    pub(crate) fn restrict(&self, call: Call) -> Call {
        if !self.managed {
            return call;
        }
        call.env("GIT_CONFIG_COUNT", "0")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_ATTR_NOSYSTEM", "1")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_ALLOW_PROTOCOL", "")
            .env("GIT_ALTERNATE_OBJECT_DIRECTORIES", "")
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .config("core.fsmonitor=false")
            .config("core.hooksPath=/dev/null")
            .config("submodule.recurse=false")
    }
}

impl Worktree {
    /// Validate the checkout's own config too, including worktree-specific
    /// settings absent when Git runs in the common directory.
    pub async fn managed(&self) -> Result<Self> {
        let mut checkout = self.clone();
        checkout.repository.managed = true;
        self.repo().toolchain.require(37, "A managed checkout")?;
        let tree = checkout.clone();
        blocking(move || tree.verify_managed_location()).await?;
        check_config(checkout.read(CONFIG)).await?;
        Ok(checkout)
    }

    /// Dedicated checkouts have a reciprocal link. A substituted .git file
    /// must never direct the host to another task's index, even in this repo.
    fn verify_managed_location(&self) -> Result<()> {
        self.verify_location()?;
        let marker = self.root.join(".git");
        let expected = self.repo().common.join("worktrees");
        let pointer = self.git_dir.join("gitdir");
        let valid = self.git_dir.parent() == Some(&expected)
            && canonical(&marker).is_ok_and(|real| real == marker)
            && canonical(&pointer).is_ok_and(|real| real == pointer)
            && std::fs::read(&pointer).is_ok_and(|bytes| {
                let path = self.git_dir.join(from_git(line(&bytes)));
                canonical(&path).is_ok_and(|real| real == marker)
            });
        if !valid {
            return Err(Error::conflict(
                "This isolated checkout no longer matches its Git registration.",
            )
            .code("broken-worktree"));
        }
        Ok(())
    }

    /// The caller owns a private engine directory, separated from both the
    /// normal review cache and the other tasks that use this repository.
    pub async fn candidate_store(&self, directory: PathBuf) -> Result<Self> {
        let mut tree = self.managed().await?;
        tree.repository.candidate_objects = Some(Arc::new(directory));
        Ok(tree)
    }

    /// Freeze a managed candidate without calling external clean filters,
    /// asking a remote for objects, or running hooks on the private index.
    pub async fn managed_snapshot(&self) -> Result<Snapshot> {
        self.managed().await?.local_snapshot().await
    }
}

// Inspect names only. A conditional include could activate a different
// command after changing branches. Configured hooks can run even with an
// empty hooks directory. Neither can be authorized by a model.
const CONFIG: [&str; 5] = ["config", "--null", "--name-only", "--no-includes", "--list"];

async fn check_config(call: Call) -> Result<()> {
    let (end, keys) = call.output(256 * 1024).await?;
    end.check("The repository settings could not be checked.")?;
    for key in keys.split(|byte| *byte == 0) {
        let section = key.split(|byte| *byte == b'.').next().unwrap_or_default();
        if matches!(section, b"include" | b"includeif" | b"filter" | b"hook") {
            return Err(Error::forbidden(
                "This repository configures Git filters, hooks or includes that cannot be run unattended. Use an ordinary task.",
            ).code("managed-git-config"));
        }
    }
    Ok(())
}
