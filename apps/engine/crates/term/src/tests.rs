//! Real programs in real terminals, used the way the app and agents do.

mod agents;
mod helper;
mod measure;
mod people;

use crate::*;
use base::{Bus, Feed, Life, SessionId, TaskId, TaskResource, Topic};
use proc::Environments;
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use store::Store;

/// Far longer than anything here takes, even on a busy machine.
const LONG: Duration = Duration::from_secs(20);

struct Desk {
    terminals: Terminals,
    store: Store,
    bus: Bus,
    life: Life,
    dir: tempfile::TempDir,
}

fn task() -> TaskId {
    TaskId::from_row(1)
}
fn actor() -> Actor {
    Actor { task: task(), session: SessionId::from_row(1) }
}
fn runs(program: Program) -> RunRequest {
    RunRequest { request_id: base::uuid(), program, title: None, cwd: None, ask: false }
}
/// A caller that asks for something and leaves before it hears anything.
async fn give_up_on<T>(work: impl Future<Output = T>) {
    let mut work = std::pin::pin!(work);
    std::future::poll_fn(|context| {
        assert!(work.as_mut().poll(context).is_pending());
        std::task::Poll::Ready(())
    })
    .await;
}
async fn soon<T>(what: &str, work: impl Future<Output = T>) -> T {
    tokio::time::timeout(LONG, work).await.unwrap_or_else(|_| panic!("waited for {what}"))
}

