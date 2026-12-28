//! Repositories that do not exist yet.

use crate::{
    Exclusive, Git, Oid, Opened, Worktree,
    call::{Call, Progress},
    checkouts::discard_folder,
    fetch::unattended_outside,
    refs::missing,
    repository::blocking,
};
use base::{Context, Error, Kind, Result};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::sync::watch;

const SHORT: Duration = Duration::from_secs(60);
const SILENCE: Duration = Duration::from_secs(120);
const LONGEST: Duration = Duration::from_secs(3 * 3600);

impl Git {
    /// Make `folder` a repository with the branch `main`. The folder is created
    /// if needed; files in it stay untouched and uncommitted.
    pub async fn init(&self, folder: &Path) -> Result<Opened> {
        let lead = "The repository could not be created.";
        tokio::fs::create_dir_all(folder).await.context(Kind::Conflict, lead)?;
        if tokio::fs::try_exists(folder.join(".git")).await? {
            return Err(Error::conflict("The folder already is a repository.").code("path-exists"));
        }
        let toolchain = self.toolchain().await?;
        let call = |args: &[&str]| Call::change(toolchain.clone(), folder, SHORT).args(args);
        if toolchain.since(28) {
            call(&["init", "--quiet", "--initial-branch=main"]).bytes(lead).await?;
        } else {
            call(&["init", "--quiet"]).bytes(lead).await?;
            call(&["symbolic-ref", "HEAD", "refs/heads/main"]).bytes(lead).await?;
        }
        self.open(folder).await
    }

    /// Clone `url` into `folder`, which must not exist yet or be empty. If it
    /// fails or the caller goes away, nothing is left behind.
    pub async fn clone_repository(
        &self,
        url: &str,
        folder: &Path,
        progress: Option<watch::Sender<Progress>>,
    ) -> Result<Opened> {
        check_url(url)?;
        let (existed, parent) = blocking({
            let folder = folder.to_path_buf();
            move || prepare(&folder)
        })
        .await?;
        let lead = "The repository could not be cloned.";
        // The destination may be filled by another caller while the network
        // is busy. Only our unique staging folder is ours to clean up.
        let stage = parent.join(format!(".elevenex-clone-{}", base::hex_token(12)));
        let call = Call::change(self.toolchain().await?, &parent, LONGEST)
            .silence(SILENCE)
            .progress(progress)
            .args(["clone", "--progress", "--", url])
            .arg(&stage);
        let (call, folder) = (unattended_outside(call), folder.to_path_buf());
        let (git, to) = (self.clone(), folder.clone());
        let work = |cancel: tokio_util::sync::CancellationToken| async move {
            let waited = cancel.run_until_cancelled(git.host().network.acquire()).await;
            let _connection = waited.and_then(std::result::Result::ok).ok_or_else(|| {
                Error::conflict("The clone was cancelled before it began.").code("cancelled")
            })?;
            tokio::fs::create_dir(&stage).await.context(Kind::Conflict, lead)?;
            let publish = async {
                call.settle_ok(&cancel, lead).await?;
                if existed {
                    // Windows cannot rename over an empty directory. Removing
                    // just the directory fails if anything has appeared in it.
                    tokio::fs::remove_dir(&to).await.context(Kind::Conflict, lead)?;
                }
                tokio::fs::rename(&stage, &to).await.context(Kind::Conflict, lead)
            };
            let result = publish.await;
            if result.is_err() {
                discard_folder(stage).await;
                if existed {
                    let _ = tokio::fs::create_dir(&to).await;
                }
            }
            result
        };
        self.host().attend(work).await?;
        self.open(folder).await
    }
}

/// Whether the target existed as an empty folder, and where to run Git.
fn prepare(folder: &Path) -> Result<(bool, PathBuf)> {
    let existed = match std::fs::read_dir(folder) {
        Err(error) if missing(&error) => Some(false),
        Ok(mut entries) => (entries.next().is_none()
            && std::fs::symlink_metadata(folder)?.is_dir())
        .then_some(true),
        Err(_) => None,
    };
    let existed = existed.ok_or_else(|| {
        Error::conflict(format!("“{}” already exists.", folder.display())).code("path-exists")
    })?;
    let parent = folder
        .parent()
        .filter(|parent| parent.is_absolute())
        .ok_or_else(|| Error::invalid("Choose a folder with a full path.").code("invalid-path"))?;
    std::fs::create_dir_all(parent)
        .context(Kind::Conflict, "The folder for the repository could not be created.")?;
    Ok((existed, parent.to_path_buf()))
}

/// `ext::sh -c …` and similar addresses run a program of their choice.
fn check_url(url: &str) -> Result<()> {
    let runs_a_program = url
        .split_once("::")
        .is_some_and(|(helper, _)| helper.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'));
    if url.trim().is_empty() || url.starts_with('-') || url.contains('\0') || runs_a_program {
        return Err(Error::invalid("That is not the address of a repository.").code("invalid-url"));
    }
    Ok(())
}

impl Worktree {
    /// Give a repository its first commit, without any files: branches and
    /// worktrees need one to start from. Does nothing if there is a commit.
    pub async fn first_commit(&self, turn: &Exclusive) -> Result<Oid> {
        self.repo().turn.check(turn)?;
        if let Some(commit) = self.head().await?.commit {
            return Ok(commit);
        }
        let lead = "The repository could not be prepared.";
        let tree = self.repository().empty_tree().to_string();
        // Written as a tree object first; Git only pretends to have it.
        self.change(["hash-object", "-t", "tree", "-w", "--stdin"], SHORT)
            .await?
            .bytes(lead)
            .await?;
        let message = "Initialize repository\n";
        let commit = ["commit-tree", &tree];
        let (own, _) =
            self.change(["var", "GIT_COMMITTER_IDENT"], SHORT).await?.output(4096).await?;
        let mut call = self.change(commit, SHORT).await?.input(message);
        if !own.exit.success() {
            for role in ["AUTHOR", "COMMITTER"] {
                call = call
                    .env(format!("GIT_{role}_NAME"), "Elevenex")
                    .env(format!("GIT_{role}_EMAIL"), "elevenex@localhost");
            }
        }
        let id: Oid = call.text(lead).await?.parse()?;
        // The old value makes this fail if somebody committed in the meantime.
        let nothing = "0".repeat(tree.len());
        let update = [
            "update-ref",
            "-m",
            "commit (initial): Initialize repository",
            "HEAD",
            &id.to_string(),
            &nothing,
        ];
        self.change(update, SHORT).await?.bytes(lead).await?;
        Ok(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_addresses_that_run_programs() {
        for good in ["https://h/a.git", "git@h:a/b.git", "ssh://h/a", "/a/b", r"C:\a", "h:a::b/c"] {
            assert!(check_url(good).is_ok(), "{good}");
        }
        for bad in ["", "--upload-pack=x", "ext::sh -c x", "fd::7", "a\0b"] {
            assert!(check_url(bad).is_err(), "{bad:?}");
        }
    }
}
