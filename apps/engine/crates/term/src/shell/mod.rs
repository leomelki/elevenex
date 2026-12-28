//! Which program a terminal runs, and with which environment.

use crate::{Program, pty::Launch};
use base::{Context, Error, Kind, Result, clip};
use proc::Environment;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
};

/// A shell the person chose instead of their login shell.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Profile {
    pub executable: String,
    #[serde(default)]
    pub args: Vec<String>,
    /// `null` removes a variable.
    #[serde(default)]
    pub env: BTreeMap<String, Option<String>>,
    /// Start as a login shell, with the files that implies.
    #[serde(default)]
    pub login: bool,
}

impl Profile {
    fn check(&self) -> Result<()> {
        let bad = |text: &str, limit: usize| text.len() > limit || text.contains('\0');
        let name = |key: &str| {
            !key.is_empty()
                && !key.starts_with(|c: char| c.is_ascii_digit())
                && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        };
        let valid = !self.executable.is_empty()
            && !bad(&self.executable, 8192)
            && self.args.len() <= 32
            && !self.args.iter().any(|arg| bad(arg, 4096))
            && self.env.len() <= 64
            && self.env.iter().all(|(key, value)| {
                key.len() <= 128
                    && name(key)
                    && !key.to_ascii_uppercase().starts_with("ELEVENEX_")
                    && !value.as_ref().is_some_and(|value| bad(value, 8192))
            });
        if !valid {
            return Err(Error::invalid("This terminal profile is not valid.").code("bad-profile"));
        }
        if self.login
            && !["bash", "zsh", "sh", "fish", "ksh"].contains(&&*stem(self.executable.as_ref()))
        {
            return Err(
                Error::invalid("Only a Unix shell can start as a login shell.").code("bad-profile")
            );
        }
        Ok(())
    }
}

/// Whether the shell tells us where commands begin and end.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Integration {
    /// It was asked to and has not shown its first prompt yet.
    Pending,
    Active,
    /// Turned off here or by the user's own configuration.
    Disabled,
    /// Not a shell we know how to ask.
    Unsupported,
}

pub struct Shell {
    pub launch: Launch,
    pub integration: Integration,
}

/// Where the start-up files for shells that need some live. The same for every
/// terminal, so they are written once per version.
#[derive(Clone, Debug)]
pub struct Assets(PathBuf);

const FILES: [(&str, &str); 3] = [
    ("bashrc", include_str!("bashrc")),
    // The names zsh looks for.
    ("zsh/.zshenv", include_str!("zshenv")),
    ("zsh/.zshrc", include_str!("zshrc")),
];
const FISH: &str = include_str!("integration.fish");
const POWERSHELL: &str = include_str!("integration.ps1");

impl Assets {
    pub async fn install(data: &Path) -> Result<Self> {
        let folder = data.join("shell");
        let failed = "The terminal's start-up files could not be written.";
        for (name, content) in FILES {
            let path = folder.join(name);
            if tokio::fs::read(&path).await.is_ok_and(|old| old == content.as_bytes()) {
                continue;
            }
            if let Some(parent) = path.parent() {
                tokio::fs::create_dir_all(parent).await.context(Kind::Internal, failed)?;
            }
            // A shell may be starting: it must see the old file or the new one.
            let new = folder.join(format!(".{}", base::hex_token(8)));
            tokio::fs::write(&new, content).await.context(Kind::Internal, failed)?;
            tokio::fs::rename(&new, &path).await.context(Kind::Internal, failed)?;
        }
        Ok(Self(folder))
    }
}

/// The person's shell, or the one in their profile. `token` marks what the
/// integration reports, so that other output cannot pretend to be it.
pub async fn interactive(
    environment: &Environment,
    profile: Option<&Profile>,
    cwd: &Path,
    integrate: bool,
    token: &str,
    assets: &Assets,
) -> Result<Shell> {
    if let Some(profile) = profile {
        profile.check()?;
    }
    let mut vars = variables(environment, profile);
    let program = match profile {
        Some(profile) => find(environment, &profile.executable).await?,
        None => default_shell(environment).await?,
    };
    let mut args: Vec<OsString> = Vec::new();
    if let Some(profile) = profile {
        args.extend(profile.login.then(|| "-l".into()));
        args.extend(profile.args.iter().map(Into::into));
    }
    // Arguments of their own say how the shell should start. Respect that.
    let integration = if !integrate || !args.is_empty() {
        Integration::Disabled
    } else {
        integrated(&stem(&program), &mut args, &mut vars, assets)
    };
    if integration == Integration::Pending {
        vars.insert("ELEVENEX_TERMINAL_TOKEN".into(), token.into());
        vars.insert("ELEVENEX_TERMINAL_CWD".into(), cwd.into());
    }
    Ok(Shell { launch: Launch { program, args, cwd: cwd.to_owned(), vars }, integration })
}

