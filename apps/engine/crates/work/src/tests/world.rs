use crate::{
    Changed, Checkout, CheckoutWatcher, Conversations, Hooks, Later, Limits, NewProject, NewTask,
    Options, Source, StartWith, State, Task, Watched, Work,
};
use base::{Bus, Error, Life, RepoId, ResourceKind, Result, SessionId, TaskId, TaskResource};
use git::Git;
use parking_lot::Mutex;
use proc::{Environment, Environments};
use rustc_hash::{FxHashMap, FxHashSet};
use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::Duration,
};
use store::{Store, params};
use tokio::sync::Notify;

/// Places where a test can stop the engine, as a crash there would.
#[derive(Default)]
pub(crate) struct Stops {
    at: Mutex<Option<&'static str>>,
    reached: Notify,
}

impl Stops {
    pub async fn reach(&self, point: &'static str) {
        if *self.at.lock() == Some(point) {
            self.reached.notify_one();
            std::future::pending::<()>().await;
        }
    }
}

pub const SOON: Duration = Duration::from_secs(60);

/// An engine's worth of state in a temporary folder.
pub struct World {
    dir: PathBuf,
    vars: Vec<(String, String)>,
    pub store: Store,
    pub bus: Bus,
    pub life: Life,
    pub limits: Limits,
    pub play: Arc<Play>,
    pub work: Work,
}

/// What runs in the checkouts.
#[derive(Default)]
pub struct Play {
    store: Mutex<Option<Store>>,
    pub running: Mutex<FxHashMap<TaskId, usize>>,
    /// Something begins once this many questions were asked.
    pub begins_after: Mutex<Option<usize>>,
    /// Refuses to stop.
    pub stuck: Mutex<bool>,
    pub stopped: Mutex<FxHashSet<TaskId>>,
    pub busy: Mutex<FxHashSet<SessionId>>,
    /// Something that happens while a task is being stopped.
    pub while_stopping: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    pub watched: Mutex<Vec<(Watched, Changed)>>,
    /// Watches begin once this is free.
    pub watching: tokio::sync::Mutex<()>,
}

impl Play {
    pub fn run(&self, task: TaskId, count: usize) {
        self.running.lock().insert(task, count);
    }
}

pub struct Resource(Arc<Play>);
impl TaskResource for Resource {
    fn kind(&self) -> ResourceKind {
        ResourceKind::Conversations
    }
    fn running(&self, task: TaskId) -> usize {
        let mut begins = self.0.begins_after.lock();
        *begins = match *begins {
            Some(0) => {
                self.0.run(task, 1);
                None
            }
            Some(more) => Some(more - 1),
            None => None,
        };
        self.0.running.lock().get(&task).copied().unwrap_or_default()
    }
    fn stop(&self, task: TaskId) -> Later<'_, Result<()>> {
        Box::pin(async move {
            if let Some(action) = self.0.while_stopping.lock().take() {
                action();
            }
            if *self.0.stuck.lock() {
                return Err(Error::timeout("The test does not stop."));
            }
            self.0.running.lock().remove(&task);
            self.0.stopped.lock().insert(task);
            Ok(())
        })
    }
    fn resume(&self, task: TaskId) {
        self.0.stopped.lock().remove(&task);
    }
}

struct Talk(Arc<Play>);
impl Conversations for Talk {
    /// Like the real one: creates a conversation only if there is none.
    fn settle(&self, task: TaskId) -> Later<'_, Result<()>> {
        Box::pin(async move {
            let store = self.0.store.lock().clone().unwrap();
            store
                .write(move |db| {
                    db.execute(
                        "INSERT INTO session (task_id, harness, created_at, updated_at)
                         SELECT ?1, 'x', 0, 0
                         WHERE NOT EXISTS (SELECT 1 FROM session WHERE task_id = ?1)",
                        [task.get()],
                    )?;
                    Ok(())
                })
                .await
        })
    }
    fn is_idle(&self, session: SessionId) -> bool {
        !self.0.busy.lock().contains(&session)
    }
}

struct Watcher(Arc<Play>);
impl CheckoutWatcher for Watcher {
    fn watch(&self, place: Watched, changed: Changed) -> Later<'_, Result<Box<dyn Send + Sync>>> {
        struct Ended(Arc<Play>, Watched);
        impl Drop for Ended {
            fn drop(&mut self) {
                self.0.watched.lock().retain(|(place, _)| *place != self.1);
            }
        }
        let ended = Ended(self.0.clone(), place.clone());
        self.0.watched.lock().push((place, changed));
        Box::pin(async move {
            let _begin = self.0.watching.lock().await;
            Ok(Box::new(ended) as Box<dyn Send + Sync>)
        })
    }
}

const PREFIX: &str = "work é ";

