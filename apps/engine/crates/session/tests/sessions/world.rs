//! A real database, a fake agent and a clock the test moves.

use crate::fake::Fake;
use base::{Bus, Error, Life, Result, SessionId, TaskId};
use harness::{Harness, Later};
use parking_lot::Mutex;
use session::{
    Draft, Limits, Live, New, Options, Phase, Place, Receipt, Row, Sessions, Snapshot,
    TurnObserver, Workplace,
};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, mpsc},
    time::Duration,
};
use store::Store;

/// Tasks 1 and 2 have a checkout unless a test takes it away.
#[derive(Default)]
pub struct Checkouts {
    pub missing: Mutex<Option<&'static str>>,
    pub changed: std::sync::atomic::AtomicBool,
    pub drifted: std::sync::atomic::AtomicBool,
}
impl Workplace for Checkouts {
    fn managed_task(
        &self,
        _project: base::ProjectId,
        _repo: Option<base::RepoId>,
        parent: Option<TaskId>,
        _name: String,
        _operation: String,
    ) -> Later<'_, Result<TaskId>> {
        Box::pin(async move { Ok(if parent.is_some() { OTHER_TASK } else { TASK }) })
    }

    fn candidate(&self, _task: TaskId) -> Later<'_, Result<session::inbox::Candidate>> {
        Box::pin(async {
            Ok(session::inbox::Candidate {
                base: "a".repeat(40),
                tree: "b".repeat(40),
                changed: self.changed.load(std::sync::atomic::Ordering::Relaxed),
            })
        })
    }

    fn current_tree(&self, _task: TaskId) -> Later<'_, Result<String>> {
        Box::pin(async {
            let drifted = self.drifted.load(std::sync::atomic::Ordering::Relaxed);
            Ok(if drifted { "c" } else { "b" }.repeat(40))
        })
    }

    fn place(&self, _task: TaskId) -> Later<'_, Result<Place>> {
        Box::pin(async {
            if let Some(why) = *self.missing.lock() {
                return Err(Error::conflict(why).code("no-checkout"));
            }
            Ok(Place {
                cwd: PathBuf::from("/checkout"),
                instructions: Some("Be brief.".into()),
                extra_dirs: vec![],
            })
        })
    }
}