fn integrated(
    shell: &str,
    args: &mut Vec<OsString>,
    vars: &mut BTreeMap<OsString, OsString>,
    Assets(folder): &Assets,
) -> Integration {
    match shell {
        "bash" => args.extend(["--rcfile".into(), folder.join("bashrc").into(), "-i".into()]),
        "zsh" => {
            args.push("-i".into());
            let own = vars.insert("ZDOTDIR".into(), folder.join("zsh").into());
            vars.insert("ELEVENEX_TERMINAL_ZDOTDIR".into(), own.unwrap_or_default());
        }
        "fish" => args.extend(["-i", "--init-command", FISH].map(Into::into)),
        "pwsh" | "powershell" => {
            args.extend(["-NoLogo", "-NoExit", "-Command", POWERSHELL].map(Into::into));
        }
        _ => return Integration::Unsupported,
    }
    Integration::Pending
}

/// Only an interactive shell gets the shell integration.
pub async fn for_agent(
    environment: &Environment,
    program: &Program,
    cwd: &Path,
    token: &str,
    assets: &Assets,
) -> Result<Shell> {
    let (program, args) = match program {
        Program::Shell => return interactive(environment, None, cwd, true, token, assets).await,
        Program::Line(line) if cfg!(windows) => {
            // Without this PowerShell reports 1 for every failure of a program
            // and prints what is not ASCII in the console's old encoding.
            let script = format!(
                "[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false\n{line}\n\
                 if ($?) {{ exit 0 }} elseif ($LASTEXITCODE) {{ exit $LASTEXITCODE }} else {{ exit 1 }}"
            );
            let args = ["-NoLogo", "-NoProfile", "-Command", &script].map(OsString::from);
            (windows_powershell(environment), args.to_vec())
        }
        Program::Line(line) => ("/bin/sh".into(), vec!["-c".into(), line.into()]),
        Program::Vector(words) => {
            let (program, args) =
                words.split_first().ok_or_else(|| Error::invalid("No program."))?;
            let found = find(environment, program).await?;
            let is_script = found.extension().is_some_and(|kind| {
                kind.eq_ignore_ascii_case("cmd") || kind.eq_ignore_ascii_case("bat")
            });
            if is_script
                && args
                    .iter()
                    .any(|arg| arg.contains(['"', '%', '!', '^', '&', '|', '<', '>', '\n', '\r']))
            {
                return Err(Error::invalid(format!(
                    "{program} is a batch script, which cannot receive these characters safely. Run it as a shell command instead."
                ))
                .code("unsafe-argument"));
            }
            (found, args.iter().map(Into::into).collect())
        }
    };
    let vars = variables(environment, None);
    let launch = Launch { program, args, cwd: cwd.to_owned(), vars };
    Ok(Shell { launch, integration: Integration::Unsupported })
}

/// Run a script of the project's package manager.
pub async fn script(
    environment: &Environment,
    manager: &str,
    name: &str,
    cwd: &Path,
) -> Result<Launch> {
    let vars = variables(environment, None);
    let (program, args) = if cfg!(windows) {
        // Package managers are batch files there. The name was checked to be
        // plain, so this line needs no quoting.
        let line = format!("chcp 65001 >nul & {manager} run {name}");
        (find(environment, "cmd").await?, ["/d", "/s", "/c", &line].map(OsString::from).to_vec())
    } else {
        (find(environment, manager).await?, ["run", name].map(OsString::from).to_vec())
    };
    Ok(Launch { program, args, cwd: cwd.to_owned(), vars })
}

fn variables(environment: &Environment, profile: Option<&Profile>) -> BTreeMap<OsString, OsString> {
    let mut vars = environment.vars().clone();
    // They describe the terminal the engine was started from, if any.
    for stale in [
        "TMUX",
        "TMUX_PANE",
        "STY",
        "WT_SESSION",
        "WT_PROFILE_ID",
        "TERM_PROGRAM_VERSION",
        "TERM_SESSION_ID",
        "WINDOWID",
        "COLUMNS",
        "LINES",
    ] {
        remove(&mut vars, stale);
    }
    #[cfg(windows)]
    add_new_programs(&mut vars);
    #[cfg(unix)]
    if !["LC_ALL", "LC_CTYPE", "LANG"].iter().any(|key| vars.contains_key(OsStr::new(key))) {
        // An app started from the Dock has none, and then nothing prints UTF-8.
        let locale = if cfg!(target_os = "macos") { "en_US.UTF-8" } else { "C.UTF-8" };
        vars.insert("LANG".into(), locale.into());
    }
    for (key, value) in profile.iter().flat_map(|profile| &profile.env) {
        remove(&mut vars, key);
        if let Some(value) = value {
            vars.insert(key.into(), value.into());
        }
    }
    for (key, value) in
        [("TERM", "xterm-256color"), ("COLORTERM", "truecolor"), ("TERM_PROGRAM", "elevenex")]
    {
        remove(&mut vars, key);
        vars.insert(key.into(), value.into());
    }
    vars
}

/// Names differ only by case on Windows.
fn remove(vars: &mut BTreeMap<OsString, OsString>, key: &str) {
    if cfg!(windows) {
        vars.retain(|name, _| !name.eq_ignore_ascii_case(key));
    } else {
        vars.remove(OsStr::new(key));
    }
}

