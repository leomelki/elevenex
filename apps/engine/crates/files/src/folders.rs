//! Suggesting folders while someone types a path to a project.

use crate::{
    fault::{blocking, explain},
    root::plain,
};
use base::{Error, Result};
use serde::Serialize;
use std::{
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSuggestion {
    pub path: PathBuf,
    pub name: String,
    /// The branch of a repository, or a word about its state.
    pub git: Option<String>,
    /// False for a clone that does not exist yet.
    pub dir: bool,
    /// The address to clone from.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clone: Option<String>,
}

/// Complete a path one folder at a time. An address of a repository suggests
/// where to clone it.
pub async fn suggest_folders(query: &str, limit: usize) -> Result<Vec<FolderSuggestion>> {
    let query = query.trim().to_owned();
    let limit = limit.clamp(1, 50);
    if query.len() > 4096 || query.contains('\0') {
        return Err(Error::invalid("This path is not valid.").code("invalid-path"));
    }
    let home = std::env::home_dir()
        .ok_or_else(|| Error::unavailable("The home folder could not be found."))?;
    if ["https:", "http:", "ssh:", "git@"].iter().any(|start| starts_with(&query, start)) {
        let name = repository_name(&query).ok_or_else(|| {
            Error::invalid("Enter an HTTPS or SSH address of a Git repository.").code("invalid-url")
        })?;
        let path = home.join("code").join(&name);
        return Ok(vec![FolderSuggestion {
            path,
            name,
            git: None,
            dir: false,
            clone: Some(query),
        }]);
    }
    // A network drive that does not answer blocks for half a minute.
    let listed = blocking(move || complete(&home, &query, limit));
    tokio::time::timeout(Duration::from_secs(4), listed).await.unwrap_or_else(|_| {
        Err(Error::timeout("This folder does not respond.").code("folder-unresponsive"))
    })
}

fn complete(home: &Path, query: &str, limit: usize) -> Result<Vec<FolderSuggestion>> {
    let is_separator = |c: char| c == '/' || cfg!(windows) && c == '\\';
    let typed = match query.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with(is_separator) => {
            // Joined as text to keep a final separator, which means "look inside".
            PathBuf::from(format!("{}{rest}", home.display()))
        }
        _ if query.is_empty() => PathBuf::from(format!("{}/", home.display())),
        _ => PathBuf::from(query),
    };
    if !typed.is_absolute() {
        return Err(Error::invalid("Enter a path that starts at the top of a disk or with ~.")
            .code("invalid-path"));
    }
    let look_inside = query.is_empty() || query.ends_with(is_separator);
    if !look_inside && typed.is_dir() {
        return Ok(vec![suggestion(typed)]);
    }
    let start = typed.file_name().filter(|_| !look_inside).unwrap_or_default();
    let start = start.to_string_lossy().to_lowercase();
    let folder = if look_inside { typed.as_path() } else { typed.parent().unwrap_or(&typed) };
    let entries = match std::fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(explain(error)),
    };
    let mut names: Vec<(String, String)> = entries
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let name = entry.file_name().into_string().ok()?;
            let folded = name.to_lowercase();
            let wanted = folded.starts_with(&start)
                && (start.starts_with('.') || !name.starts_with('.') && !is_hidden(&entry));
            let kind = entry.file_type().ok()?;
            // People keep links to folders. Looking behind one is worth the time
            // only when its name fits.
            (wanted && (kind.is_dir() || kind.is_symlink() && entry.path().is_dir()))
                .then_some((folded, name))
        })
        // Nobody picks from more by eye.
        .take(20_000)
        .collect();
    names.sort_unstable();
    names.truncate(limit);
    Ok(names.into_iter().map(|(_, name)| suggestion(folder.join(name))).collect())
}

/// AppData, recovery folders and the like.
#[cfg(windows)]
fn is_hidden(entry: &std::fs::DirEntry) -> bool {
    const HIDDEN: u32 = 0x2;
    use std::os::windows::fs::MetadataExt;
    entry.metadata().is_ok_and(|metadata| metadata.file_attributes() & HIDDEN != 0)
}
#[cfg(not(windows))]
fn is_hidden(_: &std::fs::DirEntry) -> bool {
    false
}

fn suggestion(path: PathBuf) -> FolderSuggestion {
    // Rebuilt from its parts: no doubled, mixed or final separators.
    let path = plain(&path.components().collect::<PathBuf>());
    let name = path
        .file_name()
        .map_or_else(|| path.display().to_string(), |name| name.to_string_lossy().into_owned());
    FolderSuggestion { git: repository_label(&path), dir: true, clone: None, path, name }
}

/// Read from two small files, because starting Git for each suggestion would
/// take longer than typing the next letter.
fn repository_label(folder: &Path) -> Option<String> {
    let marker = folder.join(".git");
    let metadata = std::fs::metadata(&marker).ok()?;
    let unknown = || Some("Git repository".to_owned());
    let directory = if metadata.is_dir() {
        marker
    } else {
        let Some(target) = start_of(&marker) else { return unknown() };
        folder.join(target.strip_prefix("gitdir: ").unwrap_or(&target))
    };
    let Some(head) = start_of(&directory.join("HEAD")) else { return unknown() };
    match head.strip_prefix("ref: refs/heads/") {
        // How a repository says that its references are stored in a newer format.
        Some(".invalid") => unknown(),
        Some(branch) => Some(branch.to_owned()),
        None if head.len() >= 40 && head.bytes().all(|b| b.is_ascii_hexdigit()) => {
            Some(format!("detached · {}", &head[..7]))
        }
        None => unknown(),
    }
}

