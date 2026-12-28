//! Scripts of the project that can be started in a terminal.

use base::{Error, Result};
use serde::{Deserialize, Serialize};
use std::path::Path;
use tokio::io::AsyncReadExt;

const MANIFEST_LIMIT: u64 = 256 * 1024;
const MOST: usize = 100;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Script {
    pub name: String,
    /// What it is started with, for display.
    pub command: String,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Manifest {
    scripts: Names,
    package_manager: Option<String>,
}

/// The keys of an object whose values are text, in the order they are written.
#[derive(Default)]
struct Names(Vec<String>);

impl<'de> Deserialize<'de> for Names {
    fn deserialize<D: serde::Deserializer<'de>>(source: D) -> Result<Self, D::Error> {
        struct Keys;
        impl<'de> serde::de::Visitor<'de> for Keys {
            type Value = Names;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an object")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Names, A::Error> {
                let mut names = Vec::new();
                while let Some((name, line)) = map.next_entry::<String, serde_json::Value>()? {
                    names.extend(line.is_string().then_some(name));
                }
                Ok(Names(names))
            }
        }
        source.deserialize_map(Keys)
    }
}

/// The scripts in the root `package.json`, in its order. None if there is no
/// usable one: a project without scripts is not an error.
pub async fn scripts(root: &Path) -> Vec<Script> {
    match load(root).await {
        Ok((manager, names)) => names
            .into_iter()
            .take(MOST)
            .map(|name| Script { command: format!("{manager} run {name}"), name })
            .collect(),
        Err(error) => {
            tracing::debug!(?error, "no scripts");
            Vec::new()
        }
    }
}

/// The package manager to start this script with, if the script still exists.
pub async fn manager_for(root: &Path, script: &str) -> Result<String> {
    let gone = || Error::not_found("That script no longer exists.").code("unknown-script");
    let (manager, names) = load(root).await.map_err(|_| gone())?;
    names.iter().any(|name| name == script).then_some(manager).ok_or_else(gone)
}

async fn load(root: &Path) -> Result<(String, Vec<String>)> {
    let path = root.join("package.json");
    // A link could name a file that is not the project's to show.
    if tokio::fs::symlink_metadata(&path).await?.is_symlink() {
        return Err(Error::invalid("The manifest is a link."));
    }
    let mut text = Vec::new();
    tokio::fs::File::open(&path).await?.take(MANIFEST_LIMIT + 1).read_to_end(&mut text).await?;
    if text.len() as u64 > MANIFEST_LIMIT {
        return Err(Error::too_large("The manifest is too large."));
    }
    let manifest: Manifest = serde_json::from_slice(&text)?;
    let named = manifest.package_manager.as_deref().and_then(|name| name.split('@').next());
    let manager = match named {
        Some(name @ ("pnpm" | "yarn" | "npm" | "bun")) => name,
        _ => {
            let mut found = "npm";
            for (lock, manager) in [
                ("pnpm-lock.yaml", "pnpm"),
                ("yarn.lock", "yarn"),
                ("bun.lock", "bun"),
                ("bun.lockb", "bun"),
            ] {
                if tokio::fs::try_exists(root.join(lock)).await.unwrap_or(false) {
                    found = manager;
                    break;
                }
            }
            found
        }
    };
    // These names end up on a command line on Windows.
    let plain = |name: &String| {
        name.len() <= 100
            && name.starts_with(|c: char| c.is_ascii_alphanumeric())
            && name.chars().all(|c| c.is_ascii_alphanumeric() || "_:.-/".contains(c))
    };
    Ok((manager.to_owned(), manifest.scripts.0.into_iter().filter(plain).collect()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn lists_plain_scripts_with_the_projects_package_manager() {
        let dir = testkit::folder().unwrap();
        let write = |name: &str, text: &str| std::fs::write(dir.path().join(name), text).unwrap();
        assert_eq!(scripts(dir.path()).await, []);
        write(
            "package.json",
            r#"{"scripts": {"dev": "vite", "build": "x", "a b": "x", "$(rm)": "x", "n": 1}}"#,
        );
        let commands = |scripts: Vec<Script>| {
            scripts.into_iter().map(|script| script.command).collect::<Vec<_>>()
        };
        assert_eq!(commands(scripts(dir.path()).await), ["npm run dev", "npm run build"]);
        write("yarn.lock", "");
        assert_eq!(commands(scripts(dir.path()).await)[0], "yarn run dev");
        write("package.json", r#"{"packageManager": "pnpm@9.1.0", "scripts": {"dev": "vite"}}"#);
        assert_eq!(manager_for(dir.path(), "dev").await.unwrap(), "pnpm");
        assert!(manager_for(dir.path(), "gone").await.unwrap_err().has_code("unknown-script"));
        write("package.json", "{");
        assert_eq!(scripts(dir.path()).await, []);
    }
}
