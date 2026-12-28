//! Holding a folder still while something inside it is used.
//!
//! A path is checked first and used a moment later. In between, a program could
//! replace one of its folders with a link that leads elsewhere. A [`Folder`]
//! closes that gap: it is a folder that was reached without following any link,
//! held in a way that keeps names inside it pointing where they were checked.
//!
//! * **Linux:** an open descriptor. Its true location is read back from the
//!   kernel and children are reached through it. Exact.
//! * **Windows:** an open handle on every folder from the root down, none of
//!   which lets others rename or delete it. Exact. Others see "file in use" for
//!   the microseconds the handles are open, which Git and Node retry.
//! * **Other systems** offer neither without `unsafe`. The folder is opened,
//!   then compared with what the path leads to. A program that swaps a folder
//!   for a link and back twice, around both checks, could still win.

use crate::fault::swapped;
use std::{
    ffi::OsStr,
    fs::{File, Metadata, OpenOptions},
    io,
    path::{Path, PathBuf},
};

pub(crate) struct Folder {
    path: PathBuf,
    _held: Held,
}

impl Folder {
    /// `inside` is relative to `root`. Both must already be free of links.
    pub fn hold(root: &Path, inside: &Path) -> io::Result<Self> {
        let (path, _held) = hold(root, inside)?;
        Ok(Self { path, _held })
    }
    /// Names this folder for as long as it is held, and only then.
    pub fn path(&self) -> &Path {
        &self.path
    }
    /// The path of a child for as long as this is held. The child itself may be
    /// a link: use operations that do not follow the last name.
    pub fn at(&self, name: &OsStr) -> PathBuf {
        self.path.join(name)
    }
    /// The entry itself, not what it leads to.
    pub fn stat(&self, name: &OsStr) -> io::Result<Metadata> {
        std::fs::symlink_metadata(self.at(name))
    }
    pub fn exists(&self, name: &OsStr) -> io::Result<bool> {
        match self.stat(name) {
            Ok(_) => Ok(true),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }
    /// Open a child for reading. A link is refused, never followed.
    pub fn open(&self, name: &OsStr) -> io::Result<(File, Metadata)> {
        again(|| open_unlinked(&self.at(name)))
    }
    /// Make a rename in this folder survive a power cut, where that is possible.
    pub fn sync(&self) {
        #[cfg(unix)]
        if let Err(error) = File::open(&self.path).and_then(|folder| folder.sync_all()) {
            tracing::debug!(%error, "a folder could not be flushed");
        }
    }
}

/// Windows denies access to a file that is just being replaced. Those who may not
/// have it at all learn that a moment later.
pub(crate) fn again<T>(mut attempt: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    for _ in 0..20 {
        match attempt() {
            Err(error) if cfg!(windows) && error.kind() == io::ErrorKind::PermissionDenied => {
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
            outcome => return outcome,
        }
    }
    attempt()
}

/// Open for reading unless the last name is a link.
#[cfg(unix)]
pub(crate) fn open_unlinked(path: &Path) -> io::Result<(File, Metadata)> {
    use std::os::unix::fs::OpenOptionsExt;
    // NONBLOCK: opening a pipe must not wait for its writer.
    let flags = libc::O_NOFOLLOW | libc::O_NONBLOCK;
    let file = OpenOptions::new().read(true).custom_flags(flags).open(path)?;
    let metadata = file.metadata()?;
    Ok((file, metadata))
}

#[cfg(windows)]
pub(crate) fn open_unlinked(path: &Path) -> io::Result<(File, Metadata)> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    const REPARSE_POINT: u32 = 0x400;
    let entry =
        OpenOptions::new().read(true).custom_flags(windows::OPEN_REPARSE_POINT).open(path)?;
    let metadata = entry.metadata()?;
    if metadata.file_type().is_symlink() {
        return Err(swapped());
    }
    if metadata.file_attributes() & REPARSE_POINT == 0 {
        return Ok((entry, metadata));
    }
    // Not a link but a file kept elsewhere: deduplicated, compressed or in the
    // cloud. It has to be opened normally to be read. Holding the entry without
    // sharing deletion means the name cannot become a link meanwhile.
    drop(entry);
    let held = OpenOptions::new()
        .read(true)
        .share_mode(windows::SHARE_READ_WRITE)
        .custom_flags(windows::OPEN_REPARSE_POINT)
        .open(path)?;
    if held.metadata()?.file_type().is_symlink() {
        return Err(swapped());
    }
    let file = File::open(path)?;
    let metadata = file.metadata()?;
    Ok((file, metadata))
}

#[cfg(windows)]
type Held = Vec<File>;

#[cfg(windows)]
mod windows {
    pub const TRAVERSE: u32 = 0x20;
    pub const READ_ATTRIBUTES: u32 = 0x80;
    /// Everything but deletion, which is also what renaming needs.
    pub const SHARE_READ_WRITE: u32 = 0x3;
    pub const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    pub const BACKUP_SEMANTICS: u32 = 0x0200_0000;
}

#[cfg(windows)]
fn hold(root: &Path, inside: &Path) -> io::Result<(PathBuf, Held)> {
    use std::os::windows::fs::OpenOptionsExt;
    let pin = |path: &Path| {
        let mut wait = std::time::Duration::from_millis(1);
        let folder = loop {
            let opened = OpenOptions::new()
                .access_mode(windows::TRAVERSE | windows::READ_ATTRIBUTES)
                .share_mode(windows::SHARE_READ_WRITE)
                .custom_flags(windows::BACKUP_SEMANTICS | windows::OPEN_REPARSE_POINT)
                .open(path);
            match opened {
                // Someone is renaming or deleting it at this very moment.
                Err(error) if crate::fault::is_busy(&error) && wait.as_millis() < 64 => {
                    std::thread::sleep(wait);
                    wait *= 2;
                }
                opened => break opened?,
            }
        };
        // Asked of the handle, so this is about the very folder that is pinned.
        match folder.metadata()?.file_type() {
            kind if kind.is_symlink() => Err(swapped()),
            kind if kind.is_dir() => Ok(folder),
            _ => Err(io::ErrorKind::NotADirectory.into()),
        }
    };
    // Top down: once a folder is pinned, the next name is looked up inside it.
    let mut path = root.to_owned();
    let mut held = vec![pin(&path)?];
    for name in inside.components() {
        path.push(name);
        held.push(pin(&path)?);
    }
    Ok((path, held))
}

#[cfg(unix)]
type Held = File;

#[cfg(target_os = "linux")]
fn hold(root: &Path, inside: &Path) -> io::Result<(PathBuf, Held)> {
    use std::os::{fd::AsRawFd, unix::fs::OpenOptionsExt};
    let path = join(root, inside);
    let flags = libc::O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW;
    let folder = OpenOptions::new().read(true).custom_flags(flags).open(&path)?;
    let through = PathBuf::from(format!("/proc/self/fd/{}", folder.as_raw_fd()));
    if std::fs::read_link(&through)? != path {
        return Err(swapped());
    }
    Ok((through, folder))
}

#[cfg(all(unix, not(target_os = "linux")))]
fn hold(root: &Path, inside: &Path) -> io::Result<(PathBuf, Held)> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let path = join(root, inside);
    let flags = libc::O_DIRECTORY | libc::O_NOFOLLOW;
    let folder = OpenOptions::new().read(true).custom_flags(flags).open(&path)?;
    let (held, named) = (folder.metadata()?, std::fs::symlink_metadata(&path)?);
    let same = (held.dev(), held.ino()) == (named.dev(), named.ino());
    if !same || std::fs::canonicalize(&path)? != path {
        return Err(swapped());
    }
    Ok((path, folder))
}

