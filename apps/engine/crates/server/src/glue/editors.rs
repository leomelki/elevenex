//! What the editor has open in a task's checkout.
//!
//! An editor holds an *identity*: which task, in which folder, on which branch.
//! Every operation names it and is refused once any of that is different, so
//! that nothing is saved into a checkout that has become another one. What an
//! editor has going on here ends when it has not asked for anything for a while.

use super::parts::{Parts, interrupted};
use base::{Error, Life, ResourceKind, Result, TaskId, TaskResource, clip_utf16, digest_hex};
use files::{
    Changes, Depth, Expected, Hits, Link, Root, Search, Staged, Target, TreePath, Watches, Watching,
};
use futures_util::StreamExt;
use git::Git;
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use std::{
    collections::{BTreeSet, VecDeque},
    path::Path,
    pin::Pin,
    sync::Arc,
    time::Duration,
};
use tokio::time::Instant;
use work::Work;

/// A visible editor asks for changes every second or two.
const LINGER: Duration = Duration::from_secs(120);
const SEARCHES: usize = 4;
const UPLOADS: usize = 4;
/// Places outside checkouts that a person has followed a link to.
const GRANTS: usize = 64;
/// Changes kept for an editor that is behind.
const EVENTS: usize = 256;
const MOST_PATHS: usize = 128;

#[derive(Clone)]
pub struct Editors(Arc<Inner>);

struct Inner {
    life: Life,
    /// Tells tasks of this machine from those of another with the same number.
    machine: String,
    work: Work,
    git: Git,
    watches: Watches,
    search: Search,
    /// By identity.
    open: Mutex<FxHashMap<String, Open>>,
    grants: Mutex<VecDeque<(String, Root)>>,
}

struct Open {
    task: TaskId,
    editor: Arc<Editor>,
    /// Without another request.
    until: Instant,
}

/// A task's checkout as an editor knows it.
pub struct Workspace {
    pub task: TaskId,
    pub identity: String,
    /// The same for as long as the task exists: what drafts are kept under.
    pub storage: String,
    pub name: String,
    pub branch: String,
    pub editor: Arc<Editor>,
}

/// What runs on behalf of an editor. Everything ends with this value.
pub struct Editor {
    pub root: Root,
    seen: tokio::sync::Mutex<Seen>,
    searches: Mutex<FxHashMap<String, Arc<Searching>>>,
    uploads: Mutex<FxHashMap<String, Option<Upload>>>,
}

#[derive(Default)]
struct Seen {
    watching: Option<Watching>,
    sequence: u64,
    /// Folders in which something changed, by when.
    events: VecDeque<(u64, String)>,
}

pub struct Seeing {
    pub sequence: u64,
    /// Too much to list, or not known: look at everything again.
    pub reset: bool,
    pub paths: Vec<String>,
}

pub struct Searching(tokio::sync::Mutex<Found>);
struct Found {
    hits: Hits,
    /// Already received, not yet passed on.
    rest: VecDeque<Row>,
    done: bool,
}

/// A match as the editor's search shows it.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    path: String,
    line: usize,
    start: usize,
    end: usize,
    text: String,
    text_start: usize,
}

pub struct Upload {
    pub place: TreePath,
    pub expected: Expected,
    pub parts: Parts<Staged>,
}

fn changed() -> Error {
    Error::conflict("The task's workspace has changed. Open the editor again.")
        .code("workspace-changed")
}

impl Editors {
    pub fn new(
        life: &Life,
        machine: &str,
        work: Work,
        git: Git,
        watches: Watches,
        search: Search,
    ) -> Self {
        Self(Arc::new(Inner {
            life: life.clone(),
            machine: machine.to_owned(),
            work,
            git,
            watches,
            search,
            open: Mutex::default(),
            grants: Mutex::default(),
        }))
    }

    /// The task's checkout as it is right now. With `expected`, only if it is
    /// still that one.
    pub async fn workspace(&self, task: TaskId, expected: Option<&str>) -> Result<Workspace> {
        let inner = &self.0;
        let checkout = inner.work.checkout(task).await?;
        let head = inner.git.worktree(&checkout.path).await?.head().await?;
        let branch = head.branch.unwrap_or_default();
        let (id, path) = (task.to_string(), checkout.path.to_string_lossy());
        let start = checkout.start_commit.map(|commit| commit.to_string()).unwrap_or_default();
        let storage = digest_hex(["task", &inner.machine, &id].map(str::as_bytes));
        let parts = ["workspace", &inner.machine, &id, &path, &branch, &start];
        let identity = digest_hex(parts.map(str::as_bytes));
        if expected.is_some_and(|expected| expected != identity) {
            if let Some(expected) = expected {
                inner.open.lock().remove(expected);
            }
            return Err(changed());
        }
        let editor = self.editor(task, &identity, &checkout.path).await?;
        let name = inner.work.task(task).await?.name;
        Ok(Workspace {
            task,
            identity,
            storage,
            name,
            branch: clip_utf16(&branch, 256).text.to_owned(),
            editor,
        })
    }

