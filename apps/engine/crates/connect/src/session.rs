//! What this machine keeps of its account.

use crate::identity::{Identity, is_account, is_id, is_opaque};
use base::{Context, Error, Kind, Result};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Session {
    pub identity: Identity,
    /// Opens the service, and only that.
    pub token: String,
    pub account: String,
    /// The first device of the account, seen when this one joined.
    pub root: String,
}

const LONGEST: u64 = 64 * 1024;

/// One file that only its user can read. It is as good as a key to this machine,
/// so one that others could have read or written is not used.
pub struct Store(PathBuf);

impl Store {
    pub fn new(home: &Path) -> Self {
        Self(home.join("connect").join("identity"))
    }

    pub fn load(&self) -> Result<Option<Session>> {
        let unsafe_ =
            || Error::forbidden(format!("{} can be read or changed by others.", self.0.display()));
        let file = match File::open(&self.0) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            file => {
                file.context(Kind::Unavailable, "The identity of this machine cannot be read.")?
            }
        };
        // Links are not followed: what they lead to is not ours to judge.
        let is_file = fs::symlink_metadata(&self.0).is_ok_and(|found| found.is_file());
        if !is_file || !is_private(&file)? {
            return Err(unsafe_());
        }
        let mut text = String::new();
        file.take(LONGEST).read_to_string(&mut text)?;
        let session: Session = serde_json::from_str(&text).map_err(|_| {
            Error::invalid("The identity of this machine is damaged. Sign out and join again.")
        })?;
        let sound =
            is_opaque(&session.token) && is_account(&session.account) && is_id(&session.root);
        sound
            .then_some(Some(session))
            .ok_or_else(|| Error::invalid("The identity of this machine is damaged."))
    }

    pub fn save(&self, session: &Session) -> Result<()> {
        let failed = "The identity of this machine cannot be saved.";
        let folder = self.0.parent().ok_or_else(|| Error::invalid(failed))?;
        private_folder(folder).context(Kind::Unavailable, failed)?;
        let new = self.0.with_extension(std::process::id().to_string());
        let mut options = File::options();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let saved = options.open(&new).and_then(|mut file| {
            file.write_all(&serde_json::to_vec(session)?)?;
            file.sync_all()?;
            fs::rename(&new, &self.0)
        });
        saved.inspect_err(|_| drop(fs::remove_file(&new))).context(Kind::Unavailable, failed)
    }

    pub fn forget(&self) -> Result<()> {
        match fs::remove_file(&self.0) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => {
                Err(Error::unavailable(format!("{} cannot be deleted.", self.0.display()))
                    .source_error(error))
            }
            _ => Ok(()),
        }
    }
}

#[cfg(unix)]
fn private_folder(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    fs::DirBuilder::new().recursive(true).mode(0o700).create(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}
#[cfg(unix)]
fn is_private(file: &File) -> io::Result<bool> {
    use std::os::unix::fs::MetadataExt;
    let found = file.metadata()?;
    Ok(found.mode() & 0o077 == 0 && found.uid() == crate::user()?)
}
// The profile of a Windows user is closed to others. No service runs there.
#[cfg(windows)]
fn private_folder(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)
}
#[cfg(windows)]
fn is_private(_: &File) -> io::Result<bool> {
    Ok(true)
}
