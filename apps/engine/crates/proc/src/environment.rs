#[cfg(unix)]
use crate::Output;
use crate::{Spec, run};
use base::{Error, Result, Weighted};
use parking_lot::Mutex;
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

/// Immutable snapshots. Refresh replaces the cache, never an environment a
/// running child or a checkout lookup already holds.
#[derive(Clone, Default)]
pub struct Environments {
    fixed: Option<Arc<Environment>>,
    current: Arc<Mutex<Arc<Generation>>>,
}

type Snapshot = Arc<OnceCell<Arc<Environment>>>;
struct Generation {
    login: OnceCell<Arc<Environment>>,
    folders: Mutex<Weighted<PathBuf, Snapshot>>,
}

impl Default for Generation {
    fn default() -> Self {
        Self { login: OnceCell::new(), folders: Mutex::new(Weighted::new(64)) }
    }
}

impl Environments {
    pub fn new() -> Self {
        Self::default()
    }
    /// For hosts which already supplied the exact process environment.
    pub fn fixed(environment: Environment) -> Self {
        Self { fixed: Some(Arc::new(environment)), ..Self::default() }
    }

    pub async fn login(&self) -> Arc<Environment> {
        self.at(None).await
    }

    /// Explicit catalog refresh. Concurrent callers join an unfinished capture.
    pub async fn refresh(&self) -> Arc<Environment> {
        self.invalidate(None);
        self.login().await
    }

    fn invalidate(&self, observed: Option<&Arc<Generation>>) {
        let mut current = self.current.lock();
        if current.login.initialized() && observed.is_none_or(|old| Arc::ptr_eq(old, &current)) {
            *current = Arc::default();
        }
    }

    /// Look again after a miss: an installer may have changed the Path or
    /// the login profile since this engine started.
    pub async fn program(
        &self,
        name: &str,
        cwd: Option<&Path>,
    ) -> (Arc<Environment>, Option<PathBuf>) {
        let observed = self.current.lock().clone();
        let environment = self.at(cwd).await;
        let found = environment.find(name).await;
        if found.is_some() || self.fixed.is_some() {
            return (environment, found);
        }
        self.invalidate(Some(&observed));
        let environment = self.at(cwd).await;
        let found = environment.find(name).await;
        (environment, found)
    }

    /// Use the login snapshot directly unless a tool owns this directory.
    pub async fn at(&self, cwd: Option<&Path>) -> Arc<Environment> {
        if let Some(fixed) = &self.fixed {
            return fixed.clone();
        }
        let current = self.current.lock().clone();
        let login = current.login.get_or_init(login).await;
        let Some(cwd) = cwd.filter(|path| path.is_absolute()) else { return login.clone() };
        let slot = {
            let mut folders = current.folders.lock();
            match folders.get(cwd) {
                Some(known) => known.clone(),
                None => {
                    let slot = Snapshot::default();
                    folders.insert(cwd.to_owned(), slot.clone(), 1);
                    slot
                }
            }
        };
        slot.get_or_init(|| checkout(login, cwd)).await.clone()
    }
}

async fn login() -> Arc<Environment> {
    let current = Arc::new(Environment::current());
    match capture(current.clone()).await {
        Ok(environment) => Arc::new(environment),
        Err(_) => {
            tracing::warn!("could not read the login environment, using the inherited one");
            current
        }
    }
}

#[cfg(unix)]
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

#[cfg(windows)]
async fn capture(current: Arc<Environment>) -> Result<Environment> {
    // Read only Path. An installer updates the user or machine registry, not
    // the environment block inherited by an already running desktop.
    let system =
        current.get("SystemRoot").map_or_else(|| PathBuf::from(r"C:\Windows"), PathBuf::from);
    let shell = system.join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let script = r#"[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        [Console]::Write([Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User'))"#;
    let spec = Spec::new(shell, system, current.clone()).args([
        "-NonInteractive",
        "-NoProfile",
        "-Command",
        script,
    ]);
    let output = run(&spec, 256 * 1024, Duration::from_secs(5)).await?;
    if !output.exit.success() {
        return Err(Error::unavailable("Windows could not read the search path."));
    }
    let mut vars = current.vars().clone();
    let mut paths: Vec<_> =
        std::env::split_paths(current.get("PATH").unwrap_or_default()).collect();
    let registered = String::from_utf8_lossy(&output.stdout);
    for path in std::env::split_paths(registered.as_ref()) {
        if path.is_absolute()
            && !paths.iter().any(|old| old.as_os_str().eq_ignore_ascii_case(path.as_os_str()))
        {
            paths.push(path);
        }
    }
    let path =
        std::env::join_paths(paths).map_err(|_| Error::invalid("Invalid Windows search path."))?;
    vars.retain(|name, _| !name.eq_ignore_ascii_case("PATH"));
    vars.insert("Path".into(), path);
    Ok(Environment(vars))
}

fn tools(cwd: &Path) -> (bool, bool) {
    let (mut mise, mut direnv) = (false, false);
    for folder in cwd.ancestors().take(32) {
        direnv |= folder.join(".envrc").is_file();
        mise |= ["mise.toml", ".mise.toml", ".tool-versions", ".config/mise/config.toml"]
            .iter()
            .any(|name| folder.join(name).is_file());
        if (direnv && mise) || folder.join(".git").exists() {
            break;
        }
    }
    (mise, direnv)
}