    async fn editor(&self, task: TaskId, identity: &str, path: &Path) -> Result<Arc<Editor>> {
        let until = Instant::now() + LINGER;
        if let Some(open) = self.0.open.lock().get_mut(identity) {
            open.until = until;
            return Ok(open.editor.clone());
        }
        let root = Root::open(path).await?;
        let mut open = self.0.open.lock();
        let first = open.is_empty();
        let new = || Open { task, editor: Arc::new(Editor::new(root)), until };
        let entry = open.entry(identity.to_owned()).or_insert_with(new);
        entry.until = until;
        let editor = entry.editor.clone();
        drop(open);
        if first {
            self.sweep();
        }
        Ok(editor)
    }

    /// Runs while any editor is open.
    fn sweep(&self) {
        let inner = self.0.clone();
        self.0.life.spawn(async move {
            loop {
                let next = {
                    let mut open = inner.open.lock();
                    let now = Instant::now();
                    open.retain(|_, open| open.until > now);
                    match open.values().map(|open| open.until).min() {
                        Some(next) => next,
                        None => return,
                    }
                };
                tokio::time::sleep_until(next).await;
            }
        });
    }

    pub async fn changes(&self, workspace: &Workspace, after: u64) -> Result<Seeing> {
        workspace.editor.changes(&self.0.watches, after).await
    }

    pub fn upload(
        &self,
        workspace: &Workspace,
        size: u64,
        upload: impl FnOnce(&Life) -> Upload,
    ) -> Result<String> {
        if size > files::Staging::LIMIT {
            return Err(Error::too_large("Send files of at most 2 GB.").code("file-too-large"));
        }
        let mut uploads = workspace.editor.uploads.lock();
        uploads.retain(|_, entry| entry.as_ref().is_none_or(|upload| !upload.parts.is_over()));
        if uploads.len() >= UPLOADS {
            return Err(Error::unavailable("Too many files are being uploaded.").code("busy"));
        }
        let id = base::uuid();
        uploads.insert(id.clone(), Some(upload(&self.0.life)));
        Ok(id)
    }

    /// Remember a place outside the checkout that a person chose to open. The
    /// editor names it by the token and can reach nothing beside it.
    pub fn grant(&self, root: Root) -> String {
        let mut grants = self.0.grants.lock();
        let known = grants.iter().find(|(_, known)| known.path() == root.path());
        if let Some((token, _)) = known {
            return token.clone();
        }
        let token = base::hex_token(32);
        grants.push_back((token.clone(), root));
        if grants.len() > GRANTS {
            grants.pop_front();
        }
        token
    }
    pub fn granted(&self, token: &str) -> Result<Root> {
        let grants = self.0.grants.lock();
        let found = grants.iter().find(|(known, _)| known == token);
        found
            .map(|(_, root)| root.clone())
            .ok_or_else(|| Error::not_found("Open the link again.").code("link-expired"))
    }
}

/// The checkout goes back to its repository when the task is closed. On Windows
/// a watched folder cannot be moved, and an index of it would describe the next
/// task's files.
impl TaskResource for Editors {
    fn kind(&self) -> ResourceKind {
        ResourceKind::Background
    }
    fn running(&self, _: TaskId) -> usize {
        0
    }
    fn stop(&self, task: TaskId) -> Pin<Box<dyn Future<Output = Result<()>> + Send + '_>> {
        Box::pin(async move {
            let theirs: Vec<_> = {
                let mut open = self.0.open.lock();
                open.extract_if(|_, open| open.task == task).collect()
            };
            for (_, Open { editor, .. }) in theirs {
                self.0.search.release(&editor.root);
                self.0.watches.release(&editor.root).await;
            }
            Ok(())
        })
    }
    /// A closed task has no checkout to open, so there was nothing to refuse.
    fn resume(&self, _: TaskId) {}
}

impl Editor {
    fn new(root: Root) -> Self {
        Self {
            root,
            seen: tokio::sync::Mutex::default(),
            searches: Mutex::default(),
            uploads: Mutex::default(),
        }
    }

    /// Folders in which something has changed since `after`. Watching begins
    /// with the first question, so its answer is that anything may have.
    async fn changes(&self, watches: &Watches, after: u64) -> Result<Seeing> {
        let mut seen = self.seen.lock().await;
        let seen = &mut *seen;
        if seen.watching.is_none() {
            seen.watching = Some(watches.watch(&self.root, Depth::Checkout).await?);
            seen.everything();
        }
        let news = seen.watching.as_mut().map(Watching::take);
        match news {
            Some(Ok(None)) => {}
            Some(Ok(Some(Changes::Paths(touched)))) => {
                let folder = |path: &TreePath| path.parent().unwrap_or_default();
                let folders: BTreeSet<_> =
                    touched.iter().map(|touched| absolute(&folder(&touched.path))).collect();
                for folder in folders {
                    seen.sequence += 1;
                    seen.events.push_back((seen.sequence, folder));
                }
            }
            Some(Ok(Some(Changes::Everything))) => seen.everything(),
            Some(Err(_)) | None => {
                // The folder was replaced or released. Watch what is there next time.
                seen.watching = None;
                seen.everything();
            }
        }
        while seen.events.len() > EVENTS {
            seen.events.pop_front();
        }
        let first = seen.events.front().map_or(seen.sequence + 1, |(at, _)| *at);
        let missed = after > seen.sequence || after + 1 < first;
        let new = seen.events.iter().filter(|(at, _)| *at > after);
        let paths: BTreeSet<&String> = new.map(|(_, path)| path).collect();
        let sequence = seen.sequence;
        if missed && sequence > after || after > sequence || paths.len() > MOST_PATHS {
            return Ok(Seeing { sequence, reset: true, paths: vec!["/".into()] });
        }
        Ok(Seeing { sequence, reset: false, paths: paths.into_iter().cloned().collect() })
    }

