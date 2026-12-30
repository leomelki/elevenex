//! The installed Git: where it is, what it can do and what it may see.

use base::{Error, Result};
use proc::{Environment, Environments, Spec};
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

pub(crate) struct Toolchain {
    program: PathBuf,
    environment: Arc<Environment>,
    version: (u32, u32),
}

impl Toolchain {
    pub async fn find(environments: &Environments) -> Result<Self> {
        let login = environments.login().await;
        let found = login.find("git").await.ok_or_else(|| {
            Error::unavailable("Git is not installed or not on the PATH.").code("missing-program")
        })?;
        let program = if cfg!(windows) { behind_wrapper(found).await } else { found };
        let environment = Arc::new(isolated(&login));
        let spec = Spec::new(program.clone(), std::env::temp_dir(), environment.clone());
        let output = proc::run(&spec.arg("version"), 4096, Duration::from_secs(20)).await?;
        let version = parse_version(&String::from_utf8_lossy(&output.stdout)).ok_or_else(|| {
            Error::unavailable("The installed Git did not report its version.").code("git-broken")
        })?;
        Ok(Self { program, environment, version })
    }

    pub fn spec(&self, cwd: &Path) -> Spec {
        Spec::new(self.program.clone(), cwd, self.environment.clone())
    }

    /// Whether Git is at least version 2.`minor`.
    pub fn since(&self, minor: u32) -> bool {
        self.version >= (2, minor)
    }

    /// An operation without a safe way to do it on an older Git.
    pub fn require(&self, minor: u32, purpose: &str) -> Result<()> {
        if self.since(minor) {
            return Ok(());
        }
        let (major, own) = self.version;
        Err(Error::unavailable(format!(
            "{purpose} needs Git 2.{minor} or newer. This machine has {major}.{own}."
        ))
        .code("git-too-old"))
    }

    pub fn variable(&self, name: &str) -> Option<OsString> {
        self.environment.get(name).map(ToOwned::to_owned)
    }
}

/// `cmd\git.exe` only starts the real one, which costs a third of the time of
/// a short command. The real one sets up its own PATH since Git 2.10.
async fn behind_wrapper(found: PathBuf) -> PathBuf {
    let folder = found.parent().and_then(Path::file_name).and_then(|name| name.to_str());
    let root = found.parent().and_then(Path::parent);
    if let (Some("cmd" | "bin"), Some(root)) = (folder, root) {
        for flavour in ["mingw64", "clangarm64", "ucrt64", "mingw32"] {
            let real = root.join(flavour).join("bin").join("git.exe");
            if tokio::fs::try_exists(&real).await.unwrap_or(false) {
                return real;
            }
        }
    }
    found
}

/// The user's environment without what would point Git at another repository
/// or make it wait for somebody.
///
/// Credentials, agents, proxies and global configuration stay. Repository
/// variables come from a hook or an IDE the engine was started from.
fn isolated(login: &Environment) -> Environment {
    const DROPPED: &[&str] = &[
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_INDEX_VERSION",
        "GIT_OBJECT_DIRECTORY",
        "GIT_QUARANTINE_PATH",
        "GIT_NAMESPACE",
        "GIT_PREFIX",
        "GIT_INTERNAL_SUPER_PREFIX",
        "GIT_IMPLICIT_WORK_TREE",
        "GIT_SHALLOW_FILE",
        "GIT_GRAFT_FILE",
        "GIT_CONFIG",
        "GIT_CONFIG_PARAMETERS",
        "GIT_LITERAL_PATHSPECS",
        "GIT_GLOB_PATHSPECS",
        "GIT_NOGLOB_PATHSPECS",
        "GIT_ICASE_PATHSPECS",
        "GIT_CEILING_DIRECTORIES",
        "GIT_DEFAULT_HASH",
        "GIT_DEFAULT_REF_FORMAT",
        "GIT_REFLOG_ACTION",
        "GIT_PAGER",
        "GIT_EXTERNAL_DIFF",
        "GIT_DIFF_OPTS",
        "GIT_AUTHOR_DATE",
        "GIT_COMMITTER_DATE",
        "PAGER",
    ];
    let dropped = |key: &str| {
        let key = if cfg!(windows) { key.to_ascii_uppercase() } else { key.to_owned() };
        DROPPED.contains(&key.as_str()) || key.starts_with("GIT_TRACE")
    };
    let kept = login
        .vars()
        .iter()
        .filter(|(key, _)| !dropped(&key.to_string_lossy()))
        .map(|(key, value)| (key.clone(), value.clone()));
    let ours = [
        // English messages without changing the character set, which hooks need.
        ("LANGUAGE", "en"),
        ("GIT_TERMINAL_PROMPT", "0"),
        ("GCM_INTERACTIVE", "never"),
        // Nobody can answer an editor.
        ("GIT_EDITOR", ":"),
        ("GIT_SEQUENCE_EDITOR", ":"),
        ("GIT_MERGE_AUTOEDIT", "no"),
    ];
    Environment::from_vars(kept.chain(ours.map(|(key, value)| (key.into(), value.into()))))
}

fn parse_version(text: &str) -> Option<(u32, u32)> {
    let mut parts = text.trim().strip_prefix("git version ")?.split(['.', ' ', '-']);
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_every_vendors_version() {
        for (text, version) in [
            ("git version 2.55.0.windows.5\n", (2, 55)),
            ("git version 2.39.5 (Apple Git-154)", (2, 39)),
            ("git version 2.25.1", (2, 25)),
            ("git version 3.0-rc1", (3, 0)),
        ] {
            assert_eq!(parse_version(text), Some(version));
        }
        assert_eq!(parse_version("hub version 1"), None);
    }

    #[test]
    fn hides_other_repositories_and_keeps_credentials() {
        let vars = [
            ("GIT_DIR", "/elsewhere"),
            ("GIT_INDEX_FILE", "/elsewhere/index"),
            ("GIT_TRACE2", "1"),
            ("SSH_AUTH_SOCK", "/agent"),
            ("GIT_SSH_COMMAND", "ssh -i key"),
            ("GIT_CONFIG_COUNT", "0"),
        ];
        let login = Environment::from_vars(vars.map(|(k, v)| (k.into(), v.into())));
        let isolated = isolated(&login);
        for gone in ["GIT_DIR", "GIT_INDEX_FILE", "GIT_TRACE2"] {
            assert!(isolated.get(gone).is_none(), "{gone}");
        }
        for kept in ["SSH_AUTH_SOCK", "GIT_SSH_COMMAND", "GIT_CONFIG_COUNT"] {
            assert!(isolated.get(kept).is_some(), "{kept}");
        }
    }
}
