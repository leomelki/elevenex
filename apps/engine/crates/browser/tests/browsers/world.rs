//! An engine that knows only which tasks and conversations are open.

use base::{Bus, Error, Life, Result, SessionId, TaskId, Topic};
use browser::{Browsers, Later, Limits, Options, Program};
use parking_lot::Mutex;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio_util::sync::DropGuard;

pub const TASK: TaskId = TaskId::from_row(7);
pub const ME: SessionId = SessionId::from_row(1);
pub const OTHER: SessionId = SessionId::from_row(2);
pub const SECOND: Duration = Duration::from_secs(1);

#[derive(Default)]
pub struct Known {
    pub sessions: Mutex<HashMap<SessionId, TaskId>>,
    pub closed: Mutex<Vec<TaskId>>,
    pub missing: Mutex<Vec<TaskId>>,
    pub ports: Mutex<Vec<u16>>,
}

impl browser::World for Known {
    fn task_of(&self, session: SessionId) -> Later<'_, Result<TaskId>> {
        let task = self.sessions.lock().get(&session).copied();
        Box::pin(async move {
            let task = task.ok_or_else(|| Error::not_found("No such conversation."))?;
            self.is_open(task).await.map(|()| task)
        })
    }
    fn is_open(&self, task: TaskId) -> Later<'_, Result<()>> {
        let closed = self.closed.lock().contains(&task);
        let missing = self.missing.lock().contains(&task);
        Box::pin(async move {
            if missing {
                return Err(Error::not_found("No such task."));
            }
            if closed { Err(Error::conflict("This task is closed.")) } else { Ok(()) }
        })
    }
    fn ports(&self, _: TaskId) -> Later<'_, Vec<u16>> {
        let ports = self.ports.lock().clone();
        Box::pin(async move { ports })
    }
}

pub struct World {
    pub browsers: Browsers,
    pub known: Arc<Known>,
    pub bus: Bus,
    _life: DropGuard,
    pub folder: tempfile::TempDir,
}

pub fn beside(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join(name)
}

impl World {
    pub fn new() -> Self {
        Self::with(Some(beside("tests/browsers/scripted-host.cjs")), |_| {})
    }
    /// With the program that is delivered, and the browser of this machine.
    pub fn real() -> Self {
        let script = beside("../../../browser-host/dist/main.cjs");
        assert!(script.is_file(), "run `node build.mjs` in apps/browser-host first");
        Self::with(Some(script), |_| {})
    }
    pub fn with(script: Option<PathBuf>, change: impl FnOnce(&mut Options)) -> Self {
        let folder = testkit::folder().unwrap();
        let known = Arc::new(Known::default());
        known.sessions.lock().extend([(ME, TASK), (OTHER, TASK)]);
        let (life, bus) = (Life::new(), Bus::new());
        let mut options = Options {
            life: life.clone(),
            bus: bus.clone(),
            environments: proc::Environments::fixed(proc::Environment::current()),
            world: known.clone(),
            data: folder.path().join("browser"),
            program: script.map(|script| Program {
                script,
                node: None,
                ffmpeg: None,
                source: None,
                runtime: None,
                helper: None,
            }),
            own_ports: vec![4999],
            limits: Limits::default(),
        };
        change(&mut options);
        Self { browsers: Browsers::new(options), known, bus, _life: life.end_on_drop(), folder }
    }

    pub async fn run(&self, code: &str) -> Result<browser::Outcome> {
        self.browsers.run(ME, code, 5 * SECOND).await
    }
    /// What the scripted host wrote down, across all its runs.
    pub fn journal(&self) -> String {
        std::fs::read_to_string(self.folder.path().join("browser/journal")).unwrap_or_default()
    }
    pub fn close_task(&self) {
        self.known.closed.lock().push(TASK);
        self.bus.publish(Topic::Task(TASK));
    }
    pub fn serve(&self, ports: &[u16]) {
        *self.known.ports.lock() = ports.to_vec();
        self.bus.publish(Topic::Terminals(TASK));
    }
}

/// Fails rather than hang.
pub async fn soon<T>(what: impl Future<Output = T>) -> T {
    tokio::time::timeout(20 * SECOND, what).await.expect("this takes too long")
}
