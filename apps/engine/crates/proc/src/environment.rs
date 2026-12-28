use crate::{Output, Spec, run};
use base::{Error, Result};
use std::{
    collections::BTreeMap,
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::sync::OnceCell;

/// The variables a child starts with. Immutable; share it with an `Arc`.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Environment(BTreeMap<OsString, OsString>);

impl std::fmt::Debug for Environment {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Values are often credentials.
        write!(f, "Environment({} variables)", self.0.len())
    }
}

/// Settings meant for the engine or its launcher. Passing them on would leak
/// tokens or change how the user's own tools behave.
fn is_private(key: &str) -> bool {
    let key = key.to_ascii_uppercase();
    key.starts_with("ELEVENEX_")
        || key.starts_with("ELECTRON_")
        // Set by a parent agent when the engine is started from one.
        || key.starts_with("CLAUDE_CODE_")
        || key == "CLAUDECODE"
}

impl Environment {
    pub fn from_vars(vars: impl IntoIterator<Item = (OsString, OsString)>) -> Self {
        Self(vars.into_iter().filter(|(key, _)| !is_private(&key.to_string_lossy())).collect())
    }
    /// The engine's own environment, without its private settings.
    pub fn current() -> Self {
        Self::from_vars(std::env::vars_os())
    }
    pub fn vars(&self) -> &BTreeMap<OsString, OsString> {
        &self.0
    }
    pub fn get(&self, key: &str) -> Option<&OsStr> {
        self.0
            .iter()
            .find(|(name, _)| {
                if cfg!(windows) { name.eq_ignore_ascii_case(key) } else { name.as_os_str() == key }
            })
            .map(|(_, value)| value.as_os_str())
    }
    pub fn home(&self) -> Option<PathBuf> {
        self.get(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
    }

    /// Find a program the way a shell would. Touches the disk.
    pub async fn find(&self, program: &str) -> Option<PathBuf> {
        let mut folders: Vec<PathBuf> =
            self.get("PATH").map(|path| std::env::split_paths(path).collect()).unwrap_or_default();
        // Where installers put agents, in case PATH was set before they ran.
        if let Some(home) = self.home() {
            folders.extend(
                [".local/bin", ".npm-global/bin", ".bun/bin", ".volta/bin", ".cargo/bin"]
                    .map(|folder| home.join(folder)),
            );
        }
        if cfg!(target_os = "macos") {
            folders.extend(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from));
        }
        let names: Vec<String> = if cfg!(windows) {
            // A real executable before a script shim: it needs no `cmd.exe`.
            [".exe", ".cmd", ".bat"].iter().map(|suffix| format!("{program}{suffix}")).collect()
        } else {
            vec![program.to_owned()]
        };
        let absolute = folders.into_iter().filter(|folder| folder.is_absolute());
        let candidates = absolute
            .flat_map(|folder| names.iter().map(|name| folder.join(name)).collect::<Vec<_>>());
        for candidate in candidates {
            if is_executable(&candidate).await {
                return Some(candidate);
            }
        }
        None
    }
}

async fn is_executable(path: &Path) -> bool {
    let Ok(metadata) = tokio::fs::metadata(path).await else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    metadata.is_file()
}

/// The environment the user's own terminal would have.
///
/// An app opened from the Dock or a desktop file does not see what `.zshrc`
/// sets up, which is usually where agents are put on the PATH. On those systems
/// the login shell is asked once, when first needed.
#[derive(Clone, Default)]
pub struct Environments(Arc<OnceCell<Arc<Environment>>>);

impl Environments {
    pub fn new() -> Self {
        Self::default()
    }
    /// For tests, and for hosts that know better.
    pub fn fixed(environment: Environment) -> Self {
        Self(Arc::new(OnceCell::new_with(Some(Arc::new(environment)))))
    }
    /// Never fails: without a usable shell this is the engine's environment.
    pub async fn login(&self) -> Arc<Environment> {
        self.0
            .get_or_init(|| async {
                let current = Arc::new(Environment::current());
                if cfg!(windows) {
                    return current;
                }
                match capture(current.clone()).await {
                    Ok(captured) => Arc::new(captured),
                    Err(error) => {
                        tracing::warn!(?error, "could not read the login shell environment");
                        current
                    }
                }
            })
            .await
            .clone()
    }
}

async fn capture(current: Arc<Environment>) -> Result<Environment> {
    let shell = current
        .get("SHELL")
        .map(PathBuf::from)
        .filter(|shell| shell.is_absolute())
        .ok_or_else(|| Error::unavailable("No login shell is configured."))?;
    let home = current.home().unwrap_or_else(|| "/".into());
    // Start-up files may print anything, so the values sit between markers.
    let marker = format!("__elevenex_{}__", base::hex_token(8));
    let script = format!("printf %s {marker}; command env -0; printf %s {marker}");
    let spec = Spec::new(shell, home, current)
        .args(["-ilc", &script])
        // Honoured by common prompt frameworks and plugin managers.
        .env("DISABLE_AUTO_UPDATE", "true")
        .env("TERM", "dumb");
    let Output { stdout, .. } = run(&spec, 1024 * 1024, Duration::from_secs(10)).await?;
    parse(&stdout, marker.as_bytes())
        .ok_or_else(|| Error::unavailable("The login shell reported no environment."))
}

fn parse(stdout: &[u8], marker: &[u8]) -> Option<Environment> {
    let start = memchr::memmem::find(stdout, marker)? + marker.len();
    let end = start + memchr::memmem::rfind(&stdout[start..], marker)?;
    let vars: Vec<_> = stdout[start..end]
        .split(|byte| *byte == 0)
        .filter_map(|entry| {
            let at = memchr::memchr(b'=', entry).filter(|at| *at > 0)?;
            Some((os_string(&entry[..at]), os_string(&entry[at + 1..])))
        })
        .filter(|(key, _)| !["_", "SHLVL", "PWD", "OLDPWD", "TERM"].iter().any(|own| key == own))
        .collect();
    (!vars.is_empty()).then(|| Environment::from_vars(vars))
}

#[cfg(unix)]
fn os_string(bytes: &[u8]) -> OsString {
    std::os::unix::ffi::OsStringExt::from_vec(bytes.to_vec())
}
#[cfg(not(unix))]
fn os_string(bytes: &[u8]) -> OsString {
    String::from_utf8_lossy(bytes).into_owned().into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_values_between_markers_despite_noise() {
        let output = b"motd=1\0MARKPATH=/a:/b\0MULTI=line\none=two\0_=x\0ELEVENEX_KEY=s\0MARKbye";
        let environment = parse(output, b"MARK").unwrap();
        assert_eq!(environment.get("PATH"), Some(OsStr::new("/a:/b")));
        assert_eq!(environment.get("MULTI"), Some(OsStr::new("line\none=two")));
        assert_eq!(environment.vars().len(), 2, "no noise, no private settings");
        assert!(parse(b"nothing", b"MARK").is_none());
    }

    #[tokio::test]
    async fn finds_programs_on_the_path_only_in_absolute_folders() {
        let dir = testkit::folder().unwrap();
        let name = if cfg!(windows) { "tool.cmd" } else { "tool" };
        let file = dir.path().join(name);
        std::fs::write(&file, "").unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(&file, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        let path = std::env::join_paths([Path::new("."), dir.path()]).unwrap();
        let environment = Environment::from_vars([("PATH".into(), path)]);
        assert_eq!(environment.find("tool").await, Some(file));
        assert_eq!(environment.find("other").await, None);
    }
}
