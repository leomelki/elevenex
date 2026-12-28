//! Where Claude Code keeps conversations:
//! `<config folder>/projects/<encoded directory>/<conversation id>.jsonl`.
//!
//! A conversation stays in the folder of the directory it was started in, also
//! when it is resumed elsewhere, so a task whose checkout moved is found by
//! looking through the other folders.

use base::{Error, Result};
use harness::{Json, Saved};
use proc::Environment;
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    time::SystemTime,
};

/// What [`Saved::state`] holds.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct State {
    /// The config folder, when it is not the usual one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<PathBuf>,
    /// The conversation has an id but no messages yet: a copy that was cut
    /// before the first prompt.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub empty: bool,
}

impl State {
    pub fn of(saved: &Saved) -> Self {
        saved.state.as_ref().and_then(Json::read).unwrap_or_default()
    }
    /// `None` when there is nothing to remember.
    pub fn json(&self) -> Option<Json> {
        let raw = serde_json::value::to_raw_value(self).ok()?;
        (*self != Self::default()).then(|| Json::from_raw(&raw))
    }
}

/// One of Claude's config folders.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Home {
    pub folder: PathBuf,
    /// Chosen with `CLAUDE_CONFIG_DIR`.
    custom: bool,
}

impl Home {
    pub fn of(environment: &Environment, cwd: &Path) -> Result<Self> {
        match environment.get("CLAUDE_CONFIG_DIR").filter(|folder| !folder.is_empty()) {
            Some(folder) => Ok(Self { folder: cwd.join(folder), custom: true }),
            None => environment
                .home()
                .map(|home| Self { folder: home.join(".claude"), custom: false })
                .ok_or_else(|| Error::unavailable("Your home folder is not known.")),
        }
    }
    /// Where this conversation was saved.
    pub fn of_saved(saved: &Saved, environment: &Environment) -> Result<Self> {
        match State::of(saved).config {
            Some(folder) => Ok(Self { folder, custom: true }),
            None => Self::of(environment, &saved.cwd),
        }
    }
    pub fn state(&self) -> State {
        State { config: self.custom.then(|| self.folder.clone()), empty: false }
    }

    /// The folder for conversations started in `cwd`.
    pub fn project(&self, cwd: &Path) -> PathBuf {
        self.folder.join("projects").join(project_key(&real_path(cwd).to_string_lossy()))
    }

    /// Blocking.
    pub fn find(&self, id: &str, cwd: &Path) -> Option<PathBuf> {
        if !crate::agents::valid_id(id) {
            return None;
        }
        let name = format!("{id}.jsonl");
        let expected = self.project(cwd).join(&name);
        if expected.is_file() {
            return Some(expected);
        }
        let projects = std::fs::read_dir(self.folder.join("projects")).ok()?;
        projects
            .filter_map(|entry| Some(entry.ok()?.path().join(&name)))
            .filter_map(|path| {
                let file = path.metadata().ok().filter(std::fs::Metadata::is_file)?;
                Some((file.modified().unwrap_or(SystemTime::UNIX_EPOCH), path))
            })
            .max()
            .map(|(_, path)| path)
    }
}

pub fn missing() -> Error {
    Error::not_found("This conversation's saved history could not be found.")
        .code("conversation-missing")
}

/// Claude Code resolves links in its working directory before naming a folder
/// after it.
fn real_path(path: &Path) -> PathBuf {
    let Ok(real) = std::fs::canonicalize(path) else { return path.to_owned() };
    // Windows answers with an extended path that no program prints.
    match real.to_str().and_then(|text| text.strip_prefix(r"\\?\")) {
        Some(rest) => match rest.strip_prefix(r"UNC\") {
            Some(share) => PathBuf::from(format!(r"\\{share}")),
            None => PathBuf::from(rest),
        },
        None => real,
    }
}

/// Long names are cut and get a hash of the whole path. Lengths and the hash
/// count UTF-16 units, because Claude Code is JavaScript.
fn project_key(path: &str) -> String {
    const LIMIT: usize = 200;
    let mut key: String = path
        .encode_utf16()
        .map(|unit| {
            u8::try_from(unit).ok().filter(u8::is_ascii_alphanumeric).map_or('-', char::from)
        })
        .collect();
    if key.len() > LIMIT {
        let hash = path.encode_utf16().fold(0i32, |hash, unit| {
            hash.wrapping_shl(5).wrapping_sub(hash).wrapping_add(i32::from(unit))
        });
        key.truncate(LIMIT);
        key.push('-');
        key.push_str(&base36(hash.unsigned_abs()));
    }
    key
}

fn base36(mut value: u32) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut digits = Vec::new();
    loop {
        digits.push(char::from(DIGITS[(value % 36) as usize]));
        value /= 36;
        if value == 0 {
            return digits.into_iter().rev().collect();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_project_folders_like_claude_code() {
        assert_eq!(project_key(r"C:\Users\me\a.b_c"), "C--Users-me-a-b-c");
        assert_eq!(project_key("/é/😀"), "-----");
        // Computed with the function in the Agent SDK.
        let long = format!("/home/{}", "x".repeat(250));
        let key = project_key(&long);
        assert_eq!(key, format!("-home-{}-{}", "x".repeat(194), "rs2lzz"));
    }

    #[test]
    fn finds_a_conversation_whose_checkout_moved() {
        let folder = testkit::folder().unwrap();
        let home = Home { folder: folder.path().join("config"), custom: true };
        let (old, new) = (folder.path().join("old"), folder.path().join("new"));
        let project = home.project(&old);
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&new).unwrap();
        let file = project.join("abc.jsonl");
        std::fs::write(&file, "").unwrap();
        assert_eq!(home.find("abc", &old), Some(file.clone()));
        assert_eq!(home.find("abc", &new), Some(file));
        assert_eq!(home.find("abd", &new), None);
        assert_eq!(home.find("../abc", &old), None);
    }

    #[test]
    fn remembers_only_an_unusual_config_folder() {
        let environment = |folder: Option<&str>| {
            let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
            let vars = [(home, Some("/home/me")), ("CLAUDE_CONFIG_DIR", folder)];
            Environment::from_vars(
                vars.into_iter().filter_map(|(key, value)| Some((key.into(), value?.into()))),
            )
        };
        let usual = Home::of(&environment(None), Path::new("/w")).unwrap();
        assert_eq!(
            (usual.folder.as_path(), usual.state().json()),
            (Path::new("/home/me/.claude"), None)
        );
        let other = Home::of(&environment(Some("conf")), Path::new("/w")).unwrap();
        let state = other.state().json().unwrap();
        let saved = Saved { native_id: "x".into(), state: Some(state), cwd: "/elsewhere".into() };
        assert_eq!(Home::of_saved(&saved, &environment(None)).unwrap(), other);
    }
}
