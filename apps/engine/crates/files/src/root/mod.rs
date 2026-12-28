//! Access to one granted folder and nothing else.

mod pin;
mod read;
mod transfer;
mod write;

pub(crate) use pin::{Folder, open_unlinked};
pub use read::{Chunks, Document, Entry, FileReader, Listing, Stat, What};
pub use transfer::Copied;
pub use write::{Expected, Removal, Saved};

use crate::{
    TreePath,
    fault::{Explain, blocking, moved},
    path::outside,
};
use base::{Error, Result};
use std::{
    borrow::Cow,
    ffi::{OsStr, OsString},
    fs::Metadata,
    path::{Path, PathBuf},
    sync::Arc,
};

/// A folder, or a single file, that a caller may use. Cheap to clone.
///
/// Links are followed when they lead somewhere inside. What a request reaches is
/// always decided by where things really are, not by how they are spelled:
/// links, junctions, short names and other letter cases all resolve first. A
/// second name for the same file data (a hard link) cannot be told apart from
/// the file, so it counts as being inside.
#[derive(Clone, Debug)]
pub struct Root(Arc<Grant>);

#[derive(Debug)]
struct Grant {
    /// Real location, free of links. In long form (`\\?\C:\…`) on Windows, where
    /// that also turns off the special meaning of names.
    folder: PathBuf,
    /// Set when only this file in `folder` was granted.
    only: Option<OsString>,
    identity: Identity,
}

/// Where something really is, with its folder held still.
pub(crate) struct Spot {
    pub folder: Folder,
    /// `None` for the root itself.
    pub name: Option<OsString>,
    /// Whether the last name that was asked for is a link.
    pub link: bool,
}

impl Spot {
    /// Valid while this value lives.
    pub fn path(&self) -> PathBuf {
        match &self.name {
            Some(name) => self.folder.at(name),
            None => self.folder.path().to_owned(),
        }
    }
    pub fn stat(&self) -> std::io::Result<Metadata> {
        match &self.name {
            Some(name) => self.folder.stat(name),
            None => std::fs::metadata(self.folder.path()),
        }
    }
    /// The name to act on. The root itself is never replaced, moved or removed.
    pub fn child(&self) -> Result<&OsStr> {
        self.name.as_deref().ok_or_else(|| {
            Error::invalid("The folder itself cannot be changed.").code("folder-itself")
        })
    }
}

impl Root {
    /// Grant a folder with everything in it.
    pub async fn open(folder: impl Into<PathBuf>) -> Result<Self> {
        let folder = folder.into();
        blocking(move || Self::open_now(&folder)).await
    }
    /// Grant one file. It is found at [`TreePath::root`].
    pub async fn file(path: impl Into<PathBuf>) -> Result<Self> {
        let path = path.into();
        blocking(move || Self::file_now(&path)).await
    }

    pub(crate) fn open_now(folder: &Path) -> Result<Self> {
        let folder = std::fs::canonicalize(folder).explain()?;
        let metadata = std::fs::metadata(&folder).explain()?;
        if !metadata.is_dir() {
            return Err(Error::conflict("This is not a folder.").code("not-a-folder"));
        }
        let identity = Identity::of(&folder).explain()?;
        Ok(Self(Arc::new(Grant { folder, only: None, identity })))
    }
    pub(crate) fn file_now(path: &Path) -> Result<Self> {
        let path = std::fs::canonicalize(path).explain()?;
        let metadata = std::fs::symlink_metadata(&path).explain()?;
        let (Some(folder), Some(name), true) =
            (path.parent(), path.file_name(), metadata.is_file())
        else {
            return Err(Error::conflict("This is not a file.").code("not-a-file"));
        };
        Ok(Self(Arc::new(Grant {
            folder: folder.to_owned(),
            only: Some(name.to_owned()),
            // Saving a file usually puts a new one in its place, so what has to
            // stay the same is the folder it is in.
            identity: Identity::of(folder).explain()?,
        })))
    }

    /// The real location, for showing to a person or starting a process in.
    pub fn path(&self) -> PathBuf {
        plain(&self.granted())
    }