impl Drop for World {
    /// Windows deletes a folder only once the database in it is closed, and
    /// that happens after this, with the test's runtime.
    fn drop(&mut self) {
        self.life.token().cancel();
        let dir = self.dir.clone();
        std::thread::spawn(move || {
            for wait in [50, 200, 800, 3200] {
                std::thread::sleep(Duration::from_millis(wait));
                if std::fs::remove_dir_all(&dir).is_ok() {
                    return;
                }
            }
        });
    }
}

impl World {
    pub async fn new() -> Self {
        Self::with(Self::limits()).await
    }

    /// Tests that follow a checkout expect that it is watched, even on a busy machine.
    pub fn limits() -> Limits {
        Limits { watch: Duration::from_secs(30), ..Limits::default() }
    }

    pub async fn with(limits: Limits) -> Self {
        let dir = testkit::named(PREFIX).unwrap().keep();
        let global = dir.join("gitconfig");
        let config = "[user]\n\tname = Test Person\n\temail = test@example.com\n[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n[protocol \"file\"]\n\tallow = always\n[commit]\n\tgpgsign = false\n";
        std::fs::write(&global, config).unwrap();
        let text = |path: &Path| path.to_str().unwrap().to_owned();
        let vars = vec![
            ("GIT_CONFIG_GLOBAL".to_owned(), text(&global)),
            ("GIT_CONFIG_NOSYSTEM".to_owned(), "1".to_owned()),
            ("HOME".to_owned(), text(&dir)),
        ];
        let store = Store::open(&dir.join("data/engine.db")).await.unwrap();
        let (bus, life, play) = (Bus::new(), Life::new(), Arc::<Play>::default());
        *play.store.lock() = Some(store.clone());
        let work = engine(&dir, &vars, &store, &bus, &life, limits);
        let world = Self { dir, vars, store, bus, life, limits, play, work };
        world.start();
        world
    }

    fn start(&self) {
        self.work.start(Hooks {
            resources: vec![Arc::new(Resource(self.play.clone()))],
            conversations: Arc::new(Talk(self.play.clone())),
            watcher: Some(Arc::new(Watcher(self.play.clone()))),
        });
    }

    /// Stop at a point, wait until it is reached, and lose everything in
    /// memory. What the disk and the database say is all there is afterwards.
    pub fn stop_at(&self, point: &'static str) {
        *self.work.0.stops.at.lock() = Some(point);
    }
    pub async fn reached(&self) {
        let reached = self.work.0.stops.reached.notified();
        tokio::time::timeout(SOON, reached).await.expect("the point was not reached");
    }
    /// End the engine wherever it is.
    pub async fn die(&mut self) {
        assert!(self.life.close(SOON).await);
        self.store.close().await;
        let path = self.dir.join("data/engine.db");
        self.store = Store::open(&path).await.unwrap();
        self.life = Life::new();
        self.bus = Bus::new();
        self.play = Arc::default();
        *self.play.store.lock() = Some(self.store.clone());
        self.work = engine(&self.dir, &self.vars, &self.store, &self.bus, &self.life, self.limits);
    }
    pub fn start_again(&self) {
        self.start();
    }
    pub async fn restart(&mut self) {
        self.die().await;
        self.start();
    }

    pub fn path(&self, name: &str) -> PathBuf {
        git::canonical(&self.dir).unwrap().join(name)
    }

