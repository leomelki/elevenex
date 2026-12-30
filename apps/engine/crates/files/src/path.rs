use base::{Error, Result};
use serde::{Deserialize, Serialize};
use std::{
    fmt,
    path::{Component, Path, PathBuf},
};

/// A place inside a granted folder: names joined by `/`, empty for the folder
/// itself. Holding one proves the text cannot climb out, name a device or a
/// hidden stream, or reach Git's own files. It says nothing about links; those
/// are resolved against the disk by [`crate::Root`].
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(transparent)]
pub struct TreePath(String);

/// Unfinished saves. Never listed, reported, searched or accepted from a client.
pub(crate) const UNFINISHED: &str = ".elevenex-save-";
const LONGEST: usize = 4096;

impl TreePath {
    /// The granted folder itself.
    pub fn root() -> Self {
        Self::default()
    }
    /// Accepts `src/main.rs`, and `/src/main.rs` as editors write it.
    pub fn parse(text: &str) -> Result<Self> {
        let text = text.strip_prefix('/').unwrap_or(text);
        if text.len() > LONGEST {
            return Err(Error::invalid("This path is too long.").code("invalid-path"));
        }
        if !text.is_empty() {
            text.split('/').try_for_each(check_name)?;
        }
        Ok(Self(text.to_owned()))
    }
    /// From a path the operating system gave us, relative to the root.
    pub(crate) fn from_disk(relative: &Path) -> Result<Self> {
        let mut text = String::with_capacity(relative.as_os_str().len());
        for part in relative.components() {
            let Component::Normal(name) = part else { return Err(outside()) };
            let name = name.to_str().ok_or_else(|| {
                Error::invalid("This file name is not valid text.").code("invalid-path")
            })?;
            if is_private(name) {
                return Err(private());
            }
            if !text.is_empty() {
                text.push('/');
            }
            text.push_str(name);
        }
        Ok(Self(text))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
    pub fn is_root(&self) -> bool {
        self.0.is_empty()
    }
    /// `None` for the root.
    pub fn name(&self) -> Option<&str> {
        (!self.is_root()).then(|| self.0.rsplit('/').next().unwrap_or(&self.0))
    }
    pub fn parent(&self) -> Option<Self> {
        (!self.is_root())
            .then(|| Self(self.0.rsplit_once('/').map(|(above, _)| above).unwrap_or("").to_owned()))
    }
    pub fn join(&self, name: &str) -> Result<Self> {
        check_name(name)?;
        Ok(Self(join(&self.0, name)))
    }
    /// Whether this is `folder` or somewhere below it.
    pub fn is_within(&self, folder: &Self) -> bool {
        is_within(&self.0, &folder.0)
    }
    pub(crate) fn under(&self, root: &Path) -> PathBuf {
        on_disk(root, &self.0)
    }
}

impl fmt::Display for TreePath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl<'de> Deserialize<'de> for TreePath {
    fn deserialize<D: serde::Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        let text = <std::borrow::Cow<'de, str>>::deserialize(de)?;
        Self::parse(&text).map_err(serde::de::Error::custom)
    }
}

