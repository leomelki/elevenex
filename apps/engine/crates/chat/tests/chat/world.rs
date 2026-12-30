//! A real database and real sessions, with fakes for what lies outside.

use crate::fake::Fake;
use base::{Bus, Error, Life, Result, SessionId, TaskId};
use bytes::Bytes;
use chat::{
    ChangeSummary, ChangedFile, Changes, ChangesPage, ChangesRead, Chat, Edit, Exchange,
    FileStatus, MediaFile, MediaFiles, TurnChange,
};
use harness::{Harness, ItemId, Later, ToolCall, ToolKind, ToolResult};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde_json::Value;
use session::{Guidance, New, Place, Sessions, Workplace};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use store::Store;

pub const TASK: TaskId = TaskId::from_row(1);
pub const LIMIT: Duration = Duration::from_secs(20);

pub struct World {
    pub dir: tempfile::TempDir,
    pub bus: Bus,
    pub life: Life,
    pub fake: Arc<Fake>,
    pub other: Arc<Fake>,
    pub changes: Arc<Recorded>,
    pub sessions: Sessions,
    pub chat: Chat,
}

#[derive(Default)]
struct Checkout;
impl Workplace for Checkout {
    fn place(&self, _: TaskId) -> Later<'_, Result<Place>> {
        let cwd = PathBuf::from("/checkout");
        Box::pin(async { Ok(Place { cwd, instructions: None, extra_dirs: vec![] }) })
    }
}

/// Changes as a test wants them.
#[derive(Default)]
pub struct Recorded(pub Mutex<FxHashMap<SessionId, Vec<(ItemId, TurnChange)>>>);
impl Recorded {
    pub fn compared(&self, session: SessionId, item: &ItemId, path: &str) {
        let change = TurnChange { unknown: false, summary: edited(path) };
        self.0.lock().entry(session).or_default().push((item.clone(), change));
    }
}
impl Changes for Recorded {
    fn turns(&self, session: SessionId) -> Later<'_, Result<Vec<(ItemId, TurnChange)>>> {
        Box::pin(async move { Ok(self.0.lock().get(&session).cloned().unwrap_or_default()) })
    }
    fn page(
        &self,
        session: SessionId,
        exchange: Exchange,
        read: ChangesRead,
    ) -> Later<'_, Result<ChangesPage>> {
        Box::pin(async move {
            let known = self.0.lock().get(&session).cloned().unwrap_or_default();
            let runs = known.into_iter().filter(|(id, _)| exchange.runs.contains(id));
            let mut files: Vec<_> = runs.flat_map(|(_, change)| change.summary.files).collect();
            if exchange.runs.is_empty() {
                let calls: Vec<_> = exchange.edits.iter().filter_map(Edit::parts).collect();
                files = self.reported(&calls, &exchange.root).unwrap_or_default().files;
            }
            let total = files.len();
            Ok(ChangesPage {
                revision: "a".repeat(64),
                offset: read.offset,
                next_offset: None,
                files: ChangeSummary { files, total, ..ChangeSummary::default() },
                source: read.source,
                content: None,
            })
        })
    }
    fn reported(&self, calls: &[(&ToolCall, &ToolResult)], root: &Path) -> Option<ChangeSummary> {
        let edits = calls.iter().filter(|(call, _)| call.kind == ToolKind::Edit);
        let paths = edits.filter_map(|(call, _)| {
            let path = call.input.value()["file_path"].as_str()?.to_owned();
            let local = Path::new(&path).strip_prefix(root).ok().and_then(Path::to_str);
            Some(local.map_or(path.clone(), str::to_owned))
        });
        let files: Vec<_> = paths.flat_map(|path| edited(&path).files).collect();
        let total = files.len();
        (total > 0).then(|| ChangeSummary { files, total, ..ChangeSummary::default() })
    }
}
pub fn edited(path: &str) -> ChangeSummary {
    let file =
        ChangedFile { added: 2, deleted: 1, path: path.into(), status: FileStatus::Modified };
    ChangeSummary { files: vec![file], total: 1, ..ChangeSummary::default() }
}