    fn command(&self, cwd: &Path, args: &[&str]) -> std::process::Output {
        let mut command = Command::new("git");
        command.args(args).current_dir(cwd).envs(self.vars.iter().map(|(k, v)| (k, v)));
        command.output().unwrap()
    }
    /// Run Git as the person would. Panics if it fails.
    pub fn git(&self, cwd: &Path, args: &[&str]) -> String {
        let output = self.command(cwd, args);
        let said = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "git {args:?} failed: {said}");
        String::from_utf8_lossy(&output.stdout).trim_end().to_owned()
    }
    pub fn commit(&self, root: &Path, file: &str) -> String {
        write(root, file, file);
        self.git(root, &["add", "--all"]);
        self.git(root, &["commit", "--quiet", "-m", file]);
        self.git(root, &["rev-parse", "HEAD"])
    }

    /// A repository with a few files on `main`, without a remote.
    pub fn folder(&self, name: &str) -> PathBuf {
        let root = self.path(name);
        std::fs::create_dir_all(&root).unwrap();
        self.git(&root, &["init", "--quiet"]);
        for file in ["a.txt", "b.txt", "dir/c.txt"] {
            write(&root, file, "one\ntwo\n");
        }
        self.commit(&root, "first.txt");
        root
    }
    /// A repository linked to a project.
    pub async fn repo(&self) -> (RepoId, PathBuf) {
        let root = self.folder("repo");
        (self.link("project", &root).await, root)
    }
    /// The same with a remote, whose own folder is the third value.
    pub async fn cloned(&self) -> (RepoId, PathBuf, PathBuf) {
        let seed = self.folder("seed");
        let (origin, root) = (self.path("origin.git"), self.path("repo"));
        let (here, text) = (self.path(""), |path: &Path| path.to_str().unwrap().to_owned());
        self.git(&here, &["clone", "--quiet", "--bare", &text(&seed), &text(&origin)]);
        self.git(&here, &["clone", "--quiet", &text(&origin), &text(&root)]);
        self.git(&seed, &["remote", "add", "origin", &text(&origin)]);
        (self.link("project", &root).await, root, seed)
    }
    pub async fn link(&self, project: &str, root: &Path) -> RepoId {
        let source = Source { path: root.to_str().unwrap().to_owned(), ..Source::default() };
        let new = NewProject {
            name: project.to_owned(),
            appearance: crate::Appearance::default(),
            sources: vec![source],
        };
        self.work.create_project(new).await.unwrap().repositories.items[0].id
    }

    /// A task on a new branch named after it, ready.
    pub async fn task(&self, repo: RepoId, name: &str) -> Task {
        let task = self.work.create_task(new_task(repo, name)).await.unwrap();
        self.ready(task.id).await
    }
    pub async fn on(&self, repo: RepoId, name: &str, start: StartWith) -> Task {
        let task = self.work.create_task(NewTask { start, ..new_task(repo, name) }).await.unwrap();
        self.settled(task.id).await
    }
    pub async fn settled(&self, id: TaskId) -> Task {
        let task = self.work.settled(id, SOON).await.unwrap();
        assert!(!matches!(task.state, State::Preparing | State::Finishing), "{task:?}");
        task
    }
    pub async fn ready(&self, id: TaskId) -> Task {
        let task = self.settled(id).await;
        assert_eq!(task.state, State::Ready, "{task:?}");
        task
    }
    pub async fn failed(&self, id: TaskId) -> crate::SetupIssue {
        let task = self.settled(id).await;
        assert_eq!(task.state, State::Failed, "{task:?}");
        task.setup_issue.expect("a failed task says why")
    }
    pub async fn finish(&self, id: TaskId) -> Task {
        self.work.finish_task(id, crate::Consent::default()).await.unwrap();
        let task = self.settled(id).await;
        assert_eq!(task.state, State::Finished, "{task:?}");
        task
    }
    pub async fn place(&self, id: TaskId) -> Checkout {
        self.work.checkout(id).await.unwrap()
    }
    pub async fn root(&self, id: TaskId) -> PathBuf {
        self.place(id).await.path
    }

    pub fn branch(&self, root: &Path) -> String {
        self.git(root, &["branch", "--show-current"])
    }
    /// Folders Git knows as worktrees, besides the repository's own.
    pub fn worktrees(&self, root: &Path) -> usize {
        self.git(root, &["worktree", "list", "--porcelain"]).matches("worktree ").count() - 1
    }
    pub async fn count(&self, sql: &'static str) -> i64 {
        self.store.read(move |db| Ok(db.query_row(sql, [], |row| row.get(0))?)).await.unwrap()
    }
    pub async fn conversation(&self, task: TaskId) -> SessionId {
        let read = self.store.read(move |db| {
            let sql = "SELECT id FROM session WHERE task_id = ?1 ORDER BY id LIMIT 1";
            Ok(db.query_row(sql, params![task.get()], |row| row.get(0))?)
        });
        SessionId::from_row(read.await.unwrap())
    }
}

fn engine(
    dir: &Path,
    vars: &[(String, String)],
    store: &Store,
    bus: &Bus,
    life: &Life,
    limits: Limits,
) -> Work {
    let inherited = std::env::vars_os().filter(|(key, _)| {
        let key = key.to_string_lossy();
        !vars.iter().any(|(own, _)| own.eq_ignore_ascii_case(&key))
    });
    let ours = vars.iter().map(|(key, value)| (key.into(), value.into()));
    let environment = Environment::from_vars(inherited.chain(ours));
    Work::new(Options {
        store: store.clone(),
        bus: bus.clone(),
        life: life.clone(),
        git: Git::new(Environments::fixed(environment), life.clone()),
        data: dir.join("data"),
        limits,
    })
}

pub fn new_task(repo: RepoId, name: &str) -> NewTask {
    NewTask {
        repo,
        name: name.to_owned(),
        start: StartWith::NewBranch { name: None, base: None },
        request_id: base::uuid(),
        creator: None,
        temporary: false,
        draft: String::new(),
    }
}

pub fn write(root: &Path, name: &str, text: &str) {
    let path = root.join(name);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}