/// While the database works on its own thread the runtime looks idle, and a
/// paused clock would jump to the next timer. This keeps it still, so time
/// passes only when a test says so. After ten real seconds it lets go: then
/// the clock runs away and whatever hangs fails by its timeout.
struct Still(#[expect(dead_code, reason = "dropping it releases the thread")] mpsc::Sender<()>);
impl Still {
    fn new() -> Self {
        let (sender, released) = mpsc::channel();
        tokio::task::spawn_blocking(move || {
            let _ = released.recv_timeout(Duration::from_secs(10));
        });
        Self(sender)
    }
}

pub struct World {
    pub dir: tempfile::TempDir,
    pub store: Store,
    pub bus: Bus,
    pub fake: Arc<Fake>,
    pub other: Arc<Fake>,
    pub places: Arc<Checkouts>,
    pub sessions: Sessions,
    pub limits: Limits,
    #[expect(dead_code, reason = "holds the clock for as long as the test runs")]
    still: Still,
}

pub const TASK: TaskId = TaskId::from_row(1);
pub const OTHER_TASK: TaskId = TaskId::from_row(2);

impl World {
    pub async fn new() -> Self {
        Self::with(Limits::default(), None).await
    }

    pub async fn with(limits: Limits, observer: Option<Arc<dyn TurnObserver>>) -> Self {
        Self::with_harness("fake", limits, observer).await
    }

    pub async fn with_harness(
        harness: &'static str,
        limits: Limits,
        observer: Option<Arc<dyn TurnObserver>>,
    ) -> Self {
        let dir = testkit::folder().unwrap();
        let store = Store::open(&dir.path().join("engine.db")).await.unwrap();
        store
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO project (name, created_at, updated_at) VALUES ('p', 0, 0);
                     INSERT INTO repo (project_id, name, path, common_dir, created_at)
                       VALUES (1, 'r', '/r', '/r/.git', 0);
                     INSERT INTO task (repo_id, name, branch, state, setup, position, created_at, updated_at)
                       VALUES (1, 'one', 'one', 'ready', '{}', 0, 0, 0), (1, 'two', 'two', 'ready', '{}', 1, 0, 0);",
                )?;
                Ok(())
            })
            .await
            .unwrap();
        Self::build(dir, store, Fake::new(harness), Fake::new("other"), limits, observer).await
    }

    async fn build(
        dir: tempfile::TempDir,
        store: Store,
        fake: Arc<Fake>,
        other: Arc<Fake>,
        limits: Limits,
        observer: Option<Arc<dyn TurnObserver>>,
    ) -> Self {
        let (bus, places) = (Bus::new(), Arc::new(Checkouts::default()));
        let still = Still::new();
        let harnesses: Vec<Arc<dyn Harness>> = vec![fake.clone(), other.clone()];
        let sessions = Sessions::open(Options {
            store: store.clone(),
            bus: bus.clone(),
            life: Life::new(),
            harnesses,
            workplace: places.clone(),
            observer,
            data: dir.path().to_owned(),
            mcp_url: Some("http://127.0.0.1:1/mcp".into()),
            guidance: session::Guidance::default(),
            limits: limits.clone(),
        })
        .await
        .unwrap();
        Self { dir, store, bus, fake, other, places, sessions, limits, still }
    }

    /// What the next engine finds if this one stops existing right now.
    pub async fn crash(self) -> Self {
        let next = testkit::folder().unwrap();
        copy(self.dir.path(), next.path());
        let store = Store::open(&next.path().join("engine.db")).await.unwrap();
        let (fake, limits) = (Fake::new(self.fake.info().id), self.limits.clone());
        // Agents keep their files.
        *fake.files.lock() = self.fake.files.lock().clone();
        Self::build(next, store, fake, Fake::new("other"), limits, None).await
    }

    pub async fn session(&self) -> SessionId {
        self.create(New { task: TASK, name: None, harness: None, selection: None, parent: None })
            .await
            .id
    }
    pub async fn create(&self, new: New) -> Row {
        self.sessions.create(new).await.unwrap()
    }
    pub async fn send(&self, id: SessionId, text: &str) -> Receipt {
        self.sessions.send(id, Draft::text(text)).await.unwrap()
    }
    pub async fn state(&self, prompt: &Receipt) -> &'static str {
        self.sessions.receipt(&prompt.id).await.unwrap().unwrap().state.as_str()
    }
    /// Wait for the state a test expects next.
    pub async fn until(&self, id: SessionId, wanted: impl Fn(&Snapshot) -> bool) -> Arc<Snapshot> {
        until(&mut self.sessions.watch(id).await.unwrap(), wanted).await
    }
    pub async fn idle(&self, id: SessionId) -> Arc<Snapshot> {
        self.until(id, |now| now.turn.phase == Phase::Idle && now.sent.is_empty()).await
    }
    pub async fn sql(&self, sql: &'static str) -> String {
        self.store
            .read(move |db| Ok(db.query_row(sql, [], |row| row.get::<_, String>(0))?))
            .await
            .unwrap()
    }
}

pub async fn until(live: &mut Live, wanted: impl Fn(&Snapshot) -> bool) -> Arc<Snapshot> {
    let mut last = None;
    let found = async {
        loop {
            let now = live.snapshot().unwrap();
            if wanted(&now) {
                return now;
            }
            last = Some(now);
            // Streaming is published in steps of the paused clock. If nothing
            // comes, take one.
            let nap = tokio::task::spawn_blocking(|| std::thread::sleep(Duration::from_millis(20)));
            tokio::select! {
                changed = live.changed() => changed.unwrap(),
                _ = nap => tokio::time::advance(Duration::from_millis(30)).await,
            }
        }
    };
    // Real time stands behind this: see `Still`.
    match tokio::time::timeout(Duration::from_secs(3600 * 24 * 365), found).await {
        Ok(found) => found,
        Err(_) => panic!("never got there; last state: {last:#?}"),
    }
}

/// Let everything that can happen without time passing happen.
pub async fn settle() {
    for _ in 0..20 {
        tokio::task::yield_now().await;
        // The database answers from another thread.
        tokio::task::spawn_blocking(|| std::thread::sleep(Duration::from_millis(1))).await.unwrap();
    }
}

pub async fn pass(time: Duration) {
    settle().await;
    tokio::time::advance(time).await;
    settle().await;
}

fn copy(from: &Path, to: &Path) {
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            std::fs::create_dir_all(&target).unwrap();
            copy(&entry.path(), &target);
        } else if !entry.path().to_string_lossy().ends_with("-shm") {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}