impl Desk {
    async fn new() -> Self {
        Self::with_home(true).await
    }
    /// Without a home of its `own`, never start a shell: it would add what the
    /// test types to the history of whoever runs it.
    async fn with_home(own: bool) -> Self {
        let dir = testkit::folder().unwrap();
        let store = Store::open(&dir.path().join("engine.db")).await.unwrap();
        store
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO project (name, created_at, updated_at) VALUES ('p', 0, 0);
                     INSERT INTO repo (project_id, name, path, common_dir, created_at) VALUES (1, 'r', '/r', '/r', 0);
                     INSERT INTO task (repo_id, name, branch, state, setup, position, created_at, updated_at)
                       VALUES (1, 'a', 'a', 'ready', '{}', 0, 0, 0), (1, 'b', 'b', 'ready', '{}', 0, 0, 0);
                     INSERT INTO session (task_id, harness, created_at, updated_at) VALUES (1, 'x', 0, 0), (1, 'x', 0, 0);",
                )?;
                Ok(())
            })
            .await
            .unwrap();
        std::fs::create_dir_all(dir.path().join("work/sub dir")).unwrap();
        let (bus, life) = (Bus::new(), Life::new());
        let mut vars = proc::Environment::current().vars().clone();
        vars.insert(helper::ENABLED.into(), "1".into());
        if own {
            // It has no profiles, so what a shell prints is known.
            let home = dir.path().join("home");
            let roaming = home.join("AppData/Roaming");
            std::fs::create_dir_all(&roaming).unwrap();
            vars.insert("HOME".into(), home.clone().into());
            if cfg!(windows) {
                vars.insert("USERPROFILE".into(), home.into());
                vars.insert("APPDATA".into(), roaming.into());
            }
        }
        let environments = Environments::fixed(proc::Environment::from_vars(vars));
        let terminals = Terminals::open(
            store.clone(),
            bus.clone(),
            &life,
            environments,
            &dir.path().join("data"),
        )
        .await
        .unwrap();
        Self { terminals, store, bus, life, dir }
    }
    fn root(&self) -> PathBuf {
        self.dir.path().join("work")
    }
    /// What a new engine finds when this one dies: its runs, without an end.
    async fn restarted(&self) -> Terminals {
        let environments = Environments::fixed(proc::Environment::current());
        let data = self.dir.path().join("data");
        Terminals::open(self.store.clone(), Bus::new(), &self.life, environments, &data)
            .await
            .unwrap()
    }
    fn events(&self) -> Events {
        Events(self.bus.subscribe())
    }
    async fn open(&self, create: Create) -> TerminalRow {
        self.terminals.create(task(), &self.root(), create).await.unwrap()
    }
    /// Start a command for the agent.
    async fn run(&self, program: Program) -> String {
        self.terminals.run(actor(), &self.root(), runs(program)).await.unwrap()
    }
    /// What the agent sees of it now.
    async fn look(&self, handle: &str) -> Page {
        self.read(handle, Look::Tail, Until::Now).await
    }
    async fn read(&self, handle: &str, look: Look, until: Until) -> Page {
        let request = ReadRequest { look, until, within: LONG, limit: 8000 };
        self.terminals.read(actor(), handle, request).await.unwrap()
    }
    /// The port of the helper that listens, once it is known to be open.
    async fn port_of(&self, id: TerminalId) -> u16 {
        soon("a port", async {
            loop {
                let list = self.terminals.list(task()).await;
                let row = list.terminals.into_iter().find(|row| row.id == id).unwrap();
                // The port may be found before its address was printed.
                if let Some(service) = row.services.iter().find(|at| at.path == "/app") {
                    assert_eq!((row.status, service.protocol), (Status::Serving, Protocol::Http));
                    return service.port;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
    }
    /// Whether nothing listens there any more.
    fn is_free(&self, port: u16) -> bool {
        std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).is_ok()
    }
    async fn id_of(&self, handle: &str) -> TerminalId {
        self.look(handle).await.run.terminal_id.unwrap()
    }
    fn end_of(&self, id: TerminalId) -> u64 {
        self.terminals.find(task(), id).unwrap().state().history.end()
    }
    async fn close(self) {
        self.terminals.shutdown().await;
        assert!(self.life.close(LONG).await);
        self.store.close().await;
    }
}

/// Changes to the list of terminals.
struct Events(Feed);

impl Events {
    async fn next(&mut self) {
        soon("a change of the list", self.0.wait(|topic| topic == Topic::Terminals(task()))).await;
    }
    /// How many there were, until none has come for `quiet`.
    async fn count(&mut self, quiet: Duration) -> usize {
        let mut count = 0;
        while tokio::time::timeout(quiet, self.next()).await.is_ok() {
            count += 1;
        }
        count
    }
}

/// A window with the terminal in it: draws what it is sent, in the same
/// emulation the app uses.
struct Window {
    viewer: Viewer,
    screen: Screen,
    at: u64,
    row: Option<TerminalRow>,
    writable: bool,
    accepted: u64,
    refused: Vec<String>,
    snapshots: usize,
    frames: usize,
    typed: u64,
    prompt: Option<u64>,
}

impl Window {
    async fn on(desk: &Desk, id: TerminalId) -> Self {
        let viewer = desk.terminals.attach(task(), id, None, 0).unwrap();
        let mut window = Self::around(desk, viewer);
        window.until("the row", |window| window.row.is_some()).await;
        window
    }
    /// The connection was lost and made again. What was drawn is still there.
    fn reattach(&mut self, desk: &Desk, id: TerminalId) {
        let generation = self.viewer.generation().to_owned();
        self.viewer = desk.terminals.attach(task(), id, Some(&generation), self.at).unwrap();
        (self.typed, self.accepted, self.writable) = (0, 0, false);
    }
    fn around(desk: &Desk, viewer: Viewer) -> Self {
        Self {
            viewer,
            // As many rows as an agent's terminal keeps, to compare the two.
            screen: Screen::new(Size::default(), 10_000, desk.terminals.0.conpty),
            at: 0,
            row: None,
            writable: false,
            accepted: 0,
            refused: Vec::new(),
            snapshots: 0,
            frames: 0,
            typed: 0,
            prompt: None,
        }
    }

    /// Handle one frame. False when the terminal was closed.
    fn apply(&mut self, frame: Frame) -> bool {
        self.frames += 1;
        assert!(frame.encode().unwrap().len() > 4);
        match frame {
            Frame::Output { at, size, data, prompt, .. } => {
                assert_eq!(at, self.at, "nothing is lost or repeated");
                self.screen.resize(size);
                self.screen.feed(&data);
                self.at += data.len() as u64;
                self.prompt = prompt;
                self.viewer.receive(Message::Drawn { at: self.at }).unwrap();
            }
            Frame::Snapshot { at, size, data } => {
                self.snapshots += 1;
                self.screen.resize(size);
                self.screen.feed(&data);
                self.at = at;
                self.viewer.receive(Message::Drawn { at }).unwrap();
            }
            Frame::Row { row } => self.row = Some(*row),
            Frame::Control { writable } => self.writable = writable,
            Frame::Accepted { sequence } => self.accepted = sequence,
            Frame::Refused { code, .. } => self.refused.push(code),
            Frame::Closed => return false,
        }
        true
    }
    async fn until(&mut self, what: &str, done: impl Fn(&Self) -> bool) {
        let deadline = tokio::time::Instant::now() + LONG;
        while !done(self) {
            match tokio::time::timeout_at(deadline, self.viewer.next()).await {
                Ok(frame) => assert!(self.apply(frame), "closed while waiting for {what}"),
                Err(_) => {
                    panic!("waited for {what}; the screen shows\n{}\n{:#?}", self.text(), self.row)
                }
            }
        }
    }
    async fn until_text(&mut self, text: &str) {
        self.until(text, |window| window.text().contains(text)).await;
    }
    /// All lines, without what is only blank.
    fn text(&self) -> String {
        self.screen.tail(0, 5000, usize::MAX)
    }
    fn row(&self) -> &TerminalRow {
        self.row.as_ref().unwrap()
    }
    fn type_text(&mut self, text: &str) {
        self.typed += 1;
        let input = Message::Input { sequence: self.typed, data: text.into(), binary: false };
        self.viewer.receive(input).unwrap();
    }
}

/// Lets the shell's integration report before anything is typed.
async fn at_prompt(desk: &Desk, create: Create) -> (TerminalRow, Window) {
    let row = desk.open(create).await;
    let mut window = Window::on(desk, row.id).await;
    window
        .until("the prompt", |window| {
            window.row().status == Status::Idle && window.prompt.is_some()
        })
        .await;
    (row, window)
}

fn git_bash() -> Option<Profile> {
    let path = [r"C:\Program Files\Git\bin\bash.exe", "/bin/bash", "/usr/bin/bash"];
    let executable = path.into_iter().find(|path| Path::new(path).is_file())?;
    Some(Profile { executable: executable.into(), ..Profile::default() })
}
