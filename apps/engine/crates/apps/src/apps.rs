//! All runs of the engine, and what can be done with them.

use crate::{
    journal::{Journal, Now, Record, State},
    launch::{Display, Launch, What},
    output::{KEEP_ENDED, Printed, page},
    problem::Problem,
    run::Run,
    screen::{Screen, Viewer},
    system::Program,
};
use base::{
    Bus, Error, Life, Millis, ResourceKind, Result, SessionId, TaskId, TaskResource, Topic,
};
use bytes::Bytes;
use parking_lot::Mutex;
use proc::Environments;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::Serialize;
use std::{path::PathBuf, pin::Pin, sync::Arc, time::Duration};
use store::Store;

pub type Later<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// What is asked of the engine around it.
pub trait World: Send + Sync + 'static {
    /// Where the task works. An error if nothing may be started there.
    fn checkout(&self, task: TaskId) -> Later<'_, Result<PathBuf>>;
}

pub struct Options {
    pub store: Store,
    pub bus: Bus,
    pub life: Life,
    pub environments: Environments,
    pub world: Arc<dyn World>,
    /// For private folders of runs. Only one engine may use it.
    pub data: PathBuf,
    /// `None` if this installation has no helper.
    pub program: Option<Program>,
}

/// Running at once, for one task and in all.
const PER_TASK: usize = 4;
const IN_ALL: usize = 16;
/// Waiting for the person, for one task.
const ASKING: usize = 8;
/// Longer than the helper and the system need together.
const STOP: Duration = Duration::from_secs(15);
const PICTURE: Duration = Duration::from_secs(10);
const LISTED: u32 = 50;

/// Cheap to clone.
#[derive(Clone)]
pub struct Apps(Arc<Inner>);

pub(crate) struct Inner {
    pub journal: Journal,
    pub bus: Bus,
    pub life: Life,
    pub environments: Environments,
    pub world: Arc<dyn World>,
    pub scratch: PathBuf,
    pub program: Option<Program>,
    pub live: Mutex<Live>,
    /// One at a time looks whether a request is known and adds it.
    admission: tokio::sync::Mutex<()>,
}

#[derive(Default)]
pub(crate) struct Live {
    /// Runs that have not ended.
    pub runs: FxHashMap<String, Arc<Run>>,
    /// Tasks that are being finished, or were.
    closed: FxHashSet<TaskId>,
}

/// What a conversation asks for.
#[derive(Clone, Debug)]
pub struct Asking {
    pub task: TaskId,
    pub session: SessionId,
    /// The same request with the same id starts one app.
    pub request: String,
    pub launch: Launch,
    /// Wait until the person has allowed it.
    pub ask: bool,
}

/// A run as people and agents see it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub id: String,
    pub task_id: TaskId,
    pub session_id: Option<SessionId>,
    pub name: String,
    pub command: Vec<String>,
    /// Relative to the checkout.
    pub folder: Option<String>,
    pub display: Option<Display>,
    pub state: State,
    pub problem: Option<Problem>,
    pub detail: Option<String>,
    pub exit_code: Option<i32>,
    /// Whether it has shown a window yet, while it runs and if that is known.
    pub window: Option<bool>,
    pub created_at: Millis,
    pub ended_at: Option<Millis>,
}

impl Row {
    /// It runs, and shows a window or does not say whether it does.
    pub fn is_up(&self) -> bool {
        self.state == State::Running && self.window != Some(false)
    }
    fn new(run: &Run) -> Self {
        let now = run.now.borrow().clone();
        Self::of(&run.id, run.task, run.session, &run.launch, now, run.created_at)
    }
    fn of(
        id: &str,
        task: TaskId,
        session: Option<SessionId>,
        launch: &Launch,
        now: Now,
        at: Millis,
    ) -> Self {
        Self {
            id: id.to_owned(),
            task_id: task,
            session_id: session,
            name: launch.name.clone(),
            command: launch.command(),
            folder: launch.folder.clone(),
            display: launch.display,
            state: now.state,
            problem: now.problem,
            detail: now.detail,
            exit_code: now.exit_code,
            window: now.window,
            created_at: at,
            ended_at: now.ended_at,
        }
    }
}
impl From<Record> for Row {
    fn from(r: Record) -> Self {
        Self::of(&r.id, r.task, r.session, &r.launch, r.now, r.created_at)
    }
}

fn unknown() -> Error {
    Error::not_found("There is no such app in this task.").code("unknown-app")
}

