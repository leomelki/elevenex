use super::{Root, Spot};
use crate::{
    Digest, TreePath, Version,
    fault::{Explain, blocking, busy, explain, is_busy, moved},
    path::UNFINISHED,
    root::Document,
};
use base::{Error, Result};
use bytes::Bytes;
use parking_lot::Mutex;
use serde::Serialize;
use std::{
    ffi::OsString,
    fs::{self, File, Metadata, OpenOptions},
    io::{self, ErrorKind, Write},
    path::PathBuf,
    time::Duration,
};

/// What the caller believes is there now. Anything else is a conflict.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Expected {
    Nothing,
    /// Exactly these contents. For documents a person has been editing.
    Digest(Digest),
    /// The same state as in an earlier [`crate::Stat`]. For files of any size.
    Version(Version),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    pub digest: Digest,
    pub version: Version,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Removal {
    File(Expected),
    EmptyFolder,
    /// A folder with everything in it. Links inside are removed, not followed.
    Tree,
}

/// Saves of the same file inside the engine are decided one at a time, so of
/// two that expect the same state exactly one wins. Held for two system calls.
static DECIDING: Mutex<()> = Mutex::new(());

impl Root {
    /// Replace or create a document in one step: a reader sees the old contents
    /// or the new ones, also after a crash.
    ///
    /// Bytes are stored exactly as given, so line endings are the caller's. A
    /// link is kept and what it leads to is changed. Permissions are kept. Saving
    /// what is already there succeeds without writing, which makes a retry safe.
    ///
    /// Another program that writes the file in the instant between the last check
    /// and the replacement is not noticed.
    pub async fn write(&self, place: &TreePath, bytes: Bytes, expected: Expected) -> Result<Saved> {
        let (root, place) = (self.clone(), place.clone());
        blocking(move || root.write_now(&place, &bytes, &expected)).await
    }

    pub(crate) fn write_now(
        &self,
        place: &TreePath,
        bytes: &[u8],
        expected: &Expected,
    ) -> Result<Saved> {
        if bytes.len() as u64 > Document::LIMIT {
            return Err(
                Error::too_large("This file is too large to save here.").code("file-too-large")
            );
        }
        let spot = self.destination(place)?;
        let digest = Digest::of(bytes);
        let before = present(&spot)?;
        if let Some(before) = &before
            && before.len() == bytes.len() as u64
        {
            let current = self.read_now(place, Document::LIMIT)?;
            if current.digest == digest {
                return Ok(Saved { digest, version: current.version });
            }
        }
        let version = self
            .replace(place, &spot, before, expected, |mut file| file.write_all(bytes).explain())?;
        Ok(Saved { digest, version })
    }

    /// Publish what `fill` writes at `place`, with the guarantees of
    /// [`Self::write`] and for any size.
    pub(crate) fn put_now(
        &self,
        place: &TreePath,
        expected: &Expected,
        fill: impl FnOnce(&File) -> Result<()>,
    ) -> Result<Version> {
        let spot = self.destination(place)?;
        let before = present(&spot)?;
        self.replace(place, &spot, before, expected, fill)
    }

    fn replace(
        &self,
        place: &TreePath,
        spot: &Spot,
        before: Option<Metadata>,
        expected: &Expected,
        fill: impl FnOnce(&File) -> Result<()>,
    ) -> Result<Version> {
        let before = self.agree(place, before, expected)?;
        let unfinished = Unfinished::create(spot, before.as_ref())?;
        fill(&unfinished.file)?;
        unfinished.publish(spot, before.as_ref())
    }

    /// Follow links to the file to replace, or find the free name to create.
    fn destination(&self, place: &TreePath) -> Result<Spot> {
        match self.find(place) {
            Err(error) if error.has_code("missing") => {
                let spot = self.entry(place)?;
                if spot.link {
                    return Err(Error::conflict("This link leads to a file that does not exist.")
                        .code("broken-link"));
                }
                Ok(spot)
            }
            found => found,
        }
    }

    /// Compare what is there with what the caller expects.
    fn agree(
        &self,
        place: &TreePath,
        before: Option<Metadata>,
        expected: &Expected,
    ) -> Result<Option<Metadata>> {
        let conflict = |message| Err(Error::conflict(message).code("file-conflict"));
        match (&before, expected) {
            (None, Expected::Nothing) => return Ok(None),
            (None, _) => return conflict("This file was deleted in the meantime."),
            (Some(_), Expected::Nothing) => return Err(explain(ErrorKind::AlreadyExists.into())),
            (Some(before), Expected::Version(version)) if Version::of(before) == *version => {}
            (Some(before), Expected::Digest(digest)) => {
                let current = self.read_now(place, Document::LIMIT)?;
                if current.digest != *digest || current.version != Version::of(before) {
                    return conflict("This file changed on disk since it was opened.");
                }
            }
            _ => return conflict("This file changed on disk since it was opened."),
        }
        Ok(before)
    }

