use base::{Error, Result};
use serde::{Serialize, Serializer};
use std::{
    borrow::Cow,
    fmt,
    path::{Component, Path, PathBuf},
};

/// A path inside a repository, exactly as Git stores it: bytes with `/`.
///
/// Usually UTF-8, but Git does not promise that. [`RepoPath::text`] is for
/// display; a name that is not UTF-8 never matches a path typed by a client,
/// so an operation on it fails instead of touching another file.
#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct RepoPath(Box<[u8]>);

impl RepoPath {
    pub fn new(bytes: impl Into<Box<[u8]>>) -> Self {
        Self(bytes.into())
    }

    /// Check a path that came from outside before using it on disk.
    pub fn parse(text: &str) -> Result<Self> {
        let normal = |part: &str| {
            !part.is_empty() && part != "." && part != ".." && !part.eq_ignore_ascii_case(".git")
        };
        // `C:x` and `a\..\b` would leave the checkout on Windows.
        let foreign = cfg!(windows) && text.contains(['\\', ':']);
        if text.contains('\0') || foreign || !text.split('/').all(normal) {
            return Err(Error::invalid("That is not a file in this repository."));
        }
        Ok(Self(text.as_bytes().into()))
    }

    pub fn bytes(&self) -> &[u8] {
        &self.0
    }
    pub fn text(&self) -> Cow<'_, str> {
        String::from_utf8_lossy(&self.0)
    }

    /// Where the file is in a checkout. `None` if this system cannot name it.
    pub fn within(&self, root: &Path) -> Option<PathBuf> {
        #[cfg(unix)]
        let relative = {
            use std::os::unix::ffi::OsStrExt;
            Path::new(std::ffi::OsStr::from_bytes(&self.0))
        };
        #[cfg(not(unix))]
        let relative = Path::new(std::str::from_utf8(&self.0).ok()?);
        relative
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
            .then(|| root.join(relative))
    }
}

impl fmt::Display for RepoPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.text())
    }
}
impl fmt::Debug for RepoPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(&self.text(), f)
    }
}
impl PartialEq<str> for RepoPath {
    fn eq(&self, other: &str) -> bool {
        *self.0 == *other.as_bytes()
    }
}
impl PartialEq<&str> for RepoPath {
    fn eq(&self, other: &&str) -> bool {
        self == *other
    }
}
impl From<&str> for RepoPath {
    fn from(text: &str) -> Self {
        Self(text.as_bytes().into())
    }
}
impl Serialize for RepoPath {
    fn serialize<S: Serializer>(&self, ser: S) -> Result<S::Ok, S::Error> {
        ser.serialize_str(&self.text())
    }
}

/// The one spelling of an existing path: links resolved, and on Windows the
/// real letter case without the `\\?\` prefix, which Git does not understand.
/// Touches the disk.
pub fn canonical(path: &Path) -> std::io::Result<PathBuf> {
    let real = std::fs::canonicalize(path)?;
    if cfg!(windows)
        && let Some(text) = real.to_str()
    {
        if let Some(share) = text.strip_prefix(r"\\?\UNC\") {
            return Ok(PathBuf::from(format!(r"\\{share}")));
        }
        if let Some(plain) = text.strip_prefix(r"\\?\")
            && plain.as_bytes().get(1) == Some(&b':')
        {
            return Ok(PathBuf::from(plain));
        }
    }
    Ok(real)
}

/// [`canonical`], also for a path whose last parts are already gone.
pub(crate) fn canonical_or_missing(path: &Path) -> PathBuf {
    let mut missing = Vec::new();
    let mut existing = path;
    loop {
        if let Ok(real) = canonical(existing) {
            return missing.iter().rev().fold(real, |at, part| at.join(part));
        }
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                missing.push(name);
                existing = parent;
            }
            _ => return path.to_path_buf(),
        }
    }
}

/// Decode a path Git wrote into one of its own files.
pub(crate) fn from_git(bytes: &[u8]) -> PathBuf {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        PathBuf::from(std::ffi::OsStr::from_bytes(bytes))
    }
    #[cfg(not(unix))]
    PathBuf::from(String::from_utf8_lossy(bytes).replace('/', "\\"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_paths_that_leave_the_checkout() {
        for good in ["a", "a/b c.txt", "é/…", ".gitignore", "a..b"] {
            assert!(RepoPath::parse(good).is_ok(), "{good}");
        }
        for bad in ["", "/a", "a//b", "a/", "..", "a/../b", ".git/config", "x/.GIT/y", "a\0b"] {
            assert!(RepoPath::parse(bad).is_err(), "{bad:?}");
        }
        assert_eq!(RepoPath::parse(r"a\..\..\b").is_err(), cfg!(windows));
        assert_eq!(RepoPath::parse("C:/x").is_err(), cfg!(windows));
    }

    #[test]
    fn resolves_what_exists_of_a_missing_path() {
        let dir = testkit::folder().unwrap();
        let real = canonical(dir.path()).unwrap();
        assert!(!real.to_string_lossy().starts_with(r"\\?\"));
        assert_eq!(canonical_or_missing(&dir.path().join("x/y")), real.join("x").join("y"));
    }
}
