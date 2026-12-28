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
        Ok(Self(Arc::new(Grant { folder, only: None, identity: Identity::of(&metadata) })))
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
            identity: Identity::of(&metadata),
        })))
    }

    /// The real location, for showing to a person or starting a process in.
    pub fn path(&self) -> PathBuf {
        let path = match &self.0.only {
            Some(name) => self.0.folder.join(name),
            None => self.0.folder.clone(),
        };
        plain(&path)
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
        let path = match &self.0.only {
            Some(name) => self.0.folder.join(name),
            None => self.0.folder.clone(),
        };
        match std::fs::symlink_metadata(path) {
            Ok(now) if Identity::of(&now) == self.0.identity => Ok(()),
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
        let real = std::fs::canonicalize(&asked).explain()?;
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
                let real = std::fs::canonicalize(folder.at(&name)).explain()?;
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

/// What makes a folder the same folder, beyond its path.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Identity(u64, u64);

impl Identity {
    #[cfg(unix)]
    fn of(metadata: &Metadata) -> Self {
        use std::os::unix::fs::MetadataExt;
        Self(metadata.dev(), metadata.ino())
    }
    /// The file number is not available without `unsafe`. The creation time is
    /// exact to 100 ns, and survives everything but deliberate forgery.
    #[cfg(windows)]
    fn of(metadata: &Metadata) -> Self {
        use std::os::windows::fs::MetadataExt;
        Self(metadata.creation_time(), 0)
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