/// `join` would leave a trailing separator for an empty tail.
#[cfg(unix)]
fn join(root: &Path, inside: &Path) -> PathBuf {
    if inside.as_os_str().is_empty() { root.to_owned() } else { root.join(inside) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io::Read};

    fn link_folder(target: &Path, link: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        #[cfg(windows)]
        assert!(
            std::process::Command::new("cmd")
                .args(["/c", "mklink", "/J"])
                .args([link, target].map(crate::root::plain))
                .output()
                .unwrap()
                .status
                .success()
        );
    }

    /// The attack this module exists for, at the worst possible moment.
    #[test]
    #[cfg(any(windows, target_os = "linux"))]
    fn a_held_folder_cannot_be_swapped_for_a_link() {
        let dir = testkit::folder().unwrap();
        let base = fs::canonicalize(dir.path()).unwrap();
        let (root, outside) = (base.join("root"), base.join("outside"));
        fs::create_dir_all(root.join("a").join("b")).unwrap();
        fs::create_dir_all(outside.join("b")).unwrap();
        fs::write(root.join("a").join("b").join("file"), "inside").unwrap();
        fs::write(outside.join("b").join("file"), "secret").unwrap();
        link_folder(&outside, &root.join("link"));

        let held = Folder::hold(&root, &Path::new("a").join("b")).unwrap();
        for folder in [root.join("a").join("b"), root.join("a"), root.clone()] {
            let aside = base.join("aside");
            let swapped = fs::rename(&folder, &aside).is_ok();
            assert_eq!(swapped, !cfg!(windows), "{folder:?}");
            if swapped {
                fs::rename(&aside, &folder).unwrap();
            }
        }
        if fs::rename(root.join("a"), root.join("aside")).is_ok() {
            fs::rename(root.join("link"), root.join("a")).unwrap();
        }
        let mut text = String::new();
        held.open("file".as_ref()).unwrap().0.read_to_string(&mut text).unwrap();
        assert_eq!(text, "inside");
        fs::write(held.at("new".as_ref()), "x").unwrap();
        assert!(!outside.join("b").join("new").exists());
        drop(held);

        // A folder that is a link by the time it is held is refused.
        let link = if root.join("link").symlink_metadata().is_ok() { "link" } else { "a" };
        assert!(Folder::hold(&root, Path::new(link)).is_err());
        assert!(Folder::hold(&root, &Path::new(link).join("b")).is_err());
    }
}