/// The same question for plain `/`-separated text.
pub(crate) fn is_within(path: &str, folder: &str) -> bool {
    folder.is_empty()
        || path.strip_prefix(folder).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

pub(crate) fn join(folder: &str, name: &str) -> String {
    if folder.is_empty() { name.to_owned() } else { format!("{folder}/{name}") }
}

/// Name by name, because Windows does not translate `/` in long paths.
pub(crate) fn on_disk(root: &Path, relative: &str) -> PathBuf {
    let mut path = root.to_owned();
    path.extend(relative.split('/').filter(|name| !name.is_empty()));
    path
}

pub(crate) fn outside() -> Error {
    Error::forbidden("This path is outside the folder.").code("outside-folder")
}
fn private() -> Error {
    Error::forbidden("Git's own files cannot be opened here.").code("private-path")
}

fn check_name(name: &str) -> Result<()> {
    let refused = |message: &'static str| Err(Error::invalid(message).code("invalid-path"));
    if name.is_empty() {
        return refused("This path contains an empty name.");
    }
    if name == "." || name == ".." {
        return Err(outside());
    }
    if name.contains(['\0', '/']) || name.len() > 255 * 3 {
        return refused("This file name is not valid.");
    }
    if is_private(name) {
        return Err(private());
    }
    if cfg!(windows) && !is_portable(name) {
        return refused("Windows does not allow this file name.");
    }
    Ok(())
}

/// Git's own folder under any spelling a file system may accept, and our own
/// unfinished saves. The aliases are the ones Git itself refuses to check out.
pub(crate) fn is_private(name: &str) -> bool {
    if name.is_ascii() && !name.starts_with(['.', 'g', 'G']) {
        return false;
    }
    // HFS+ ignores these characters; NTFS drops trailing dots and spaces, and a
    // colon starts the name of a stream.
    let ignored = |c: char| matches!(c, '\u{200c}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{206a}'..='\u{206f}' | '\u{feff}');
    let plain: String =
        name.split(':').next().unwrap_or("").chars().filter(|c| !ignored(*c)).collect();
    let plain = plain.trim_end_matches(['.', ' ']);
    plain.eq_ignore_ascii_case(".git")
        || plain.eq_ignore_ascii_case("git~1")
        || name.starts_with(UNFINISHED)
}

/// Whether Windows accepts the name as it is. Rejects streams, wildcards,
/// devices and names that it silently changes.
pub(crate) fn is_portable(name: &str) -> bool {
    if name.chars().any(|c| c < ' ' || r#"\/:*?"<>|"#.contains(c)) || name.ends_with(['.', ' ']) {
        return false;
    }
    let stem = name.split('.').next().unwrap_or(name).trim_end_matches(' ');
    let device = ["con", "prn", "aux", "nul", "conin$", "conout$"];
    if device.iter().any(|device| stem.eq_ignore_ascii_case(device)) {
        return false;
    }
    let mut letters = stem.chars();
    let port: String = letters.by_ref().take(3).collect();
    let numbered = port.eq_ignore_ascii_case("com") || port.eq_ignore_ascii_case("lpt");
    let digit = letters.next().is_some_and(|c| c.is_ascii_digit() || "¹²³".contains(c));
    !(numbered && digit && letters.next().is_none())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_every_spelling_that_leaves_the_folder_or_enters_git() {
        for bad in [
            "..",
            "a/../b",
            "./a",
            "a//b",
            "//server/share",
            "a/.",
            "/../x",
            "a\0b",
            ".git",
            "sub/.GIT/config",
            ".git.",
            ".git ",
            ".git::$INDEX_ALLOCATION",
            "GIT~1/config",
            ".g\u{200c}it/config",
            ".elevenex-save-1",
            "a/",
        ] {
            assert!(TreePath::parse(bad).is_err(), "{bad:?}");
        }
        for good in [
            "",
            "/",
            "/src/main.rs",
            ".gitignore",
            ".github/x",
            "git",
            "é #?+\"".trim_end_matches(['?', '"']),
        ] {
            if cfg!(windows) && good.contains(['?', '"']) {
                continue;
            }
            assert!(TreePath::parse(good).is_ok(), "{good:?}");
        }
        assert_eq!(TreePath::parse("/a/b").unwrap(), TreePath::parse("a/b").unwrap());
    }

    #[test]
    fn knows_the_names_windows_would_change_or_open_as_devices() {
        for bad in [
            "a:b", "C:", "nul", "NUL.txt", "con .txt", "COM1", "lpt9.log", "com¹", "CONIN$", "x.",
            "x ", "a\\b", "a?", "a\u{1}",
        ] {
            assert!(!is_portable(bad), "{bad:?}");
        }
        for good in ["console", "com", "com10", "null", ".env", "a b.txt", "aux-1"] {
            assert!(is_portable(good), "{good:?}");
        }
    }

    #[test]
    fn walks_up_and_down() {
        let path = TreePath::parse("a/b/c").unwrap();
        assert_eq!((path.name(), path.parent().unwrap().as_str()), (Some("c"), "a/b"));
        assert!(path.is_within(&TreePath::parse("a/b").unwrap()));
        assert!(!TreePath::parse("a/bc").unwrap().is_within(&TreePath::parse("a/b").unwrap()));
        assert_eq!(TreePath::root().parent(), None);
        for bad in ["../x", "a/b", "/a", "", "..", ".git"] {
            assert!(path.join(bad).is_err(), "{bad:?}");
        }
    }
}