    fn granted(&self) -> Cow<'_, Path> {
        match &self.0.only {
            Some(name) => Cow::Owned(self.0.folder.join(name)),
            None => Cow::Borrowed(self.real()),
        }
    }
    pub(crate) fn real(&self) -> &Path {
        &self.0.folder
    }

    /// Where a real location is within this root, if it is.
    pub(crate) fn place(&self, real: &Path) -> Result<TreePath> {
        let inside = real.strip_prefix(&self.0.folder).map_err(|_| outside())?;
        match &self.0.only {
            Some(name) if inside.as_os_str() == name => Ok(TreePath::root()),
            Some(_) => Err(outside()),
            None => TreePath::from_disk(inside),
        }
    }

    /// Refuse to continue in a folder that merely has the same path.
    pub(crate) fn check(&self) -> Result<()> {
        match Identity::of(self.real()) {
            Ok(now) if now == self.0.identity => Ok(()),
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                Err(crate::fault::explain(error))
            }
            _ => Err(Error::not_found("This folder was moved, replaced or deleted.")
                .code("root-changed")),
        }
    }

    /// Follow links to what exists at `place`, relative to the granted folder.
    /// True for the second part when the last name is itself a link.
    fn resolve(&self, place: &TreePath) -> Result<(PathBuf, bool)> {
        self.check()?;
        if let Some(only) = &self.0.only {
            return if place.is_root() { Ok((only.into(), false)) } else { Err(outside()) };
        }
        if place.is_root() {
            return Ok((PathBuf::new(), false));
        }
        let asked = place.under(&self.0.folder);
        let real = canonical(&asked)?;
        // Checks the real names too: a link or a short name can lead to `.git`.
        let inside = self.place(&real)?.under(Path::new(""));
        let link = real != asked
            && std::fs::symlink_metadata(&asked).is_ok_and(|entry| entry.is_symlink());
        Ok((inside, link))
    }

    /// Follow links to what exists at `place`, and hold the folder it is in.
    pub(crate) fn find(&self, place: &TreePath) -> Result<Spot> {
        let (inside, link) = self.resolve(place)?;
        let above = inside.parent().unwrap_or(Path::new(""));
        let folder = Folder::hold(&self.0.folder, above).explain()?;
        Ok(Spot { folder, name: inside.file_name().map(ToOwned::to_owned), link })
    }

    /// Hold the folder at `place`.
    pub(crate) fn folder(&self, place: &TreePath) -> Result<Folder> {
        let (inside, _) = self.resolve(place)?;
        Folder::hold(&self.0.folder, &inside).explain()
    }

    /// The entry called `place`, which may be missing or a link. Its folder must
    /// exist. For creating, moving and removing names.
    pub(crate) fn entry(&self, place: &TreePath) -> Result<Spot> {
        let (Some(name), Some(parent)) = (place.name(), place.parent()) else {
            return self.find(place);
        };
        if self.0.only.is_some() {
            return Err(outside());
        }
        let folder = self.folder(&parent)?;
        let mut name = OsString::from(name);
        let mut link = false;
        match folder.stat(&name) {
            Ok(entry) if entry.is_symlink() => link = true,
            Ok(_) => {
                // The spelling on disk, so that another one cannot hide `.git`.
                let real = canonical(&folder.at(&name))?;
                let real = real.file_name().ok_or_else(moved)?;
                TreePath::from_disk(Path::new(real))?;
                name = real.to_owned();
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(crate::fault::explain(error)),
        }
        Ok(Spot { folder, name: Some(name), link })
    }
}

/// Where a path really leads.
///
/// A file that is replaced while somebody has it open is in neither place for a
/// moment: Windows reports it among the deleted ones, or denies access to it. The
/// name leads to its successor by then, so look again.
fn canonical(path: &Path) -> Result<PathBuf> {
    for _ in 0..50 {
        let real = pin::again(|| std::fs::canonicalize(path)).explain()?;
        if !was_deleted(&real) {
            return Ok(real);
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    Err(moved())
}

/// NTFS keeps deleted files that are still open in `\$Extend\$Deleted`.
fn was_deleted(real: &Path) -> bool {
    use std::path::Component;
    let first = real.components().find_map(|part| match part {
        Component::Normal(name) => Some(name),
        _ => None,
    });
    cfg!(windows) && first.is_some_and(|name| name.eq_ignore_ascii_case("$Extend"))
}

/// What makes a folder the same folder, beyond its path.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Identity(u64, u64);

impl Identity {
    #[cfg(unix)]
    fn of(folder: &Path) -> std::io::Result<Self> {
        use std::os::unix::fs::MetadataExt;
        let metadata = std::fs::symlink_metadata(folder)?;
        Ok(Self(metadata.dev(), metadata.ino()))
    }
    /// The creation time would not do: Windows gives a new folder the one of a
    /// folder that had the same name seconds before.
    #[cfg(windows)]
    #[allow(unsafe_code)]
    fn of(folder: &Path) -> std::io::Result<Self> {
        use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
            FILE_READ_ATTRIBUTES, GetFileInformationByHandle,
        };
        let opened = std::fs::File::options()
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(folder)?;
        let mut found = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: the handle is open and `found` is valid for the whole call.
        if unsafe { GetFileInformationByHandle(opened.as_raw_handle(), &raw mut found) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let index = u64::from(found.nFileIndexHigh) << 32 | u64::from(found.nFileIndexLow);
        Ok(Self(u64::from(found.dwVolumeSerialNumber), index))
    }
}

/// Drop the long form that Windows needs and people do not expect.
pub(crate) fn plain(path: &Path) -> PathBuf {
    let Some(text) = path.to_str().filter(|_| cfg!(windows)) else { return path.to_owned() };
    if let Some(share) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{share}"));
    }
    match text.strip_prefix(r"\\?\") {
        // `MAX_PATH` counts the final NUL. Longer paths only work in long form.
        Some(short) if short.len() < 260 && short.as_bytes().get(1) == Some(&b':') => short.into(),
        _ => path.to_owned(),
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn knows_where_windows_keeps_deleted_files() {
        let deleted = r"\\?\C:\$Extend\$Deleted\0012000000013A5B5F7D7F8E";
        assert!(was_deleted(Path::new(deleted)));
        for usual in [r"\\?\C:\work\$Extend\a", r"C:\work\a", r"\\?\UNC\server\share\a"] {
            assert!(!was_deleted(Path::new(usual)), "{usual}");
        }
    }
}