    pub async fn search(&self, search: &Search, query: files::TextQuery) -> Result<String> {
        {
            // The editor cancels a search it does not want any more. One it
            // forgot must not keep the disk busy.
            let mut open = self.searches.lock();
            if open.len() >= SEARCHES
                && let Some(any) = open.keys().next().cloned()
            {
                open.remove(&any);
            }
        }
        let hits = search.text(&self.root, query).await?;
        let found = Found { hits, rest: VecDeque::new(), done: false };
        let id = base::uuid();
        let searching = Arc::new(Searching(tokio::sync::Mutex::new(found)));
        self.searches.lock().insert(id.clone(), searching);
        Ok(id)
    }

    /// More of what a search has found, and whether that is all.
    pub async fn found(&self, id: &str) -> Result<(Vec<Row>, bool, bool)> {
        let searching = self.searches.lock().get(id).cloned();
        let searching = searching.ok_or_else(|| {
            Error::conflict("The search has ended. Run it again.").code("search-expired")
        })?;
        let mut found = searching.0.lock().await;
        let rows = found.page().await;
        let limited = found.hits.omitted().matches;
        let done = found.done && found.rest.is_empty();
        if done {
            self.searches.lock().remove(id);
        }
        Ok((rows, done, limited))
    }

    pub fn cancel(&self, id: &str) {
        self.searches.lock().remove(id);
    }

    /// Take an upload out to add to it or to finish it.
    pub fn take(&self, id: &str) -> Result<Upload> {
        self.uploads.lock().get_mut(id).and_then(Option::take).ok_or_else(interrupted)
    }
    pub fn put_back(&self, id: &str, upload: Upload) {
        // Unless it was called off meanwhile.
        if let Some(entry) = self.uploads.lock().get_mut(id) {
            *entry = Some(upload);
        }
    }
    pub fn call_off(&self, id: &str) {
        self.uploads.lock().remove(id);
    }
}

impl Seen {
    fn everything(&mut self) {
        // A gap in the numbers, which no question can be up to date across.
        self.sequence += 2;
        self.events.clear();
    }
}

impl Found {
    const ROWS: usize = 100;
    const BYTES: usize = 192 * 1024;
    /// Show what there is rather than wait for a full page.
    const PATIENCE: Duration = Duration::from_millis(80);

    async fn page(&mut self) -> Vec<Row> {
        let until = Instant::now() + Self::PATIENCE;
        while !self.done && self.rest.len() < Self::ROWS {
            match tokio::time::timeout_at(until, self.hits.next()).await {
                Err(_) => break,
                Ok(None) => self.done = true,
                Ok(Some(file)) => {
                    let path = absolute(&file.path);
                    self.rest.extend(file.hits.into_iter().map(|hit| Row {
                        path: path.clone(),
                        line: hit.line,
                        start: hit.start,
                        end: hit.end,
                        text: hit.preview,
                        text_start: hit.preview_start,
                    }));
                }
            }
        }
        let (mut rows, mut bytes) = (Vec::new(), 0);
        while rows.len() < Self::ROWS && bytes < Self::BYTES {
            let Some(row) = self.rest.pop_front() else { break };
            bytes += row.path.len() + row.text.len() + 100;
            rows.push(row);
        }
        rows
    }
}

/// As editors write paths in a workspace.
pub fn absolute(place: &TreePath) -> String {
    format!("/{}", place.as_str())
}

/// Where a link leads, as the editor understands it.
pub enum Leads {
    Inside(String),
    Outside { path: String, name: String, token: String },
}

impl Editors {
    pub fn leads(&self, link: &Link) -> Result<Leads> {
        Ok(match &link.target {
            Target::Inside(place) => Leads::Inside(absolute(place)),
            Target::Outside(root) => {
                let path = root.path();
                let name = path.file_name().ok_or_else(|| {
                    Error::invalid("Link to a file or a folder.").code("invalid-link")
                })?;
                Leads::Outside {
                    name: name.to_string_lossy().into_owned(),
                    path: path.to_string_lossy().into_owned(),
                    token: self.grant(root.clone()),
                }
            }
        })
    }
}
