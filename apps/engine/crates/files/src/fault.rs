use base::{Error, Kind, Result};
use std::io::{self, ErrorKind};

/// Turn what the file system said into something a person can act on.
pub(crate) fn explain(error: io::Error) -> Error {
    let (kind, code, message) = match error.kind() {
        ErrorKind::NotFound => (Kind::NotFound, "missing", "This file or folder does not exist."),
        ErrorKind::AlreadyExists => {
            (Kind::Conflict, "target-exists", "Something with this name already exists.")
        }
        ErrorKind::PermissionDenied => {
            (Kind::Forbidden, "access-denied", "The system does not allow access to this file.")
        }
        ErrorKind::ReadOnlyFilesystem => (Kind::Forbidden, "read-only", "This disk is read-only."),
        ErrorKind::NotADirectory => (Kind::Conflict, "not-a-folder", "This is not a folder."),
        ErrorKind::IsADirectory => (Kind::Conflict, "not-a-file", "This is a folder."),
        ErrorKind::DirectoryNotEmpty => {
            (Kind::Conflict, "folder-not-empty", "This folder is not empty.")
        }
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded => {
            (Kind::Unavailable, "disk-full", "There is no space left on this disk.")
        }
        ErrorKind::InvalidFilename | ErrorKind::InvalidInput => {
            (Kind::Invalid, "invalid-path", "The system does not accept this file name.")
        }
        _ if is_swapped(&error) => return moved(),
        _ if is_busy(&error) => return busy(error),
        _ => (Kind::Internal, "file-failed", "The file operation failed."),
    };
    Error::new(kind, message).code(code).source_error(error)
}

pub(crate) fn busy(error: io::Error) -> Error {
    Error::unavailable("Another program is using this file. Try again.")
        .code("file-busy")
        .source_error(error)
}

/// The place changed between being checked and being used.
pub(crate) fn moved() -> Error {
    Error::conflict("This file or folder was moved while it was being opened. Try again.")
        .code("moved")
}

/// A link turned up where a real file or folder was checked.
#[derive(Debug)]
struct Swapped;
impl std::fmt::Display for Swapped {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("found a link where a file or folder was checked")
    }
}
impl std::error::Error for Swapped {}

pub(crate) fn swapped() -> io::Error {
    io::Error::other(Swapped)
}
fn is_swapped(error: &io::Error) -> bool {
    #[cfg(unix)]
    if error.raw_os_error() == Some(libc::ELOOP) {
        return true;
    }
    error.get_ref().is_some_and(|inner| inner.is::<Swapped>())
}

/// Another program holds the file for a moment. Virus scanners, indexers and
/// builds do this all the time on Windows.
pub(crate) fn is_busy(error: &io::Error) -> bool {
    const SHARING_VIOLATION: i32 = 32;
    const LOCK_VIOLATION: i32 = 33;
    cfg!(windows) && matches!(error.raw_os_error(), Some(SHARING_VIOLATION | LOCK_VIOLATION))
}

pub(crate) trait Explain<T> {
    fn explain(self) -> Result<T>;
}
impl<T> Explain<T> for io::Result<T> {
    fn explain(self) -> Result<T> {
        self.map_err(explain)
    }
}

/// Run file work on a thread that may block.
pub(crate) async fn blocking<T, F>(work: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T> + Send + 'static,
{
    tokio::task::spawn_blocking(work).await.unwrap_or_else(|error| {
        Err(Error::internal("A file operation stopped unexpectedly.").source_error(error))
    })
}