/// The first line of a small text file.
fn start_of(path: &Path) -> Option<String> {
    if !std::fs::metadata(path).ok()?.is_file() {
        return None;
    }
    let mut text = Vec::new();
    std::fs::File::open(path).ok()?.take(4096).read_to_end(&mut text).ok()?;
    let text = String::from_utf8_lossy(&text);
    Some(text.lines().next()?.trim().to_owned()).filter(|line| !line.is_empty())
}

fn starts_with(text: &str, start: &str) -> bool {
    text.get(..start.len()).is_some_and(|own| own.eq_ignore_ascii_case(start))
}

/// The name a clone gets, or `None` for anything but an address Elevenex can
/// clone: HTTPS or SSH, and no credentials that would end up in a config file.
pub fn repository_name(address: &str) -> Option<String> {
    if address.contains(['?', '#']) || address.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    let is_host = |host: &str| {
        let host = host.rsplit_once(':').map_or(host, |(name, port)| {
            if port.bytes().all(|b| b.is_ascii_digit()) { name } else { host }
        });
        !host.is_empty() && host.chars().all(|c| c.is_ascii_alphanumeric() || ".-[]:".contains(c))
    };
    let path = if starts_with(address, "https://") {
        let (host, path) = address["https://".len()..].split_once('/')?;
        path.get(..).filter(|_| is_host(host))?
    } else if starts_with(address, "ssh://") {
        let (host, path) = address["ssh://".len()..].split_once('/')?;
        let (user, host) = host.split_once('@').unwrap_or(("", host));
        path.get(..).filter(|_| is_host(host) && !user.contains(':'))?
    } else {
        let (host, path) = address.strip_prefix("git@")?.split_once(':')?;
        path.get(..).filter(|_| is_host(host))?
    };
    let name = path.trim_end_matches('/').rsplit('/').next()?;
    let name = name.strip_suffix(".git").unwrap_or(name);
    let plain = name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name.len() <= 100
        && name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
    plain.then(|| name.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn names_a_clone_after_its_address() {
        for (address, name) in [
            ("https://github.com/a/repo.git", Some("repo")),
            ("HTTPS://host:8443/a/b/repo/", Some("repo")),
            ("git@github.com:a/my.repo.git", Some("my.repo")),
            ("ssh://git@host:22/a/repo", Some("repo")),
            ("https://user@host/a/repo", None),
            ("https://user:secret@host/a/repo", None),
            ("ssh://git:secret@host/a/repo", None),
            ("http://host/a/repo", None),
            ("https://host/a/repo?x=1", None),
            ("git@host:--upload-pack=x", None),
            ("https://host/", None),
        ] {
            assert_eq!(repository_name(address).as_deref(), name, "{address}");
        }
    }

    #[test]
    fn completes_one_folder_at_a_time() {
        let dir = testkit::folder().unwrap();
        let home = dir.path();
        for folder in ["code/Alpha/.git", "code/alpine", "code/beta", "code/.hidden", "code/linked"]
        {
            fs::create_dir_all(home.join(folder)).unwrap();
        }
        fs::write(home.join("code/alphabet.txt"), "").unwrap();
        fs::write(home.join("code/Alpha/.git/HEAD"), "ref: refs/heads/feature/x\n").unwrap();
        fs::write(home.join("code/linked/.git"), "gitdir: ../beta\n").unwrap();
        fs::write(home.join("code/beta/HEAD"), "0123456789".repeat(4)).unwrap();
        let ask = |query: &str, limit| {
            let found = complete(home, query, limit).unwrap();
            found.into_iter().map(|f| (f.name, f.git)).collect::<Vec<_>>()
        };
        let label = |text: &str| Some(text.to_owned());
        assert_eq!(
            ask("~/code/al", 9),
            [("Alpha".into(), label("feature/x")), ("alpine".into(), None)]
        );
        assert_eq!(ask("~/code/al", 1).len(), 1);
        let all = ask("~/code/", 9);
        assert_eq!(
            all.iter().map(|(name, _)| &**name).collect::<Vec<_>>(),
            ["Alpha", "alpine", "beta", "linked"]
        );
        assert_eq!(all[3].1, label("detached · 0123456"));
        assert_eq!(ask("~/code/.h", 9), [(".hidden".into(), None)]);
        assert_eq!(ask("~/code/beta", 9), [("beta".into(), None)]);
        assert!(ask("~/nothing/here", 9).is_empty());
        assert!(complete(home, "code/al", 9).unwrap_err().has_code("invalid-path"));
        assert_eq!(
            complete(home, "~/code/beta", 9).unwrap()[0].path,
            home.join("code").join("beta")
        );
    }
}