impl Inner {
    pub(crate) fn tell(&self, task: TaskId) {
        self.bus.publish(Topic::Apps(task));
    }
    fn find(&self, task: TaskId, id: &str) -> Option<Arc<Run>> {
        self.live.lock().runs.get(id).filter(|run| run.task == task).cloned()
    }
    /// May another one start for this task?
    fn has_room(live: &Live, task: TaskId, state: State) -> Result<()> {
        let count =
            |wanted: &dyn Fn(&Run) -> bool| live.runs.values().filter(|run| wanted(run)).count();
        let asking = |run: &Run| run.state() == State::Asking;
        if state == State::Asking {
            if count(&|run| run.task == task && asking(run)) >= ASKING {
                return Err(Error::conflict(
                    "Too many apps of this task wait to be allowed. Decide about them first.",
                )
                .code("too-many-apps"));
            }
        } else if count(&|run| run.task == task && !asking(run)) >= PER_TASK
            || count(&|run| !asking(run)) >= IN_ALL
        {
            return Err(
                Error::conflict("Too many apps are running. Stop one first.").code("too-many-apps")
            );
        }
        Ok(())
    }
}

impl Apps {
    pub async fn open(options: Options) -> Result<Self> {
        let Options { store, bus, life, environments, world, data, program } = options;
        let (journal, asking) = Journal::open(store).await?;
        // Of runs that ended with an earlier engine.
        if let Err(error) = tokio::fs::remove_dir_all(&data).await
            && error.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!(%error, "private folders of earlier apps were kept");
        }
        let runs = asking.into_iter().map(|record| (record.id.clone(), Arc::new(record.into())));
        let live = Mutex::new(Live { runs: runs.collect(), closed: FxHashSet::default() });
        Ok(Self(Arc::new(Inner {
            journal,
            bus,
            life,
            environments,
            world,
            scratch: data,
            program,
            live,
            admission: tokio::sync::Mutex::default(),
        })))
    }

    /// Start an app, or put it before the person. Returns at once; look at the
    /// row to learn how it goes.
    pub async fn start(&self, asking: Asking) -> Result<Row> {
        asking.launch.check()?;
        if !(1..=128).contains(&asking.request.len()) {
            return Err(Error::invalid("The request id must have 1 to 128 characters."));
        }
        let state = if asking.ask { State::Asking } else { State::Starting };
        let record = Record {
            id: base::uuid(),
            task: asking.task,
            session: Some(asking.session),
            request: asking.request,
            digest: asking.launch.digest()?,
            launch: asking.launch,
            now: Now::new(state),
            created_at: Millis::now(),
        };
        self.admit(record).await
    }

    /// Start one that has ended once more, exactly as it was.
    pub async fn again(&self, task: TaskId, id: &str) -> Result<Row> {
        if self.0.find(task, id).is_some() {
            return Err(Error::conflict("This app has not ended yet.").code("still-running"));
        }
        let record = self.0.journal.find(task, id).await?.ok_or_else(unknown)?;
        let request = base::uuid();
        let now = Now::new(State::Starting);
        self.admit(Record { id: base::uuid(), request, now, created_at: Millis::now(), ..record })
            .await
    }

    async fn admit(&self, record: Record) -> Result<Row> {
        let me = self.clone();
        // Whether it runs must not depend on whether anybody waits for it.
        let work = async move { me.admit_now(record).await };
        self.0
            .life
            .spawn_graceful(work)
            .await
            .map_err(|error| Error::internal("The app could not be started.").source_error(error))?
    }

    async fn admit_now(&self, record: Record) -> Result<Row> {
        let inner = &self.0;
        let turn = inner.admission.lock().await;
        if let Some(session) = record.session
            && let Some(known) = inner.journal.by_request(session, &record.request).await?
        {
            if known.digest != record.digest || known.task != record.task {
                return Err(Error::conflict("This request id was used for another app.")
                    .code("request-reused"));
            }
            return self.get(known.task, &known.id).await;
        }
        let run: Arc<Run> = Arc::new(record.clone().into());
        {
            let mut live = inner.live.lock();
            if inner.life.ended() {
                return Err(Error::unavailable("Elevenex is closing.").code("closing"));
            }
            if live.closed.contains(&run.task) {
                return Err(Error::conflict("This task is closed.").code("task-closed"));
            }
            Inner::has_room(&live, run.task, run.state())?;
            live.runs.insert(run.id.clone(), run.clone());
        }
        if let Err(error) = inner.journal.add(&record).await {
            inner.live.lock().runs.remove(&run.id);
            run.now.send_replace(Now::new(State::Failed));
            return Err(error);
        }
        drop(turn);
        if run.state().has_ended() {
            // Its task was closed in between, before there was anything to change.
            let now = run.now.borrow().clone();
            inner.journal.save(&run.id, &now, None).await?;
        }
        let row = Row::new(&run);
        inner.tell(run.task);
        if run.state() == State::Starting {
            inner.life.spawn_graceful(inner.clone().carry(run));
        }
        Ok(row)
    }

    /// The person allows one that asked, or has prepared the machine for it.
    pub fn allow(&self, task: TaskId, id: &str) -> Result<()> {
        let inner = &self.0;
        let run = {
            let live = inner.live.lock();
            let run = live.runs.get(id).filter(|run| run.task == task).ok_or_else(unknown)?;
            if live.closed.contains(&task) {
                return Err(Error::conflict("This task is closed.").code("task-closed"));
            }
            Inner::has_room(&live, task, State::Starting)?;
            if !run.advance(State::Asking, State::Starting) {
                return Err(decided());
            }
            run.clone()
        };
        run.now.send_modify(|now| now.problem = None);
        inner.tell(task);
        inner.life.spawn_graceful(inner.clone().carry(run));
        Ok(())
    }
    pub async fn decline(&self, task: TaskId, id: &str) -> Result<()> {
        let run = self.0.find(task, id).ok_or_else(unknown)?;
        if self.withdraw(&run, State::Declined).await? { Ok(()) } else { Err(decided()) }
    }

    /// End one that only asks. False if it did more than that.
    async fn withdraw(&self, run: &Arc<Run>, to: State) -> Result<bool> {
        if !run.advance(State::Asking, to) {
            return Ok(false);
        }
        run.now.send_modify(|now| {
            now.problem = None;
            now.ended_at = Some(Millis::now());
        });
        let now = run.now.borrow().clone();
        let saved = self.0.journal.save(&run.id, &now, None).await;
        self.0.live.lock().runs.remove(&run.id);
        self.0.tell(run.task);
        saved.map(|()| true)
    }

    /// Returns once nothing of it is left.
    pub async fn stop(&self, task: TaskId, id: &str) -> Result<Row> {
        if let Some(run) = self.0.find(task, id) {
            self.stop_run(&run).await?;
            return Ok(Row::new(&run));
        }
        self.get(task, id).await
    }
    async fn stop_run(&self, run: &Arc<Run>) -> Result<()> {
        if self.withdraw(run, State::Stopped).await? {
            return Ok(());
        }
        run.stop.cancel();
        let mut now = run.now.subscribe();
        let ended = now.wait_for(|now| now.state.has_ended());
        match tokio::time::timeout(STOP, ended).await {
            Ok(_) => Ok(()),
            Err(_) => Err(Error::timeout(format!(
                "{} is still stopping. Try again in a moment.",
                run.launch.name
            ))
            .code("still-stopping")),
        }
    }

    /// How many run, in all tasks. What waits to be allowed does not.
    pub fn live(&self) -> usize {
        let live = self.0.live.lock();
        let runs = live.runs.values().map(|run| run.state());
        runs.filter(|state| matches!(state, State::Starting | State::Running | State::Stopping))
            .count()
    }

    /// Newest first.
    pub async fn list(&self, task: TaskId) -> Result<Vec<Row>> {
        let live: Vec<_> =
            self.0.live.lock().runs.values().filter(|run| run.task == task).cloned().collect();
        let recorded = self.0.journal.recent(task, LISTED).await?;
        let mut rows: Vec<Row> = recorded
            .into_iter()
            .filter(|record| !live.iter().any(|run| run.id == record.id))
            .map(Row::from)
            .collect();
        rows.extend(live.iter().map(|run| Row::new(run)));
        rows.sort_by(|a, b| (b.created_at.0, &b.id).cmp(&(a.created_at.0, &a.id)));
        Ok(rows)
    }
    pub async fn get(&self, task: TaskId, id: &str) -> Result<Row> {
        if let Some(run) = self.0.find(task, id) {
            return Ok(Row::new(&run));
        }
        self.0.journal.find(task, id).await?.map(Row::from).ok_or_else(unknown)
    }
    /// The run once `enough` says so, it has ended, or the time is up.
    pub async fn wait(
        &self,
        task: TaskId,
        id: &str,
        limit: Duration,
        enough: impl Fn(&Row) -> bool + Send,
    ) -> Result<Row> {
        let Some(run) = self.0.find(task, id) else { return self.get(task, id).await };
        let mut now = run.now.subscribe();
        let waiting = async {
            loop {
                let row = Row::new(&run);
                if row.state.has_ended() || enough(&row) || now.changed().await.is_err() {
                    return;
                }
            }
        };
        let _ = tokio::time::timeout(limit, waiting).await;
        Ok(Row::new(&run))
    }

    /// What it printed after `cursor`, or the end of it.
    pub async fn output(
        &self,
        task: TaskId,
        id: &str,
        cursor: Option<u64>,
        limit: usize,
    ) -> Result<Printed> {
        let limit = limit.clamp(1, 256 * 1024);
        if let Some(run) = self.0.find(task, id) {
            return Ok(run.output.read(cursor, limit));
        }
        self.0.journal.find(task, id).await?.ok_or_else(unknown)?;
        let (tail, before) = self.0.journal.tail(id).await?;
        debug_assert!(tail.len() <= KEEP_ENDED);
        Ok(page(&tail, before, cursor, limit))
    }
    /// Returns when it has printed more than up to `cursor`, or has ended.
    pub async fn until_printed(&self, task: TaskId, id: &str, cursor: u64) {
        let Some(run) = self.0.find(task, id) else { return };
        let mut now = run.now.subscribe();
        tokio::select! {
            () = run.output.until_past(cursor) => {}
            _ = now.wait_for(|now| now.state.has_ended()) => {}
        }
    }

    fn screen(&self, task: TaskId, id: &str) -> Result<Arc<Screen>> {
        let screen = self.0.find(task, id).and_then(|run| run.screen.lock().clone());
        screen.ok_or_else(|| Error::conflict("This app is not running.").code("not-running"))
    }
    pub fn view(&self, task: TaskId, id: &str) -> Result<Viewer> {
        self.screen(task, id)?.look()
    }
    /// What it shows now, as a PNG.
    pub async fn picture(&self, task: TaskId, id: &str) -> Result<Bytes> {
        let told = self.screen(task, id)?.still()?;
        match tokio::time::timeout(PICTURE, told).await {
            Ok(Ok(made)) => made,
            Ok(Err(_)) => Err(Error::conflict("The app has ended.").code("not-running")),
            Err(_) => {
                Err(Error::timeout("The app did not show anything in time.").code("no-picture"))
            }
        }
    }

    /// Open what helps with its problem on the machine's own screen.
    pub async fn help(&self, task: TaskId, id: &str) -> Result<()> {
        let nothing = || {
            Error::conflict("There is nothing to open for this. Follow the steps on the machine.")
                .code("no-help")
        };
        let problem = self.get(task, id).await?.problem.ok_or_else(nothing)?;
        let program = self.0.program.as_ref().ok_or_else(nothing)?;
        let environment = self.0.environments.login().await;
        let folder = std::env::temp_dir();
        let opened = program.help(problem, &folder, environment).await?;
        opened.then_some(()).ok_or_else(nothing)
    }

    /// End everything. False if something was still running after `limit`.
    pub async fn close(&self, limit: Duration) -> bool {
        // Runs watch the life of the engine, which ends before this is called or
        // now.
        let running: Vec<_> = {
            let live = self.0.live.lock();
            live.runs.values().filter(|run| run.state() != State::Asking).cloned().collect()
        };
        running.iter().for_each(|run| run.stop.cancel());
        let ended = async {
            for run in &running {
                let _ = run.now.subscribe().wait_for(|now| now.state.has_ended()).await;
            }
        };
        tokio::time::timeout(limit, ended).await.is_ok()
    }
}