/// Whatever was installed since the engine started is on the `Path` in the
/// registry, but not on ours.
#[cfg(windows)]
fn add_new_programs(vars: &mut BTreeMap<OsString, OsString>) {
    // This happens to read the registry.
    let registered = portable_pty::CommandBuilder::new("");
    let Some(registered) = registered.get_env("Path") else { return };
    let Some(path) = vars.iter_mut().find(|(name, _)| name.eq_ignore_ascii_case("path")) else {
        return;
    };
    let mut folders: Vec<PathBuf> = std::env::split_paths(path.1).collect();
    for folder in std::env::split_paths(registered) {
        let known = |old: &PathBuf| old.as_os_str().eq_ignore_ascii_case(folder.as_os_str());
        if folder.is_absolute() && !folders.iter().any(known) {
            folders.push(folder);
        }
    }
    if let Ok(joined) = std::env::join_paths(folders) {
        *path.1 = joined;
    }
}

async fn default_shell(environment: &Environment) -> Result<PathBuf> {
    if cfg!(windows) {
        return Ok(match environment.find("pwsh").await {
            Some(modern) => modern,
            None => windows_powershell(environment),
        });
    }
    let own = environment.get("SHELL").map(PathBuf::from);
    for shell in own.into_iter().chain(["/bin/bash", "/bin/sh"].map(PathBuf::from)) {
        if shell.is_absolute() && tokio::fs::metadata(&shell).await.is_ok_and(|file| file.is_file())
        {
            return Ok(shell);
        }
    }
    Err(Error::unavailable("No shell was found on this machine.").code("missing-program"))
}
fn windows_powershell(environment: &Environment) -> PathBuf {
    let root = environment.get("SystemRoot").map_or_else(|| r"C:\Windows".into(), PathBuf::from);
    root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe")
}

async fn find(environment: &Environment, program: &str) -> Result<PathBuf> {
    let path = Path::new(program);
    let found = if path.is_absolute() {
        tokio::fs::metadata(path).await.is_ok_and(|file| file.is_file()).then(|| path.to_owned())
    } else if path.components().count() > 1 {
        // It would depend on a directory, and there are several to choose from.
        None
    } else {
        // `find` adds the extension itself.
        let name = if cfg!(windows) { clip_extension(program) } else { program };
        environment.find(name).await
    };
    found.ok_or_else(|| {
        let program = clip(program, 200).text;
        Error::unavailable(format!("{program} is not installed or not on the PATH."))
            .code("missing-program")
    })
}
fn clip_extension(program: &str) -> &str {
    let lower = program.to_ascii_lowercase();
    let suffix = [".exe", ".cmd", ".bat"].iter().find(|suffix| lower.ends_with(**suffix));
    &program[..program.len() - suffix.map_or(0, |suffix| suffix.len())]
}

/// `C:\...\pwsh.exe` is `pwsh`.
pub fn stem(program: &Path) -> String {
    program.file_stem().unwrap_or_default().to_string_lossy().to_ascii_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overrides_variables_whatever_their_case() {
        let environment = Environment::from_vars(
            [("Path", "/a"), ("EDITOR", "vi"), ("TMUX", "1"), ("TERM", "dumb")]
                .map(|(key, value)| (key.into(), value.into())),
        );
        let profile = Profile {
            env: [
                ("EDITOR".to_owned(), None),
                ("TERM".to_owned(), Some("vt100".to_owned())),
                ("NEW".to_owned(), Some("1".to_owned())),
            ]
            .into(),
            ..Profile::default()
        };
        let vars = variables(&environment, Some(&profile));
        let get = |key: &str| vars.get(OsStr::new(key)).and_then(|value| value.to_str());
        assert_eq!((get("EDITOR"), get("TMUX"), get("NEW")), (None, None, Some("1")));
        assert_eq!(get("TERM"), Some("xterm-256color"), "the app is what it is");
        assert!(get("Path").unwrap().starts_with("/a"));
    }

    #[test]
    fn refuses_profiles_that_cannot_work() {
        let shell =
            |executable: &str| Profile { executable: executable.into(), ..Profile::default() };
        assert!(shell("/bin/zsh").check().is_ok());
        assert!(shell("").check().is_err() && shell("a\0b").check().is_err());
        assert!(Profile { login: true, ..shell("cmd.exe") }.check().is_err());
        assert!(Profile { login: true, ..shell("/bin/zsh") }.check().is_ok());
        for key in ["1A", "A B", "ELEVENEX_X", "elevenex_x", ""] {
            let env = [(key.to_owned(), None)].into();
            assert!(Profile { env, ..shell("sh") }.check().is_err(), "{key:?}");
        }
    }

    #[tokio::test]
    async fn start_up_files_are_written_once() {
        let dir = testkit::folder().unwrap();
        let Assets(folder) = Assets::install(dir.path()).await.unwrap();
        let file = folder.join("bashrc");
        let written = std::fs::metadata(&file).unwrap().modified().unwrap();
        Assets::install(dir.path()).await.unwrap();
        assert_eq!(std::fs::metadata(&file).unwrap().modified().unwrap(), written);
        std::fs::write(&file, "old").unwrap();
        Assets::install(dir.path()).await.unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), FILES[0].1);
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 2, "no leftovers");
    }
}
