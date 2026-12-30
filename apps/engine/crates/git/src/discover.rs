//! Finding a repository from a path inside it, by the rules Git itself uses
//! (`setup.c`), without starting a process.

use crate::path::{canonical, from_git};
use base::{Context, Error, Kind, Result};
use std::path::{Path, PathBuf};

/// Where a repository keeps its parts. All paths are canonical.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Layout {
    /// Shared by all worktrees. Identifies the repository.
    pub common: PathBuf,
    /// HEAD, index and unfinished operations of this worktree.
    pub git_dir: PathBuf,
    /// Top of this checkout. `None` in a bare repository.
    pub root: Option<PathBuf>,
    /// Top of the repository's own checkout, unless it is bare.
    pub main: Option<PathBuf>,
    pub bare: bool,
    pub sha256: bool,
}

pub(crate) fn discover(path: &Path) -> Result<Layout> {
    let start = canonical(path).map_err(|error| {
        Error::not_found("The folder no longer exists.")
            .code("missing-directory")
            .source_error(error)
    })?;
    for folder in start.ancestors() {
        let marker = folder.join(".git");
        match std::fs::metadata(&marker) {
            Ok(found) if found.is_dir() && is_git_dir(&marker) => {
                return layout(marker, Some(folder.to_path_buf()));
            }
            Ok(found) if found.is_file() => {
                return layout(linked_git_dir(folder, &marker)?, Some(folder.to_path_buf()));
            }
            _ if is_git_dir(folder) => return layout(folder.to_path_buf(), None),
            _ => {}
        }
    }
    Err(Error::not_found("The folder is not in a Git repository.").code("not-a-repository"))
}

/// Follow a `.git` file, which linked worktrees and submodules have.
fn linked_git_dir(folder: &Path, marker: &Path) -> Result<PathBuf> {
    let broken = "This folder belongs to a repository that was moved or deleted.";
    let text = std::fs::read(marker).context(Kind::NotFound, broken)?;
    let target = text.strip_prefix(b"gitdir: ").map(|rest| folder.join(from_git(line(rest))));
    target
        .and_then(|target| canonical(&target).ok())
        .filter(|target| target.join("HEAD").is_file())
        .ok_or_else(|| Error::not_found(broken).code("broken-worktree"))
}

fn is_git_dir(folder: &Path) -> bool {
    // A linked worktree's own directory has `commondir` instead of the rest.
    let shared = folder.join("objects").is_dir() && folder.join("refs").is_dir();
    (shared || folder.join("commondir").is_file())
        && std::fs::symlink_metadata(folder.join("HEAD")).is_ok()
}

fn layout(git_dir: PathBuf, found: Option<PathBuf>) -> Result<Layout> {
    let moved = "This folder belongs to a repository that was moved or deleted.";
    let common = match std::fs::read(git_dir.join("commondir")) {
        Ok(text) => canonical(&git_dir.join(from_git(line(&text))))
            .map_err(|error| Error::not_found(moved).code("broken-worktree").source_error(error))?,
        Err(_) => git_dir.clone(),
    };
    let mut settings = Settings::default();
    settings.read(&common.join("config"))?;
    if settings.per_worktree {
        settings.read(&common.join("config.worktree"))?;
    }
    let linked = git_dir != common;
    let main = if settings.bare {
        None
    } else if let Some(worktree) = &settings.worktree {
        // Relative to the Git directory.
        let place = canonical(&common.join(from_git(worktree.as_bytes()))).ok();
        if place.is_none() && !linked {
            return Err(Error::not_found("The repository's own checkout no longer exists.")
                .code("broken-worktree"));
        }
        place
    } else if common.file_name().is_some_and(|name| name == ".git") {
        common.parent().map(Path::to_path_buf)
    } else {
        found.clone().filter(|_| !linked)
    };
    let root = match found {
        _ if !linked => main.clone(),
        Some(found) => Some(found),
        // The path was inside the worktree's own Git directory.
        None => std::fs::read(git_dir.join("gitdir"))
            .ok()
            .and_then(|text| canonical(git_dir.join(from_git(line(&text))).parent()?).ok()),
    };
    let bare = settings.bare || (main.is_none() && !linked);
    Ok(Layout { common, git_dir, root, main, bare, sha256: settings.sha256 })
}

/// The settings that describe the repository itself. Git reads these from the
/// repository's own file only, without following includes, and so do we.
#[derive(Default)]
struct Settings {
    bare: bool,
    worktree: Option<String>,
    per_worktree: bool,
    sha256: bool,
}

impl Settings {
    fn read(&mut self, file: &Path) -> Result<()> {
        let text = match std::fs::read(file) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => {
                return Err(error)
                    .context(Kind::Forbidden, "The repository's settings could not be read.");
            }
        };
        let mut section = String::new();
        for line in String::from_utf8_lossy(&text).lines() {
            let mut line = line.trim();
            if let Some(rest) = line.strip_prefix('[') {
                let (name, rest) = rest.split_once(']').unwrap_or((rest, ""));
                section = name.trim().to_ascii_lowercase();
                line = rest.trim();
            }
            let (key, value) = match line.split_once('=') {
                Some((key, value)) => (key.trim(), unquote(value)),
                None => (line, "true".to_owned()),
            };
            let on = matches!(value.to_ascii_lowercase().as_str(), "true" | "yes" | "on" | "1");
            match (section.as_str(), key.to_ascii_lowercase().as_str()) {
                ("core", "bare") => self.bare = on,
                ("core", "worktree") => self.worktree = Some(value),
                ("extensions", "worktreeconfig") => self.per_worktree = on,
                ("extensions", "objectformat") => {
                    self.sha256 = value.eq_ignore_ascii_case("sha256");
                }
                _ => {}
            }
        }
        Ok(())
    }
}

/// A value without its comment, quotes and escapes.
fn unquote(value: &str) -> String {
    let (mut out, mut quoted) = (String::new(), false);
    let mut chars = value.trim().chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => quoted = !quoted,
            '#' | ';' if !quoted => return out.trim_end().to_owned(),
            '\\' => out.extend(chars.next().map(|c| match c {
                'n' => '\n',
                't' => '\t',
                other => other,
            })),
            other => out.push(other),
        }
    }
    out
}

/// One line without its ending. Other spaces can belong to a path.
pub(crate) fn line(text: &[u8]) -> &[u8] {
    let text = text.strip_suffix(b"\n").unwrap_or(text);
    text.strip_suffix(b"\r").unwrap_or(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_settings_that_describe_a_repository() {
        let dir = testkit::folder().unwrap();
        let file = dir.path().join("config");
        let text = "[core]\n\tbare = false ; not bare\n\tworktree = \"../a # b\\\\c\"\n[remote \"o\"]\n\tbare = true\n[Extensions] objectFormat = SHA256\n\tworktreeConfig\n";
        std::fs::write(&file, text).unwrap();
        let mut settings = Settings::default();
        settings.read(&file).unwrap();
        assert!(!settings.bare && settings.per_worktree && settings.sha256);
        assert_eq!(settings.worktree.as_deref(), Some("../a # b\\c"));
    }
}