fn decided() -> Error {
    Error::conflict("This app is not waiting for a decision.").code("already-decided")
}

impl TaskResource for Apps {
    fn kind(&self) -> ResourceKind {
        ResourceKind::Apps
    }
    fn running(&self, task: TaskId) -> usize {
        let live = self.0.live.lock();
        let runs = |run: &&Arc<Run>| run.task == task && run.state() != State::Asking;
        live.runs.values().filter(runs).count()
    }
    fn stop(&self, task: TaskId) -> Pin<Box<dyn Future<Output = Result<()>> + Send + '_>> {
        Box::pin(async move {
            let runs: Vec<_> = {
                let mut live = self.0.live.lock();
                live.closed.insert(task);
                live.runs.values().filter(|run| run.task == task).cloned().collect()
            };
            // Tell all of them before waiting for the first.
            runs.iter()
                .filter(|run| run.state() != State::Asking)
                .for_each(|run| run.stop.cancel());
            for run in &runs {
                self.stop_run(run).await?;
            }
            Ok(())
        })
    }
    fn resume(&self, task: TaskId) {
        self.0.live.lock().closed.remove(&task);
    }
}

impl What {
    /// How to call the app if nobody gave it a name.
    pub fn name(&self) -> String {
        let name = match self {
            Self::Program(words) => words.join(" "),
            Self::Android(device) => device.clone(),
        };
        base::clip(&name, 100).text.to_owned()
    }
}