async fn checkout(login: &Arc<Environment>, cwd: &Path) -> Arc<Environment> {
    let folder = cwd.to_owned();
    let (mise, direnv) =
        tokio::task::spawn_blocking(move || tools(&folder)).await.unwrap_or_default();
    let mut environment = login.clone();
    for (enabled, name, args) in
        [(mise, "mise", ["env", "--json"]), (direnv, "direnv", ["export", "json"])]
    {
        if !enabled {
            continue;
        }
        // Only a tool on the login PATH can decide whether a file is trusted.
        // Never source project files, run an approval command or parse shell code.
        let Some(program) = login.find(name).await else { continue };
        let spec = Spec::new(program, cwd, environment.clone())
            .args(args)
            .env("MISE_AUTO_INSTALL", "0")
            .env("MISE_YES", "0");
        let Ok(output) = run(&spec, 1024 * 1024, Duration::from_secs(10)).await else {
            tracing::warn!(name, "could not load the checkout environment");
            continue;
        };
        if !output.exit.success() || output.stdout.is_empty() {
            continue;
        }
        let Ok(changes) =
            serde_json::from_slice::<BTreeMap<String, Option<String>>>(&output.stdout)
        else {
            tracing::warn!(name, "unreadable checkout environment");
            continue;
        };
        let vars = &mut Arc::make_mut(&mut environment).0;
        for (key, value) in changes {
            if is_private(&key)
                || matches!(key.as_str(), "PWD" | "OLDPWD" | "SHLVL" | "_")
                || key.starts_with("DIRENV_")
                || key.starts_with("__MISE_")
                || key.is_empty()
                || key.contains(['=', '\0'])
                || value.as_deref().is_some_and(|s| s.contains('\0'))
            {
                continue;
            }
            if cfg!(windows) {
                vars.retain(|name, _| !name.eq_ignore_ascii_case(OsStr::new(&key)));
            } else {
                vars.remove(OsStr::new(&key));
            }
            if let Some(value) = value {
                vars.insert(key.into(), value.into());
            }
        }
    }
    if environment == *login { login.clone() } else { environment }
}

#[cfg(any(unix, test))]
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
#[cfg(all(not(unix), test))]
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
    async fn a_path_miss_refreshes_once_without_changing_old_snapshots() {
        let environments = Environments::new();
        let stale = Arc::new(Environment::default());
        environments.current.lock().login.set(stale.clone()).unwrap();
        let program = if cfg!(windows) { "cmd" } else { "sh" };
        let lookup = || environments.program(program, None);
        let ((first, found), (second, other)) = tokio::join!(lookup(), lookup());
        assert!(found.is_some() && found == other);
        assert!(Arc::ptr_eq(&first, &second));
        assert!(stale.find(program).await.is_none());
        let again = environments.refresh().await;
        assert!(!Arc::ptr_eq(&first, &again));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn registry_path_supplements_an_inherited_path() {
        let mut current = Environment::current();
        current.0.retain(|name, _| !name.eq_ignore_ascii_case("PATH"));
        current.0.insert("Path".into(), r"C:\inherited".into());
        let loaded = capture(Arc::new(current)).await.unwrap();
        assert!(loaded.find("cmd").await.is_some());
        let path = loaded.get("PATH").unwrap();
        assert_eq!(std::env::split_paths(path).next().unwrap(), Path::new(r"C:\inherited"));
    }

    #[tokio::test]
    async fn directory_tools_are_cached_isolated_and_never_approved() {
        let dir = testkit::folder().unwrap();
        let root = dir.path();
        let script = if cfg!(windows) { "direnv.cmd" } else { "direnv" };
        let tool = root.join(script);
        let windows = "@echo off\r\nif not \"%1 %2\"==\"export json\" exit /b 1\r\necho run>>count\r\ntype allowed.json\r\n";
        let unix = "#!/bin/sh\n[ \"$*\" = 'export json' ] || exit 1\necho run >>count\n/bin/cat allowed.json\n";
        std::fs::write(&tool, if cfg!(windows) { windows } else { unix }).unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(&tool, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        let mut login = Environment::current();
        login.0.retain(|key, _| !key.eq_ignore_ascii_case("PATH"));
        login.0.insert("PATH".into(), root.into());
        login.0.insert("REMOVE".into(), "x".into());
        let source = Environments::new();
        source.current.lock().login.set(Arc::new(login)).unwrap();
        let base = source.login().await;
        let work = root.join("work");
        let nested = work.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(work.join(".git"), "").unwrap();
        std::fs::write(work.join(".envrc"), "never run this").unwrap();
        std::fs::write(
            nested.join("allowed.json"),
            r#"{"PROJECT":"mine","REMOVE":null,"ELEVENEX_KEY":"x","DIRENV_DIFF":"x","PWD":"x"}"#,
        )
        .unwrap();
        let read = || source.at(Some(&nested));
        let (one, two) = tokio::join!(read(), read());
        assert!(Arc::ptr_eq(&one, &two));
        assert_eq!(one.get("PROJECT"), Some(OsStr::new("mine")));
        assert!(one.get("REMOVE").is_none() && one.get("ELEVENEX_KEY").is_none());
        assert_eq!(one.get("DIRENV_DIFF"), base.get("DIRENV_DIFF"));
        assert!(!format!("{one:?}").contains("mine"));
        assert_eq!(std::fs::read_to_string(nested.join("count")).unwrap().lines().count(), 1);
        assert!(Arc::ptr_eq(&source.at(Some(&work)).await, &base), "untrusted config");
        assert!(Arc::ptr_eq(&source.at(Some(root)).await, &base), "no config");
        assert!(!root.join("count").exists());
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
