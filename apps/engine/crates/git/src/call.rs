//! One run of `git`.

use crate::{
    failure,
    limit::{Limiter, Priority},
    toolchain::Toolchain,
};
use base::{Error, Result};
use bytes::BytesMut;
use parking_lot::Mutex;
use proc::{Exit, Spec};
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

/// How far a clone or fetch has come.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Progress {
    /// Git's name for the phase, such as `Receiving objects`.
    pub phase: String,
    pub percent: Option<u8>,
}

/// Builds and runs one command. Dropping the future of a running call ends the
/// process tree at once, which is right for reads. Changes run through
/// [`Call::settle`] on a task of their own, so that Git can clean up.
pub(crate) struct Call {
    toolchain: Arc<Toolchain>,
    limiter: Option<(Arc<Limiter>, Priority)>,
    cwd: PathBuf,
    config: Vec<OsString>,
    args: Vec<OsString>,
    env: Vec<(OsString, OsString)>,
    input: Vec<u8>,
    deadline: Duration,
    /// Ends a call that prints nothing for this long. Only for commands that
    /// report progress.
    silence: Option<Duration>,
    cancel: Option<CancellationToken>,
    progress: Option<tokio::sync::watch::Sender<Progress>>,
}

/// How a call ended. Failure is for the caller to interpret.
pub(crate) struct Ended {
    pub exit: Exit,
    /// The last part of stderr.
    pub stderr: String,
    pub stopped: Option<Stopped>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Stopped {
    Deadline,
    Silence,
    Cancelled,
}

const READ_DEADLINE: Duration = Duration::from_secs(120);
/// Time for Git and its helpers to remove their lock and temporary files after
/// a signal. Windows has none, so there it only helps what is nearly done.
const PATIENCE: Duration = Duration::from_secs(if cfg!(windows) { 1 } else { 5 });
const STDERR_KEPT: usize = 16 * 1024;

/// Time even a cancelled read. Keep arguments, ref names and paths out of
/// diagnostics on private servers.
pub(crate) struct ReadTime {
    command: &'static str,
    queued: Instant,
    started: Option<Instant>,
}

impl ReadTime {
    pub fn queued(command: &'static str) -> Self {
        Self { command, queued: Instant::now(), started: None }
    }

    pub fn start(&mut self) {
        self.started = Some(Instant::now());
    }
}

impl Drop for ReadTime {
    fn drop(&mut self) {
        let elapsed = self.queued.elapsed();
        if elapsed >= Duration::from_secs(10) {
            let running = self.started.map_or(Duration::ZERO, |start| start.elapsed());
            tracing::warn!(
                command = self.command,
                queue_ms = elapsed.saturating_sub(running).as_millis() as u64,
                run_ms = running.as_millis() as u64,
                "slow Git read"
            );
        }
    }
}

impl Call {
    /// A read. It takes no optional locks, so it never makes an agent's own
    /// Git command fail on `index.lock`.
    pub fn read(
        toolchain: Arc<Toolchain>,
        limiter: Arc<Limiter>,
        priority: Priority,
        cwd: &Path,
    ) -> Self {
        Self::new(toolchain, cwd, Some((limiter, priority)), READ_DEADLINE)
            .env("GIT_OPTIONAL_LOCKS", "0")
    }

    /// A change. It waits for its repository's lock, not for reads.
    pub fn change(toolchain: Arc<Toolchain>, cwd: &Path, deadline: Duration) -> Self {
        Self::new(toolchain, cwd, None, deadline)
            // Maintenance would outlive the command and be killed half way.
            .config("maintenance.auto=false")
            .config("gc.auto=0")
    }

    fn new(
        toolchain: Arc<Toolchain>,
        cwd: &Path,
        limiter: Option<(Arc<Limiter>, Priority)>,
        deadline: Duration,
    ) -> Self {
        Self {
            toolchain,
            limiter,
            cwd: cwd.to_path_buf(),
            config: Vec::new(),
            args: Vec::new(),
            env: Vec::new(),
            input: Vec::new(),
            deadline,
            silence: None,
            cancel: None,
            progress: None,
        }
    }

