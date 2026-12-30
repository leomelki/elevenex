use crate::{Environment, tree::Tree};
use base::{Context, Error, Kind, Result};
use std::{
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::AsyncReadExt,
    process::{ChildStderr, ChildStdin, ChildStdout, Command},
};

/// What to run. Built from an argument vector, never from a command string.
#[derive(Clone, Debug)]
pub struct Spec {
    program: PathBuf,
    args: Vec<OsString>,
    cwd: PathBuf,
    environment: Arc<Environment>,
    extra: Vec<(OsString, Option<OsString>)>,
}

impl Spec {
    /// `cwd` is explicit so that nothing depends on where the engine started.
    pub fn new(
        program: impl Into<PathBuf>,
        cwd: impl Into<PathBuf>,
        environment: Arc<Environment>,
    ) -> Self {
        Self {
            program: program.into(),
            args: Vec::new(),
            cwd: cwd.into(),
            environment,
            extra: Vec::new(),
        }
    }
    pub fn arg(mut self, arg: impl Into<OsString>) -> Self {
        self.args.push(arg.into());
        self
    }
    pub fn args<A: Into<OsString>>(mut self, args: impl IntoIterator<Item = A>) -> Self {
        self.args.extend(args.into_iter().map(Into::into));
        self
    }
    pub fn env(mut self, key: impl Into<OsString>, value: impl Into<OsString>) -> Self {
        self.extra.push((key.into(), Some(value.into())));
        self
    }
    pub fn without_env(mut self, key: impl Into<OsString>) -> Self {
        self.extra.push((key.into(), None));
        self
    }
    pub fn program(&self) -> &Path {
        &self.program
    }
    pub fn cwd(&self) -> &Path {
        &self.cwd
    }

    fn command(&self) -> Command {
        let mut command = Command::new(&self.program);
        command.args(&self.args).current_dir(&self.cwd).env_clear().envs(self.environment.vars());
        for (key, value) in &self.extra {
            match value {
                Some(value) => command.env(key, value),
                None => command.env_remove(key),
            };
        }
        command
    }

    /// Start with all three streams piped.
    pub fn spawn(&self) -> Result<Child> {
        let mut command = self.command();
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        // Reaps the direct child if we never wait. `Tree` ends the rest.
        command.kill_on_drop(true);
        Tree::prepare(&mut command);
        let mut child = command.spawn().map_err(|error| self.explain(error))?;
        let tree = Tree::of(&child)?;
        let missing = || Error::internal("A process started without its pipes.");
        Ok(Child {
            stdin: child.stdin.take(),
            stdout: Some(child.stdout.take().ok_or_else(missing)?),
            stderr: Some(child.stderr.take().ok_or_else(missing)?),
            pid: child.id().unwrap_or_default(),
            tree,
            child,
        })
    }

    fn explain(&self, error: std::io::Error) -> Error {
        let name = self.program.file_name().unwrap_or(OsStr::new("The program")).to_string_lossy();
        let message = if !self.cwd.is_dir() {
            return Error::not_found("The working directory no longer exists.")
                .code("missing-directory")
                .source_error(error);
        } else if error.kind() == std::io::ErrorKind::NotFound {
            return Error::unavailable(format!("{name} is not installed or not on the PATH."))
                .code("missing-program")
                .source_error(error);
        } else {
            format!("{name} could not be started.")
        };
        Error::internal(message).source_error(error)
    }
}

/// A running process and everything it started.
pub struct Child {
    /// Drop it to send end-of-file.
    pub stdin: Option<ChildStdin>,
    pub stdout: Option<ChildStdout>,
    pub stderr: Option<ChildStderr>,
    pid: u32,
    // Declared before `child`: the tree must end while the id is still ours.
    tree: Tree,
    child: tokio::process::Child,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Exit {
    /// `None` when a signal ended it.
    pub code: Option<i32>,
}
impl Exit {
    pub fn success(self) -> bool {
        self.code == Some(0)
    }
}
impl From<ExitStatus> for Exit {
    fn from(status: ExitStatus) -> Self {
        Self { code: status.code() }
    }
}

impl Child {
    pub fn pid(&self) -> u32 {
        self.pid
    }
    /// Cancel-safe.
    pub async fn wait(&mut self) -> Result<Exit> {
        self.child
            .wait()
            .await
            .map(Exit::from)
            .context(Kind::Internal, "A process could not be observed.")
    }
    /// End the whole tree now.
    pub fn kill(&self) {
        self.tree.kill();
    }
    /// Ask it to leave by closing stdin and signalling, then insist.
    pub async fn stop(&mut self, patience: Duration) -> Result<Exit> {
        drop(self.stdin.take());
        self.tree.ask();
        if let Ok(exit) = tokio::time::timeout(patience, self.wait()).await {
            // It left; make sure nothing it started stays behind.
            self.tree.kill();
            return exit;
        }
        self.tree.kill();
        self.wait().await
    }
}

/// The last few kilobytes a process wrote to stderr, for error messages.
///
/// Reading continuously matters more than the text: a full pipe would block
/// the process.
#[derive(Clone, Default)]
pub struct StderrTail(Arc<parking_lot::Mutex<Vec<u8>>>);

impl StderrTail {
    const KEEP: usize = 8 * 1024;

    /// Drain until end of file. Spawn this on the owner's `Life`.
    pub fn drain(&self, mut stderr: ChildStderr) -> impl Future<Output = ()> + Send + 'static {
        let tail = self.0.clone();
        async move {
            let mut chunk = [0u8; 4096];
            while let Ok(read @ 1..) = stderr.read(&mut chunk).await {
                let mut tail = tail.lock();
                tail.extend_from_slice(&chunk[..read]);
                let excess = tail.len().saturating_sub(Self::KEEP);
                tail.drain(..excess);
            }
        }
    }
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock()).trim().to_owned()
    }
}