    /// Create a folder and the ones above it. False if it was there already.
    pub async fn create_folder(&self, place: &TreePath) -> Result<bool> {
        let (root, place) = (self.clone(), place.clone());
        blocking(move || root.create_folder_now(&place)).await
    }

    pub(crate) fn create_folder_now(&self, place: &TreePath) -> Result<bool> {
        match self.folder(place) {
            Ok(_) => return Ok(false),
            Err(error) if error.has_code("missing") => {}
            Err(error) => return Err(error),
        }
        if let Some(parent) = place.parent() {
            self.create_folder_now(&parent)?;
        }
        let spot = self.entry(place)?;
        match fs::create_dir(spot.path()) {
            Ok(()) => Ok(true),
            // Someone else created it first, which is what was asked for.
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                self.folder(place).map(|_| false)
            }
            Err(error) => Err(explain(error)),
        }
    }

    /// Move a file or folder. Never replaces anything, except that the letter
    /// case of a name can change where names ignore it.
    pub async fn rename(&self, from: &TreePath, to: &TreePath) -> Result<()> {
        let (root, from, to) = (self.clone(), from.clone(), to.clone());
        blocking(move || root.rename_now(&from, &to)).await
    }

    fn rename_now(&self, from: &TreePath, to: &TreePath) -> Result<()> {
        if to.is_within(from) && to != from {
            return Err(
                Error::invalid("A folder cannot be moved into itself.").code("invalid-path")
            );
        }
        let source = self.entry(from)?;
        let old = source.child()?.to_owned();
        let entry = source.folder.stat(&old).explain()?;
        let target = self.entry(to)?;
        let mut new = target.child()?.to_owned();
        let changing_case = target.folder.exists(&new).explain()?;
        if changing_case {
            let real = |spot: &Spot| fs::canonicalize(spot.folder.path());
            let same_folder = real(&source).explain()? == real(&target).explain()?;
            if !same_folder || old != new || from == to {
                return Err(explain(ErrorKind::AlreadyExists.into()));
            }
            // The same entry in another letter case.
            new = OsString::from(to.name().unwrap_or_default());
        } else if cfg!(unix) && entry.is_file() {
            // Unlike a rename, creating a second name never replaces a file that
            // appeared this instant.
            match fs::hard_link(source.path(), target.path()) {
                Ok(()) => return fs::remove_file(source.path()).explain(),
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                    return Err(explain(error));
                }
                // This file system has no hard links.
                Err(_) => {}
            }
        }
        patiently(|| {
            // A retry can be hundreds of milliseconds after the first check.
            let _deciding = DECIDING.lock();
            if !changing_case && target.folder.exists(&new)? {
                return Err(ErrorKind::AlreadyExists.into());
            }
            fs::rename(source.folder.at(&old), target.folder.at(&new))
        })
        .explain()
    }

    /// Remove an entry. A link is removed itself, not what it leads to.
    pub async fn remove(&self, place: &TreePath, removal: Removal) -> Result<()> {
        let (root, place) = (self.clone(), place.clone());
        blocking(move || root.remove_now(&place, &removal)).await
    }

    fn remove_now(&self, place: &TreePath, removal: &Removal) -> Result<()> {
        let spot = self.entry(place)?;
        let name = spot.child()?;
        let entry = spot.folder.stat(name).explain()?;
        let path = spot.path();
        if entry.is_symlink() {
            // Windows keeps a link to a folder as a kind of folder.
            return fs::remove_file(&path).or_else(|_| fs::remove_dir(&path)).explain();
        }
        match removal {
            Removal::File(_) if !entry.is_file() => Err(explain(ErrorKind::IsADirectory.into())),
            Removal::File(expected) => {
                if *expected == Expected::Nothing {
                    return Err(Error::invalid("Say which version of the file to delete."));
                }
                let version = Version::of(&entry);
                self.agree(place, Some(entry), expected)?;
                let removed = patiently(|| {
                    let _deciding = DECIDING.lock();
                    if Version::of(&fs::symlink_metadata(&path)?) != version {
                        return Ok(false);
                    }
                    fs::remove_file(&path).map(|()| true)
                })
                .explain()?;
                if !removed {
                    return Err(Error::conflict("This file changed on disk before deletion.")
                        .code("file-conflict"));
                }
                Ok(())
            }
            Removal::EmptyFolder => patiently(|| fs::remove_dir(&path)).explain(),
            Removal::Tree if entry.is_file() => Err(explain(ErrorKind::NotADirectory.into())),
            Removal::Tree => {
                if path.join(".git").symlink_metadata().is_ok() {
                    return Err(Error::conflict(
                        "This folder is a Git repository of its own. Delete it outside Elevenex.",
                    )
                    .code("contains-repository"));
                }
                // Safe against links that appear while it runs.
                fs::remove_dir_all(&path).explain()
            }
        }
    }
}

