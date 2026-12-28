//! Starting the host when it is first needed, and stopping it when it is not.

use crate::{
    delivery::{Source, deliver},
    process::{Listener, Order, Process, Pump},
};
use base::{Context, Error, Kind, Life, Result};
use parking_lot::Mutex;
use proc::{Child, Environments, Spec, StderrTail};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

/// `apps/browser-host` as it was installed on this machine.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Program {
    /// `main.cjs`, with its packages beside it.
    pub script: PathBuf,
    /// A Node.js 22 or newer, or an Electron. `None` looks for `node` where the
    /// user's shell does.
    pub node: Option<PathBuf>,
    /// For viewers on slow connections. The host may have its own.
    pub ffmpeg: Option<PathBuf>,
    /// Where it can be had if it is not here yet.
    pub source: Option<Source>,
}

pub(crate) struct Host {
    pub program: Option<Program>,
    /// Only one host may use this folder.
    pub data: PathBuf,
    pub own_ports: Vec<u16>,
    pub environments: Environments,
    pub listener: Arc<dyn Listener>,
    pub life: Life,
    /// How long it is kept with nothing to do.
    pub idle: Duration,
    pub current: Mutex<Option<Process>>,
    pub starting: tokio::sync::Mutex<()>,
}

const START: Duration = Duration::from_secs(20);
/// It saves tabs and closes Chromium within 4 seconds, or gives up itself.
const PATIENCE: Duration = Duration::from_secs(5);
/// How the host exits on a Node it cannot run on.
const TOO_OLD: i32 = 69;

impl Host {
    /// The one that runs, if it does.
    pub fn running(&self) -> Option<Process> {
        self.current.lock().clone().filter(|process| !process.is_over())
    }

    /// The one that runs, or a new one.
    pub async fn process(&self) -> Result<Process> {
        if let Some(process) = self.running() {
            return Ok(process);
        }
        let _turn = self.starting.lock().await;
        if let Some(process) = self.running() {
            return Ok(process);
        }
        let before = self.current.lock().take();
        if let Some(before) = before {
            before.until_gone().await;
        }
        let process = self.start().await?;
        *self.current.lock() = Some(process.clone());
        Ok(process)
    }

    async fn start(&self) -> Result<Process> {
        if self.life.ended() {
            return Err(Error::unavailable("Elevenex is closing.").code("closing"));
        }
        let program = self.program.as_ref().ok_or_else(not_installed)?;
        let is_here =
            tokio::fs::metadata(&program.script).await.is_ok_and(|script| script.is_file());
        if !is_here && program.source.is_none() {
            return Err(not_installed());
        }
        let environment = self.environments.login().await;
        let node = match &program.node {
            Some(node) => node.clone(),
            None => environment.find("node").await.ok_or_else(no_node)?,
        };
        if let (false, Some(source), Some(folder)) =
            (is_here, &program.source, program.script.parent())
        {
            deliver(source, folder, &environment).await?;
        }
        tokio::fs::create_dir_all(&self.data)
            .await
            .context(Kind::Unavailable, "The browser's folder cannot be used.")?;
        let spec = Spec::new(&node, &self.data, environment)
            .arg(&program.script)
            // Electron is a Node with this, and Node ignores it.
            .env("ELECTRON_RUN_AS_NODE", "1")
            // Meant for the user's own programs. They could make it print pages.
            .without_env("NODE_OPTIONS")
            .without_env("DEBUG")
            .without_env("PWDEBUG");
        let child = spec.spawn().map_err(|error| match error.code_str() {
            Some("missing-program") => no_node().source_error(error),
            _ => error,
        })?;

        let (process, pump) = Process::new();
        process.tell(Order::Start {
            data: &self.data,
            own_ports: &self.own_ports,
            ffmpeg: program.ffmpeg.as_deref(),
        });
        let supervised = supervise(
            child,
            process.clone(),
            pump,
            self.listener.clone(),
            self.life.clone(),
            self.idle,
        );
        self.life.spawn_graceful(supervised);
        tokio::select! {
            () = process.until_ready() => Ok(process),
            exit = process.until_gone() => Err(match exit {
                Some(TOO_OLD) => too_old(&node),
                _ => did_not_start(),
            }),
            () = tokio::time::sleep(START) => {
                // Asked for nothing, it ends by itself.
                Err(did_not_start())
            }
        }
    }
}

fn not_installed() -> Error {
    Error::unavailable("This installation of Elevenex has no browser for agents.")
        .code("no-browser")
}
fn no_node() -> Error {
    Error::unavailable("The browser needs Node.js 22 or newer, and there is none on this machine. Install it from https://nodejs.org, then try again.")
        .code("no-node")
}
fn too_old(node: &Path) -> Error {
    let node = node.display();
    Error::unavailable(format!("The browser needs Node.js 22 or newer. The one at {node} is older. Update it, then try again."))
        .code("no-node")
}
fn did_not_start() -> Error {
    Error::unavailable("The browser could not be started. The engine's log says why.")
        .code("browser-unavailable")
}

/// From the first byte to the last process.
async fn supervise(
    mut child: Child,
    process: Process,
    pump: Pump,
    listener: Arc<dyn Listener>,
    life: Life,
    idle: Duration,
) {
    let errors = StderrTail::default();
    if let Some(stderr) = child.stderr.take() {
        life.spawn_graceful(errors.drain(stderr));
    }
    let served = async {
        match (child.stdin.take(), child.stdout.take()) {
            (Some(stdin), Some(stdout)) => pump.run(stdin, stdout, listener.clone()).await,
            _ => Err(Error::internal("A process started without its pipes.")),
        }
    };
    // Its input ends with `served`, which tells it to finish.
    let failed = tokio::select! {
        served = served => Some(served),
        () = process.until_unused(idle) => None,
        () = life.until_end() => None,
    };
    process.end(&*listener);
    let exit = child.stop(PATIENCE).await;
    if let Some(served) = failed {
        let (stderr, exit) = (errors.text(), exit.as_ref().ok());
        tracing::warn!(?served, ?exit, %stderr, "the browser host ended unexpectedly");
    } else {
        tracing::debug!(?exit, "the browser host has stopped");
    }
    process.mark_gone(exit.ok().and_then(|exit| exit.code));
}