    pub fn toolchain(&self) -> &Toolchain {
        &self.toolchain
    }
    /// A setting for this command only.
    pub fn config(mut self, setting: impl Into<OsString>) -> Self {
        self.config.extend(["-c".into(), setting.into()]);
        self
    }
    /// An option of `git` itself, before the command name.
    pub fn global(mut self, option: impl Into<OsString>) -> Self {
        self.config.push(option.into());
        self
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
        self.env.push((key.into(), value.into()));
        self
    }
    pub fn input(mut self, input: impl Into<Vec<u8>>) -> Self {
        self.input = input.into();
        self
    }
    pub fn deadline(mut self, deadline: Duration) -> Self {
        self.deadline = deadline;
        self
    }
    pub fn silence(mut self, limit: Duration) -> Self {
        self.silence = Some(limit);
        self
    }
    pub fn progress(mut self, to: Option<tokio::sync::watch::Sender<Progress>>) -> Self {
        self.progress = to;
        self
    }

    /// For a process that lives longer than one question.
    pub fn into_spec(mut self) -> Spec {
        self.spec()
    }
    fn spec(&mut self) -> Spec {
        let args = self.config.drain(..).chain(self.args.drain(..));
        let mut spec = self.toolchain.spec(&self.cwd).args(args.collect::<Vec<_>>());
        for (key, value) in self.env.drain(..) {
            spec = spec.env(key, value);
        }
        spec
    }

    /// Run, passing stdout to `sink` as it arrives. An error from `sink` ends
    /// the process and is returned.
    pub async fn stream(mut self, mut sink: impl FnMut(&[u8]) -> Result<()>) -> Result<Ended> {
        let mut timing = self.limiter.as_ref().map(|_| {
            let verbs = [
                "status",
                "rev-list",
                "merge-base",
                "diff-tree",
                "update-index",
                "write-tree",
                "ls-files",
                "check-ignore",
                "for-each-ref",
            ];
            let command = verbs
                .into_iter()
                .find(|verb| self.args.first().is_some_and(|arg| arg == *verb))
                .unwrap_or("other");
            ReadTime::queued(command)
        });
        let _permit = match &self.limiter {
            Some((limiter, priority)) => Some(limiter.enter(*priority).await?),
            None => None,
        };
        if let Some(timing) = &mut timing {
            timing.start();
        }
        let mut child = self.spec().spawn()?;
        let missing = || Error::internal("Git started without its pipes.");
        let mut stdin = child.stdin.take().ok_or_else(missing)?;
        let mut stdout = child.stdout.take().ok_or_else(missing)?;
        let mut stderr = child.stderr.take().ok_or_else(missing)?;

        let started = Instant::now();
        let heard = Mutex::new(started);
        let said = Mutex::new(Vec::new());
        let input = std::mem::take(&mut self.input);
        let feed = async move {
            // Git may exit without reading everything. Its exit code says
            // whether that was a problem.
            let _ = stdin.write_all(&input).await;
            let _ = stdin.shutdown().await;
            Ok(())
        };
        let collect = async {
            let mut chunk = vec![0; 64 * 1024];
            loop {
                match stdout.read(&mut chunk).await {
                    Ok(0) => return Ok(()),
                    Ok(read) => sink(&chunk[..read])?,
                    Err(error) => return Err(Error::from(error)),
                }
                *heard.lock() = Instant::now();
            }
        };
        let listen = async {
            let mut chunk = [0; 4096];
            while let Ok(read @ 1..) = stderr.read(&mut chunk).await {
                *heard.lock() = Instant::now();
                if let Some(to) = &self.progress {
                    report(to, &chunk[..read]);
                }
                let mut said = said.lock();
                said.extend_from_slice(&chunk[..read]);
                let excess = said.len().saturating_sub(STDERR_KEPT);
                said.drain(..excess);
            }
            Ok(())
        };
        let work = async {
            // A bounded consumer can stop before stdout is drained. Waiting
            // for stderr then leaves Git blocked on a full stdout pipe.
            tokio::try_join!(feed, collect, listen)?;
            child.wait().await
        };
        let ended = tokio::select! {
            biased;
            exit = work => Ok(exit?),
            stopped = self.watch(started, &heard) => Err(stopped),
        };
        let (exit, stopped) = match ended {
            Ok(exit) => (exit, None),
            Err(stopped) => (child.stop(PATIENCE).await?, Some(stopped)),
        };
        let stderr = String::from_utf8_lossy(&said.into_inner()).into_owned();
        Ok(Ended { exit, stderr, stopped })
    }

