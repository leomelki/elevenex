//! What a folder is, told from a few small files. Starting Git for each of
//! hundreds of folders would take longer than the whole search may.

use std::{
    io::Read,
    path::{Path, PathBuf},
};

/// Opening these asks the person for permission on macOS, in the name of
/// Elevenex. Only a folder they chose or named is worth that.
pub(super) const GUARDED: &[&str] = if cfg!(target_os = "macos") {
    &["Desktop", "Documents", "Downloads", "Library", "Movies", "Music", "Pictures"]
} else {
    &[]
};

pub(super) fn is_guarded(home: &Path, path: &Path) -> bool {
    is_below(home, path, GUARDED)
}

fn is_below(home: &Path, path: &Path, names: &[&str]) -> bool {
    let top = path.strip_prefix(home).ok().and_then(|rest| rest.components().next());
    top.is_some_and(|top| names.iter().any(|name| top.as_os_str().eq_ignore_ascii_case(name)))
}

/// What a folder's own `.git` says.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Marked {
    /// The top of a repository.
    Repository,
    /// A linked worktree, of the repository at this path.
    Worktree(PathBuf),
    /// Part of another repository, or broken.
    Other,
    No,
}

pub(super) fn marked(folder: &Path) -> Marked {
    let marker = folder.join(".git");
    let Ok(found) = std::fs::symlink_metadata(&marker) else { return Marked::No };
    if found.is_dir() {
        let whole =
            marker.join("HEAD").symlink_metadata().is_ok() && marker.join("objects").is_dir();
        return if whole { Marked::Repository } else { Marked::No };
    }
    if !found.is_file() {
        return Marked::Other;
    }
    let target = line(&marker).and_then(|line| Some(line.strip_prefix("gitdir: ")?.to_owned()));
    let Some(git_dir) = target.map(|target| folder.join(target)) else { return Marked::Other };
    // A submodule has no such file.
    let Some(common) = line(&git_dir.join("commondir")) else { return Marked::Other };
    let common = git::canonical(&git_dir.join(common));
    match common.ok().as_deref().map(top_of_common) {
        Some(Some(top)) if matches!(marked(top), Marked::Repository) => {
            Marked::Worktree(top.to_path_buf())
        }
        _ => Marked::Other,
    }
}

fn top_of_common(common: &Path) -> Option<&Path> {
    common.parent().filter(|_| common.file_name().is_some_and(|name| name == ".git"))
}

/// The repository that a folder is in, by its own checkout: work in a linked
/// worktree is work on the repository.
pub(super) fn repository_of(folder: &Path) -> Option<PathBuf> {
    for folder in folder.ancestors() {
        match marked(folder) {
            Marked::Repository => return git::canonical(folder).ok(),
            Marked::Worktree(top) => return Some(top),
            Marked::Other | Marked::No => {}
        }
    }
    None
}

/// When somebody committed in this repository or switched its branch.
pub(super) fn touched(top: &Path) -> Option<i64> {
    let log = std::fs::metadata(top.join(".git/logs/HEAD")).ok()?;
    millis(log.modified().ok()?)
}

pub(super) fn millis(at: std::time::SystemTime) -> Option<i64> {
    let since = at.duration_since(std::time::UNIX_EPOCH).ok()?;
    i64::try_from(since.as_millis()).ok()
}

/// The addresses a repository fetches from.
pub(super) fn remotes(common_dir: &Path) -> Vec<String> {
    let text = start(&common_dir.join("config"), 256 * 1024).unwrap_or_default();
    let (mut found, mut remote) = (Vec::new(), false);
    for line in text.lines().map(str::trim) {
        if let Some(section) = line.strip_prefix('[') {
            remote = section.trim_start().to_ascii_lowercase().starts_with("remote ");
        } else if remote
            && let Some((key, value)) = line.split_once('=')
            && key.trim().eq_ignore_ascii_case("url")
        {
            found.push(value.trim().trim_matches('"').to_owned());
        }
    }
    found
}

/// The first line of a small file.
fn line(path: &Path) -> Option<String> {
    let text = start(path, 4096)?;
    Some(text.lines().next()?.trim_end().to_owned()).filter(|line| !line.is_empty())
}

/// The beginning of a file, as text.
pub(super) fn start(path: &Path, bytes: u64) -> Option<String> {
    let mut text = Vec::new();
    std::fs::File::open(path).ok()?.take(bytes).read_to_end(&mut text).ok()?;
    Some(String::from_utf8_lossy(&text).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_what_a_person_would_be_asked_about() {
        let home = Path::new("/Users/me");
        let asks = |path: &str| is_below(home, Path::new(path), &["Documents", "Library"]);
        assert!(asks("/Users/me/Documents") && asks("/Users/me/documents/git/x"));
        assert!(
            !asks("/Users/me/code/Documents") && !asks("/Volumes/Documents") && !asks("/Users/me")
        );
    }

    #[test]
    fn reads_the_remotes_of_a_repository() {
        let dir = testkit::folder().unwrap();
        let text = "[core]\n\turl = no\n[remote \"origin\"]\n\turl = git@h:a/b.git\n\tfetch = x\n[Remote \"b\"]\n\tURL = \"https://h/c\"\n[branch \"m\"]\n\turl = no\n";
        std::fs::write(dir.path().join("config"), text).unwrap();
        assert_eq!(remotes(dir.path()), ["git@h:a/b.git", "https://h/c"]);
        assert!(remotes(&dir.path().join("none")).is_empty());
    }
}
