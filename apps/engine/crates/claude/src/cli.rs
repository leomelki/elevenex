//! The installed `claude` program and how it is started.

use base::{Error, Result};
use harness::{Launch, Saved};
use proc::{Environment, Environments, Spec};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

/// The oldest version this crate was tested with. Versions before it lack
/// messages that turns and receipts are derived from.
const OLDEST: [u32; 3] = [2, 1, 296];

/// Set by a Claude Code that started us. They describe that conversation.
const INHERITED: [&str; 16] = [
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_NOTES_DIR",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
    "CLAUDE_AGENT_SDK_VERSION",
    "AI_AGENT",
    // Meant for the user's own Node programs. The Agent SDK drops them too.
    "NODE_OPTIONS",
    "DEBUG",
];

#[derive(Clone)]
pub struct Cli {
    pub environments: Environments,
    program: Option<PathBuf>,
}

/// Found and ready to start.
#[derive(Clone)]
pub struct Program {
    path: PathBuf,
    pub environment: Arc<Environment>,
}

impl Cli {
    pub fn new(environments: Environments, program: Option<PathBuf>) -> Self {
        Self { environments, program }
    }
    pub async fn environment(&self) -> Arc<Environment> {
        self.environments.login().await
    }
    /// Looked up every time, because it can be installed, moved or updated
    /// while the engine runs.
    pub async fn find(&self, cwd: Option<&Path>) -> Result<Program> {
        let (environment, path) = match &self.program {
            Some(path) => (self.environments.at(cwd).await, Some(path.clone())),
            None => self.environments.program("claude", cwd).await,
        };
        Ok(Program { path: path.ok_or_else(not_installed)?, environment })
    }
}

impl Program {
    fn spec(&self, cwd: &Path) -> Spec {
        let spec = Spec::new(&self.path, cwd, self.environment.clone())
            // A request to a model for a title nobody would see.
            .env("CLAUDE_CODE_DISABLE_TERMINAL_TITLE", "1");
        INHERITED.into_iter().fold(spec, Spec::without_env)
    }

    /// Speaks JSON lines on stdin and stdout until stdin closes.
    fn streaming(&self, cwd: &Path) -> Spec {
        self.spec(cwd)
            .args([
                "--output-format=stream-json",
                "--input-format=stream-json",
                "--verbose",
                "--permission-prompt-tool=stdio",
                "--include-partial-messages",
                "--replay-user-messages",
            ])
            // Says when it works without having been asked to.
            .env("CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS", "1")
            // Otherwise some failures to start are only printed.
            .env("CLAUDE_CODE_STARTUP_FAILURE_RESULTS", "1")
    }

    /// `id` names a new conversation; `resume` continues a saved one.
    ///
    /// Nothing secret and nothing with line breaks goes here: arguments are
    /// visible to other programs, and a `.cmd` shim cannot take line breaks.
    pub fn conversation(&self, launch: &Launch, resume: Option<&Saved>, id: &str) -> Spec {
        let mut spec = self.streaming(&launch.cwd).arg(match resume {
            Some(saved) => format!("--resume={}", saved.native_id),
            None => format!("--session-id={id}"),
        });
        if let Some(model) = &launch.selection.model {
            spec = spec.arg(format!("--model={model}"));
        }
        if let Some(effort) = &launch.selection.effort {
            spec = spec.arg(format!("--effort={effort}"));
        }
        if let Some(mode) = &launch.permission_mode {
            spec = spec.arg(format!("--permission-mode={mode}"));
        }
        // Lets the person choose it later without a restart. It refuses to
        // start with this as root.
        if !self.is_root() {
            spec = spec.arg("--allow-dangerously-skip-permissions");
        }
        for folder in &launch.extra_dirs {
            let mut argument = std::ffi::OsString::from("--add-dir=");
            argument.push(folder);
            spec = spec.arg(argument);
        }
        spec
    }

    /// Answers questions about itself and leaves nothing behind. The person's
    /// hooks and tool servers would start with it, for no conversation.
    pub fn probe(&self, cwd: &Path) -> Spec {
        self.streaming(cwd).args([
            "--no-session-persistence",
            "--strict-mcp-config",
            "--settings={\"disableAllHooks\":true}",
        ])
    }

    /// One answer without tools, instructions or anything the user configured.
    pub fn one_shot(&self, cwd: &Path, model: &str) -> Spec {
        self.spec(cwd)
            .args([
                "--print",
                "--output-format=json",
                "--input-format=text",
                "--safe-mode",
                "--no-session-persistence",
                "--disable-slash-commands",
                "--strict-mcp-config",
                "--effort=low",
                "--tools=",
                "--system-prompt=Answer with exactly what is asked for and nothing else.",
            ])
            .arg(format!("--model={model}"))
            .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
    }

    #[cfg(unix)]
    fn is_root(&self) -> bool {
        use std::os::unix::fs::MetadataExt;
        // The owner of the home folder is the user, without an unsafe call.
        let home = self.environment.home().and_then(|home| home.metadata().ok());
        home.is_some_and(|home| home.uid() == 0)
    }
    #[cfg(not(unix))]
    fn is_root(&self) -> bool {
        false
    }
}

fn not_installed() -> Error {
    let install = if cfg!(windows) {
        "irm https://claude.ai/install.ps1 | iex"
    } else {
        "curl -fsSL https://claude.ai/install.sh | bash"
    };
    Error::unavailable(format!("Claude Code is not installed. Install it with: {install}"))
        .code("agent-missing")
}
pub fn signed_out() -> Error {
    Error::unavailable("Claude Code is not signed in. Run `claude auth login` in a terminal.")
        .code("agent-signed-out")
}

/// Refuse versions known to be too old. One that does not say is new enough to
/// have changed how it says so.
pub fn check_version(version: Option<&str>) -> Result<()> {
    let Some(version) = version else { return Ok(()) };
    let mut parts = version.split(['.', '-', ' ']).map(|part| part.parse().unwrap_or(0));
    let parts: [u32; 3] = std::array::from_fn(|_| parts.next().unwrap_or(0));
    if parts >= OLDEST {
        return Ok(());
    }
    let [major, minor, patch] = OLDEST;
    Err(Error::unavailable(format!(
        "Claude Code {version} is too old. Run `claude update` to get {major}.{minor}.{patch} or \
         newer."
    ))
    .code("agent-outdated"))
}

/// Why it would not start, from what it reported.
pub fn start_error(report: &str) -> Error {
    let report = crate::words::plain(report);
    let report = report.trim();
    if report.contains("No conversation found") {
        return crate::locate::missing().source_error(report.to_owned());
    }
    if report.is_empty() {
        return Error::unavailable("Claude Code stopped while starting.").code("agent-start");
    }
    let shown = base::clip(report, 600).text;
    Error::unavailable(format!("Claude Code could not start: {shown}")).code("agent-start")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_only_versions_known_to_be_too_old() {
        for good in [Some("2.1.296"), Some("2.1.356 (Claude Code)"), Some("3.0.0-beta.1"), None] {
            assert!(check_version(good).is_ok(), "{good:?}");
        }
        for old in ["2.1.295", "2.0.999", "1.9.0"] {
            assert!(check_version(Some(old)).unwrap_err().has_code("agent-outdated"), "{old}");
        }
    }
}
