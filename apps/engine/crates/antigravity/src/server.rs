//! The one `agy acp` process behind all conversations.
//!
//! It starts with the first need for it and ends a little after the last.
//! Sharing matters: a process takes about 120 MB, a session in it about 5.

use base::{Error, Flight, Life, Result};
use harness::Command;
use parking_lot::Mutex;
use proc::{Environments, Spec, StderrTail, run};
use rustc_hash::FxHashMap;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::{sync::watch, task::AbortHandle, time::timeout};

use crate::{
    connection::{Connection, Failure, text},
    quota::Quotas,
};

/// Opening a menu and starting a conversation should share one process.
const LINGER: Duration = Duration::from_secs(30);
const START_LIMIT: Duration = Duration::from_secs(30);
const CLEAN_LIMIT: Duration = Duration::from_secs(20);

pub type Commands = Arc<Vec<Command>>;

pub struct Server {
    pub connection: Connection,
    pub quotas: Arc<Quotas>,
    version: (u32, u32, u32),
    /// Sessions opened to look something up. Deleted when the process ends.
    scratch: Arc<Mutex<Vec<String>>>,
    /// What each directory offers, as last announced.
    commands: Mutex<FxHashMap<PathBuf, watch::Sender<Option<Commands>>>>,
}

impl Server {
    /// Forks can be cut at a message. Older versions ignore the request for it
    /// and copy everything, so it must not be sent to them.
    pub fn can_cut(&self) -> bool {
        self.version >= (1, 5, 28)
    }
    pub fn commands(&self, cwd: &Path) -> watch::Receiver<Option<Commands>> {
        let mut commands = self.commands.lock();
        commands.entry(cwd.to_owned()).or_default().subscribe()
    }
    pub fn announce(&self, cwd: &Path, list: &Value) {
        let commands = Arc::new(read_commands(list));
        self.commands.lock().entry(cwd.to_owned()).or_default().send_replace(Some(commands));
    }
    /// Remember to delete this session. The process keeps its files open.
    pub fn discard(&self, session: String) {
        self.connection.leave(&session);
        self.scratch.lock().push(session);
    }
}

fn read_commands(list: &Value) -> Vec<Command> {
    let command = |command: &Value| {
        let name = command["name"].as_str().filter(|name| !name.is_empty())?;
        let hint = command["input"]["hint"].as_str().filter(|hint| !hint.is_empty());
        Some(Command {
            name: name.to_owned(),
            description: text(&command["description"]),
            argument_hint: hint.map(str::to_owned),
            kind: "command",
        })
    };
    list.as_array().into_iter().flatten().filter_map(command).collect()
}

pub struct Servers {
    environments: Environments,
    life: Life,
    quotas: Arc<Quotas>,
    current: Arc<Mutex<Weak<Server>>>,
    starting: Flight<(), Arc<Server>>,
    lingering: Mutex<Option<AbortHandle>>,
}

impl Servers {
    pub fn new(environments: Environments, life: Life) -> Self {
        Self {
            environments,
            life,
            quotas: Arc::default(),
            current: Arc::default(),
            starting: Flight::new(),
            lingering: Mutex::new(None),
        }
    }

    pub async fn brain(&self) -> Result<PathBuf> {
        let home = self.environments.login().await.home();
        let home = home.ok_or_else(|| Error::unavailable("The home folder is unknown."))?;
        Ok(home.join(".gemini").join("antigravity-cli").join("brain"))
    }

    pub async fn get(&self) -> Result<Arc<Server>> {
        let running = |current: &Mutex<Weak<Server>>| {
            current.lock().upgrade().filter(|server| !server.connection.ended())
        };
        let server = match running(&self.current) {
            Some(server) => server,
            None => {
                let (environments, life) = (self.environments.clone(), self.life.clone());
                let (quotas, current) = (self.quotas.clone(), self.current.clone());
                let start = self.starting.run((), || async move {
                    // Another run may have finished since we looked.
                    if let Some(server) = running(&current) {
                        return Ok(server);
                    }
                    let server = Arc::new(start(&environments, &life, quotas).await?);
                    *current.lock() = Arc::downgrade(&server);
                    Ok(server)
                });
                start.await?
            }
        };
        self.linger(server.clone());
        Ok(server)
    }

    fn linger(&self, server: Arc<Server>) {
        let wait = self.life.spawn(async move {
            tokio::time::sleep(LINGER).await;
            drop(server);
        });
        if let Some(earlier) = self.lingering.lock().replace(wait.abort_handle()) {
            earlier.abort();
        }
    }

    /// Start afresh next time, because the person may have signed in since.
    pub fn forget(&self) {
        *self.current.lock() = Weak::new();
        if let Some(waiting) = self.lingering.lock().take() {
            waiting.abort();
        }
    }
}

async fn start(environments: &Environments, life: &Life, quotas: Arc<Quotas>) -> Result<Server> {
    let environment = environments.login().await;
    let program = environment.find("agy").await;
    let program =
        program.ok_or_else(|| Error::unavailable(crate::INSTALL).code("missing-program"))?;
    // Each session names its own directory; this one must merely exist.
    let folder = std::env::temp_dir();
    let spec = Spec::new(program, folder, environment);
    let scratch = Arc::<Mutex<Vec<String>>>::default();
    let errors = StderrTail::default();
    let child = spec.clone().arg("acp").spawn()?;
    let connection = Connection::over(child, life, errors.clone(), {
        let scratch = scratch.clone();
        move || clean(spec, scratch)
    })?;
    let hello = json!({
        "protocolVersion": 1,
        "clientInfo": { "name": "elevenex", "title": "Elevenex", "version": "1" },
        "clientCapabilities": { "elicitation": { "form": {} } },
    });
    let greeted = match timeout(START_LIMIT, connection.request("initialize", hello)).await {
        Ok(Ok(greeted)) => greeted,
        // Versions before 1.5 do not know `acp` and say so on their way out.
        Ok(Err(Failure::Lost(_))) if errors.text().contains("\"acp\"") => return Err(outdated()),
        Ok(Err(failure)) => return Err(failure.into()),
        Err(_) => return Err(Error::timeout("Antigravity did not start in time.")),
    };
    if greeted["protocolVersion"] != 1 {
        return Err(outdated());
    }
    let mut numbers = greeted["agentInfo"]["version"].as_str().unwrap_or_default().split('.');
    let mut number = || numbers.next().and_then(|n| n.parse().ok()).unwrap_or(0);
    let version = (number(), number(), number());
    Ok(Server { connection, quotas, version, scratch, commands: Mutex::default() })
}

pub fn outdated() -> Error {
    let text = "This version of the Antigravity CLI is too old. Run agy update, then try again.";
    Error::unavailable(text).code("outdated-program")
}

/// Delete the throwaway sessions with the CLI's own command, by id.
async fn clean(spec: Spec, scratch: Arc<Mutex<Vec<String>>>) {
    let ids = std::mem::take(&mut *scratch.lock());
    if ids.is_empty() {
        return;
    }
    let spec = spec.args(["conversations", "clean", "--yes"]).args(ids);
    match run(&spec, 1024 * 1024, CLEAN_LIMIT).await {
        Ok(output) if output.exit.success() => {}
        Ok(output) => tracing::debug!(output.stderr, "some Antigravity sessions were left behind"),
        Err(error) => tracing::debug!(?error, "Antigravity sessions were left behind"),
    }
}