    /// Resolves when the call has to end early.
    async fn watch(&self, started: Instant, heard: &Mutex<Instant>) -> Stopped {
        let silence = async {
            let Some(limit) = self.silence else { return std::future::pending().await };
            loop {
                let until = *heard.lock() + limit;
                if until <= Instant::now() {
                    return;
                }
                tokio::time::sleep_until(until).await;
            }
        };
        let cancelled = async {
            match &self.cancel {
                Some(cancel) => cancel.cancelled().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            () = cancelled => Stopped::Cancelled,
            () = silence => Stopped::Silence,
            () = tokio::time::sleep_until(started + self.deadline) => Stopped::Deadline,
        }
    }

    /// Run and keep stdout, at most `limit` bytes.
    pub async fn output(self, limit: usize) -> Result<(Ended, Vec<u8>)> {
        let mut kept = Vec::new();
        let ended = self
            .stream(|chunk| {
                if kept.len() + chunk.len() > limit {
                    return Err(Error::too_large("Git returned more than expected.")
                        .code("output-too-large"));
                }
                kept.extend_from_slice(chunk);
                Ok(())
            })
            .await?;
        Ok((ended, kept))
    }

    /// Run, and take anything but success as a failure to do `lead`.
    pub async fn bytes(self, lead: &str) -> Result<Vec<u8>> {
        let (ended, stdout) = self.output(64 * 1024 * 1024).await?;
        ended.check(lead)?;
        Ok(stdout)
    }

    /// [`Call::bytes`] as text without the final line ending.
    pub async fn text(self, lead: &str) -> Result<String> {
        let bytes = self.bytes(lead).await?;
        let text = String::from_utf8_lossy(&bytes);
        Ok(text.strip_suffix('\n').unwrap_or(&text).trim_end_matches('\r').to_owned())
    }

    /// Run and pass on each NUL-terminated record without its NUL.
    pub async fn records(
        self,
        lead: &str,
        mut each: impl FnMut(&[u8]) -> Result<()>,
    ) -> Result<()> {
        let mut pending = BytesMut::new();
        let ended = self
            .stream(|chunk| {
                let mut chunk = chunk;
                while let Some(end) = memchr::memchr(0, chunk) {
                    if pending.is_empty() {
                        each(&chunk[..end])?;
                    } else {
                        pending.extend_from_slice(&chunk[..end]);
                        each(&pending.split())?;
                    }
                    chunk = &chunk[end + 1..];
                }
                pending.extend_from_slice(chunk);
                Ok(())
            })
            .await?;
        ended.check(lead)?;
        if pending.is_empty() {
            Ok(())
        } else {
            Err(Error::internal("Git returned an incomplete list."))
        }
    }

    /// Run a change until it ends or `cancel` fires. Then Git gets a moment to
    /// remove its lock files before it is killed.
    pub async fn settle(mut self, cancel: &CancellationToken) -> Result<(Ended, Vec<u8>)> {
        self.cancel = Some(cancel.clone());
        self.output(16 * 1024 * 1024).await
    }

    pub async fn settle_ok(self, cancel: &CancellationToken, lead: &str) -> Result<Vec<u8>> {
        let (ended, stdout) = self.settle(cancel).await?;
        ended.check(lead)?;
        Ok(stdout)
    }
}

impl Ended {
    pub fn check(&self, lead: &str) -> Result<()> {
        match self.stopped {
            Some(Stopped::Cancelled) => {
                Err(Error::conflict(format!("{lead} It was cancelled.")).code("cancelled"))
            }
            Some(Stopped::Deadline | Stopped::Silence) => {
                Err(Error::timeout(format!("{lead} Git did not finish in time."))
                    .code("git-timeout")
                    .source_error(failure::tail(&self.stderr, 2000)))
            }
            None if self.exit.success() => Ok(()),
            None => Err(failure::explain(lead, &self.stderr)),
        }
    }
}

fn report(to: &tokio::sync::watch::Sender<Progress>, chunk: &[u8]) {
    let text = String::from_utf8_lossy(chunk);
    let last = text.split(['\r', '\n']).rev().find_map(failure::progress);
    if let Some((phase, percent)) = last {
        to.send_if_modified(|now| {
            let changed = now.phase != phase || now.percent != percent;
            if changed {
                *now = Progress { phase: phase.to_owned(), percent };
            }
            changed
        });
    }
}