struct Pictures;
impl MediaFiles for Pictures {
    fn open(&self, _: SessionId, reference: String) -> Later<'_, Result<MediaFile>> {
        Box::pin(async move {
            let content_type = match reference.rsplit('.').next() {
                Some("png") => "image/png",
                Some("mov") => "video/quicktime",
                _ => return Err(Error::not_found("No such picture.")),
            };
            Ok(MediaFile { content_type, bytes: Bytes::from_static(b"bytes") })
        })
    }
}

impl World {
    pub async fn new() -> Self {
        Self::with(chat::Limits::default()).await
    }

    pub async fn with(limits: chat::Limits) -> Self {
        Self::build(limits, Duration::from_millis(1)).await
    }

    /// `publish` is how often `session` announces streaming.
    pub async fn build(limits: chat::Limits, publish: Duration) -> Self {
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
        let (bus, life) = (Bus::new(), Life::new());
        let (fake, other) = (Fake::new("claude", "Claude Code"), Fake::new("codex", "Codex"));
        let harnesses: Vec<Arc<dyn Harness>> = vec![fake.clone(), other.clone()];
        let workplace: Arc<dyn Workplace> = Arc::new(Checkout);
        let sessions = Sessions::open(session::Options {
            store: store.clone(),
            bus: bus.clone(),
            life: life.clone(),
            harnesses: harnesses.clone(),
            workplace: workplace.clone(),
            observer: None,
            data: dir.path().to_owned(),
            mcp_url: None,
            guidance: Guidance::default(),
            limits: session::Limits { publish, ..Default::default() },
        })
        .await
        .unwrap();
        let changes = Arc::new(Recorded::default());
        let uploads = dir.path().join("uploads");
        let chat = Chat::new(chat::Options {
            sessions: sessions.clone(),
            bus: bus.clone(),
            life: life.clone(),
            harnesses,
            workplace,
            changes: changes.clone(),
            media: Arc::new(Pictures),
            uploads: vec![uploads],
            limits,
        });
        Self { dir, bus, life, fake, other, changes, sessions, chat }
    }

    pub async fn session(&self) -> SessionId {
        let new = New { task: TASK, name: None, harness: None, selection: None, parent: None };
        self.sessions.create(new).await.unwrap().id
    }

    pub async fn command(&self, id: SessionId, action: Value) -> Result<Value> {
        let command = serde_json::from_value(action).unwrap();
        let reply = self.chat.command(TASK, id, command).await?;
        Ok(serde_json::to_value(reply).unwrap())
    }
    /// Queue a prompt without waiting for the agent.
    pub async fn sends(&self, id: SessionId, text: &str) {
        self.sessions.send(id, session::Draft::text(text)).await.unwrap();
    }
    pub async fn open(&self, id: SessionId) -> Value {
        within(self.chat.open(TASK, id, None)).await
    }
    /// Wait until the state says so.
    pub async fn until(&self, id: SessionId, wanted: impl Fn(&Value) -> bool) -> Value {
        let mut viewer = self.chat.watch(TASK, id, None, None).await.unwrap();
        let mut last = Value::Null;
        let found = async {
            loop {
                let update = serde_json::to_value(viewer.next().await.unwrap()).unwrap();
                if let Some(state) = update["page"].get("state") {
                    last = state.clone();
                }
                if wanted(&last) {
                    return last.clone();
                }
            }
        };
        match tokio::time::timeout(LIMIT, found).await {
            Ok(state) => state,
            Err(_) => panic!("never got there"),
        }
    }
    pub async fn idle(&self, id: SessionId) -> Value {
        self.until(id, |state| state["phase"] == "idle").await
    }
}

pub async fn within<T: serde::Serialize>(work: impl Future<Output = Result<T>>) -> Value {
    let done = tokio::time::timeout(LIMIT, work).await.expect("this took too long");
    serde_json::to_value(done.unwrap()).unwrap()
}
