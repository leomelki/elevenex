//! Cleaning up registrations of worktrees that Git's own commands refuse to
//! touch. Only for checkouts our rows say are ours.
//!
//! While `git worktree add` runs it marks its registration as locked, so that
//! no cleanup takes it for a leftover. Killed at that moment, it stays locked
//! for ever: Git will neither prune it nor check its branch out elsewhere. Our
//! reservation alone cannot prove who owns the files there now.
//!
//! The other case is a folder that lost its `.git` or became something else.
//! `git worktree remove` insists on a valid one, and `prune` on a missing one.

use base::{Context, Error, Kind, Result};
use std::path::{Path, PathBuf};

/// Free a registration left locked by an interrupted Git checkout. Keep the
/// files beside it in case someone added work while the engine was down.
pub(super) async fn interrupt(common_dir: &Path, root: &Path) -> Result<bool> {
    let (common_dir, root) = (common_dir.to_path_buf(), root.to_path_buf());
    let cleared = tokio::task::spawn_blocking(move || -> Result<bool> {
        let failed = "An unfinished workspace could not be removed.";
        for registration in registrations(&common_dir, &root) {
            let lock = std::fs::read_to_string(registration.join("locked"));
            if !lock.is_ok_and(|reason| reason.trim() == "initializing") {
                continue;
            }
            let mut aside = root.as_os_str().to_owned();
            aside.push(format!(".interrupted-{}", base::hex_token(8)));
            let aside = PathBuf::from(aside);
            std::fs::rename(&root, &aside).context(Kind::Conflict, failed)?;
            // The replacement can reuse this registration name. Do not leave
            // a second .git file that would point to its index.
            std::fs::remove_file(aside.join(".git")).context(Kind::Conflict, failed)?;
            remove(&registration).context(Kind::Conflict, failed)?;
            return Ok(true);
        }
        Ok(false)
    });
    cleared.await.map_err(|error| Error::internal("Cleaning up stopped.").source_error(error))?
}

/// Make Git forget a checkout and leave its folder alone. A person can lock a
/// worktree against exactly that.
pub(super) async fn forget(common_dir: &Path, root: &Path) -> Result<()> {
    let (common_dir, root) = (common_dir.to_path_buf(), root.to_path_buf());
    let forgotten = tokio::task::spawn_blocking(move || -> Result<()> {
        for registration in registrations(&common_dir, &root) {
            if registration.join("locked").exists() {
                return Err(Error::conflict("The workspace is locked.").code("locked"));
            }
            remove(&registration)
                .context(Kind::Conflict, "Git could not be told that a workspace is gone.")?;
        }
        Ok(())
    });
    forgotten.await.map_err(|error| Error::internal("Cleaning up stopped.").source_error(error))?
}

fn remove(folder: &Path) -> std::io::Result<()> {
    match std::fs::remove_dir_all(folder) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// `<common>/worktrees/<name>/gitdir` names the `.git` file of a worktree.
fn registrations(common_dir: &Path, root: &Path) -> Vec<PathBuf> {
    let folder = common_dir.join("worktrees");
    let entries = std::fs::read_dir(&folder).into_iter().flatten().flatten();
    let ours = entries.map(|entry| entry.path()).filter(|registration| {
        let marker = std::fs::read_to_string(registration.join("gitdir")).unwrap_or_default();
        let marker = registration.join(marker.trim_end_matches(['\r', '\n']));
        let marked = marker.parent().and_then(|root| git::canonical(root).ok());
        marked.as_deref() == Some(root) || marker.parent() == Some(root)
    });
    ours.collect()
}