fn present(spot: &Spot) -> Result<Option<Metadata>> {
    match spot.folder.stat(spot.child()?) {
        Ok(entry) if entry.is_file() => Ok(Some(entry)),
        Ok(entry) if entry.is_dir() => Err(explain(ErrorKind::IsADirectory.into())),
        Ok(_) => Err(moved()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(explain(error)),
    }
}

/// New contents beside the file they are for. Removed unless published.
struct Unfinished {
    file: File,
    path: PathBuf,
}

impl Unfinished {
    fn create(spot: &Spot, replaces: Option<&Metadata>) -> Result<Self> {
        if replaces.is_some() {
            check_writable(spot)?;
        }
        let name = format!("{UNFINISHED}{}", base::hex_token(8));
        let path = spot.folder.at(name.as_ref());
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        // Until it has the permissions of the original, nobody else may read it.
        #[cfg(unix)]
        if replaces.is_some() {
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        }
        let file = options.open(&path).explain()?;
        Ok(Self { file, path })
    }

    /// Make it durable, then give it the name, if nothing changed meanwhile.
    fn publish(self, spot: &Spot, before: Option<&Metadata>) -> Result<Version> {
        #[cfg(unix)]
        if let Some(before) = before {
            use std::os::unix::fs::{MetadataExt, fchown};
            // Only possible for our own groups. Must precede the mode, which it resets.
            let _ = fchown(&self.file, None, Some(before.gid()));
            self.file.set_permissions(before.permissions()).explain()?;
        }
        self.file.sync_all().explain()?;
        let version = Version::of(&fs::symlink_metadata(&self.path).explain()?);
        let target = spot.path();
        let replaced = patiently(|| {
            let _deciding = DECIDING.lock();
            let now = match fs::symlink_metadata(&target) {
                Ok(now) => Some(Version::of(&now)),
                Err(error) if error.kind() == ErrorKind::NotFound => None,
                Err(error) => return Err(error),
            };
            match before.map(Version::of) {
                None => create(&self.path, &target).map(|()| true),
                before if before == now => fs::rename(&self.path, &target).map(|()| true),
                _ => Ok(false),
            }
        })
        .map_err(|error| match error.kind() {
            // The folder and the file proved writable, so someone holds the file.
            ErrorKind::PermissionDenied if cfg!(windows) => busy(error),
            _ => explain(error),
        })?;
        if !replaced {
            return Err(Error::conflict("This file changed on disk while it was being saved.")
                .code("file-conflict"));
        }
        spot.folder.sync();
        Ok(version)
    }
}

impl Drop for Unfinished {
    fn drop(&mut self) {
        // Already gone when it was renamed into place.
        let _ = fs::remove_file(&self.path);
    }
}

/// Give a finished file its name without ever replacing another.
fn create(finished: &std::path::Path, target: &std::path::Path) -> io::Result<()> {
    match fs::hard_link(finished, target) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => Err(error),
        // No hard links here, as on exFAT. Reserve the name, then fill it: there
        // were no earlier contents to lose.
        Err(_) => {
            let mut target_file = OpenOptions::new().write(true).create_new(true).open(target)?;
            let filled = File::open(finished)
                .and_then(|mut finished| io::copy(&mut finished, &mut target_file))
                .and_then(|_| target_file.sync_all());
            if filled.is_err() {
                let _ = fs::remove_file(target);
            }
            filled
        }
    }
}

/// Replacing a file needs only a writable folder, so ask the file itself.
fn check_writable(spot: &Spot) -> Result<()> {
    let mut options = OpenOptions::new();
    options.write(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(
        &mut options,
        libc::O_NOFOLLOW | libc::O_NONBLOCK,
    );
    match options.open(spot.path()) {
        Err(error) if error.kind() == ErrorKind::PermissionDenied => {
            Err(Error::forbidden("This file is read-only.").code("read-only").source_error(error))
        }
        // Busy counts as writable: replacing it may still work.
        _ => Ok(()),
    }
}

/// Retry for about half a second while another program holds the file. Windows
/// reports a name that is about to disappear as "access denied".
fn patiently<T>(mut attempt: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    let mut wait = Duration::from_millis(5);
    loop {
        match attempt() {
            Err(error)
                if wait < Duration::from_millis(400)
                    && (is_busy(&error)
                        || cfg!(windows) && error.kind() == ErrorKind::PermissionDenied) =>
            {
                std::thread::sleep(wait);
                wait *= 2;
            }
            outcome => return outcome,
        }
    }
}
