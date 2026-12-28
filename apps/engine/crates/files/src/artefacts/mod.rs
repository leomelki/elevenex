//! Documents that agents save for the people they work with.
//!
//! Saving takes a snapshot: it stays readable, unchanged, when its source is
//! edited or the checkout is gone. All files of a task, saved ones and drafts,
//! are in one folder of the data directory and go away with the task.

mod address;
mod blobs;
mod chart;
mod draft;
mod html;
mod outline;
mod rows;

pub use address::Address;
pub use chart::{Chart, ChartKind, Point, Series};
pub use draft::{DOCUMENT_STYLE, Draft, Source};
pub use html::{Finding, Issue};

use crate::{
    Digest, Expected, Root, TreePath, content_type, fault::blocking, stage::create_private,
};
use base::{Bus, Error, Millis, Result, SessionId, TaskId, Topic};
use blobs::Blobs;
use bytes::Bytes;
use draft::Snapshot;
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, path::PathBuf, sync::Arc};
use store::Store;

/// Sections a reader can be sent to.
const MOST_PARTS: usize = 24;
const PAGE: usize = 32;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    #[default]
    Html,
    Markdown,
    Text,
    Image,
    Chart,
}

impl Format {
    fn as_str(self) -> &'static str {
        match self {
            Self::Html => "html",
            Self::Markdown => "markdown",
            Self::Text => "text",
            Self::Image => "image",
            Self::Chart => "chart",
        }
    }
    fn parse(text: &str) -> Option<Self> {
        let all = [Self::Html, Self::Markdown, Self::Text, Self::Image, Self::Chart];
        all.into_iter().find(|format| format.as_str() == text)
    }
    /// What the document is called when it stands alone.
    fn file_name(self) -> &'static str {
        match self {
            Self::Html => "index.html",
            Self::Markdown => "document.md",
            Self::Text => "document.txt",
            Self::Image => "picture",
            Self::Chart => "chart.json",
        }
    }
}

/// A place in a document that a link can point at.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Part {
    pub id: String,
    pub label: String,
}

/// One saved revision.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Artefact {
    #[serde(skip)]
    cursor: i64,
    pub task_id: TaskId,
    pub id: String,
    pub revision: u32,
    /// `None` once the conversation was deleted.
    pub session_id: Option<SessionId>,
    pub title: String,
    pub folder: Vec<String>,
    pub entry: bool,
    pub format: Format,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version_label: Option<String>,
    pub parts: Vec<Part>,
    /// The document first, then the other files of a bundle.
    pub files: Vec<SavedFile>,
    pub bytes: u64,
    pub published_at: Millis,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedFile {
    pub path: String,
    pub digest: Digest,
    pub bytes: u64,
}

impl Artefact {
    pub fn address(&self) -> Address {
        let (id, revision) = (self.id.clone(), Some(self.revision));
        Address { task_id: self.task_id, id, revision, page: None, part: None }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub items: Vec<Artefact>,
    /// Ask again with this to continue.
    pub next: Option<i64>,
}

/// One saved file. Its digest never means anything else, so it can be cached
/// forever under it.
#[derive(Clone, Debug)]
pub struct Contents {
    pub bytes: Bytes,
    pub digest: Digest,
    pub content_type: &'static str,
}

/// Part of a document's source, for an agent to read.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Excerpt {
    pub artefact: Artefact,
    /// `None` for a picture.
    pub text: Option<String>,
    /// Ask again with this offset to continue.
    pub next: Option<usize>,
    /// The part that was asked for, if the artefact declares it.
    pub part: Option<Part>,
    /// For a part of an HTML page: whether an element has that id. If not, the
    /// text is the whole page. A script may create the element later.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub part_found: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub point: Option<Point>,
}

/// What saving a draft would do.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub files: usize,
    pub bytes: u64,
    /// Things that will probably not work, from reading the HTML only.
    pub findings: Vec<Finding>,
    pub more_findings: bool,
}

/// A file written into the folder for drafts.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftFile {
    pub directory: PathBuf,
    pub path: TreePath,
    pub digest: Digest,
    pub bytes: usize,
}

/// Saves and serves artefacts. Cheap to clone.
#[derive(Clone)]
pub struct Artefacts(Arc<Inner>);

struct Inner {
    folder: PathBuf,
    store: Store,
    bus: Bus,
    turns: Mutex<FxHashMap<TaskId, Arc<tokio::sync::Mutex<Swept>>>>,
}

/// Whether the task's folder holds nothing but files that are in use. Saving
/// makes it uncertain until it has succeeded.
#[derive(Default)]
struct Swept(bool);

impl Artefacts {
    /// `folder` must be outside every checkout.
    pub fn new(folder: impl Into<PathBuf>, store: Store, bus: Bus) -> Self {
        Self(Arc::new(Inner { folder: folder.into(), store, bus, turns: Mutex::default() }))
    }

    fn blobs(&self, task: TaskId) -> Blobs {
        Blobs::new(self.0.folder.join(task.to_string()).join("saved"))
    }

    /// The task's folder for drafts, created if needed. Its conversations share
    /// it. Agents get the path to work in with their own tools.
    pub async fn drafts(&self, task: TaskId) -> Result<Root> {
        let folder = self.0.folder.join(task.to_string()).join("drafts");
        blocking(move || {
            create_private(&folder)?;
            Root::open_now(&folder)
        })
        .await
    }

    /// Write a draft, for agents that cannot write there themselves. Replacing
    /// a file needs the digest of what is replaced.
    pub async fn write_draft(
        &self,
        task: TaskId,
        session: SessionId,
        path: &str,
        bytes: Bytes,
        replaces: Option<Digest>,
    ) -> Result<DraftFile> {
        if !address::is_bundle_path(path) {
            return Err(Error::invalid(
                "Use a relative path of plain names, such as report/index.html.",
            )
            .code("invalid-path"));
        }
        if bytes.len() > draft::LARGEST_BUNDLE {
            return Err(Error::too_large("A draft file can hold 3 MiB.").code("artefact-too-large"));
        }
        self.0.store.read(move |db| rows::check_author(db, task, session)).await?;
        let root = self.drafts(task).await?;
        let path = TreePath::parse(path)?;
        if let Some(parent) = path.parent() {
            root.create_folder(&parent).await?;
        }
        let size = bytes.len();
        let expected = replaces.map_or(Expected::Nothing, Expected::Digest);
        let saved = root.write(&path, bytes, expected).await?;
        Ok(DraftFile { directory: root.path(), path, digest: saved.digest, bytes: size })
    }

    async fn snapshot(&self, task: TaskId, checkout: &Root, draft: &Draft) -> Result<Snapshot> {
        match (&draft.path, draft.source) {
            (None, _) => draft.snapshot(None).await,
            (Some(_), Source::Checkout) => draft.snapshot(Some(checkout)).await,
            (Some(_), Source::Managed) => draft.snapshot(Some(&self.drafts(task).await?)).await,
        }
    }

    /// Check a draft without saving it.
    pub async fn check(
        &self,
        task: TaskId,
        session: SessionId,
        checkout: &Root,
        draft: &Draft,
    ) -> Result<Check> {
        self.0.store.read(move |db| rows::check_author(db, task, session)).await?;
        let snapshot = self.snapshot(task, checkout, draft).await?;
        let (files, bytes) =
            (snapshot.files.len(), snapshot.files.iter().map(|(_, b)| b.len() as u64).sum());
        if draft.format != Format::Html {
            return Ok(Check { files, bytes, findings: Vec::new(), more_findings: false });
        }
        blocking(move || {
            let names: HashSet<&str> =
                snapshot.files.iter().map(|(path, _)| path.as_str()).collect();
            let pages: Vec<(&str, &str)> = snapshot
                .files
                .iter()
                .filter(|(path, _)| content_type(path) == Some("text/html"))
                .filter_map(|(path, bytes)| Some((path.as_str(), std::str::from_utf8(bytes).ok()?)))
                .collect();
            let (findings, more_findings) = html::inspect(&pages, &names, &snapshot.parts, 30);
            Ok(Check { files, bytes, findings, more_findings })
        })
        .await
    }

    /// Save a draft as the next revision. Repeating a request, or saving what is
    /// already the newest revision, returns that revision.
    pub async fn save(
        &self,
        task: TaskId,
        session: SessionId,
        checkout: &Root,
        draft: Draft,
    ) -> Result<Artefact> {
        // Before reading anything for a caller without access.
        self.0.store.read(move |db| rows::check_author(db, task, session)).await?;
        let Snapshot { files, parts } = self.snapshot(task, checkout, &draft).await?;
        let turn = self.0.turns.lock().entry(task).or_default().clone();
        let mut swept = turn.lock_owned().await;
        let blobs = self.blobs(task);
        if !swept.0 {
            // Goes through the queue of writes, so it sees one whose caller gave up.
            let used = self.0.store.write(move |db| rows::used(db, task)).await?;
            blobs.sweep(used).await?;
        }
        swept.0 = false;
        let digests = blobs.put(files.iter().map(|(_, bytes)| bytes.clone()).collect()).await?;
        let files: Vec<SavedFile> = files
            .into_iter()
            .zip(digests)
            .map(|((path, bytes), digest)| SavedFile { path, digest, bytes: bytes.len() as u64 })
            .collect();
        let Draft { id, title, folder, entry, format, version_label: label, .. } = draft;
        let chosen =
            serde_json::to_vec(&(&id, &title, &folder, entry, format, &label, &parts, &files))?;
        let new = rows::NewRow {
            digest: base::digest_hex([chosen.as_slice()]),
            request_id: draft.request_id,
            expected: draft.expected_revision,
            task,
            session,
            id,
            title,
            folder,
            entry,
            format,
            label,
            parts,
            files,
        };
        let (artefact, added) = self.0.store.write(move |db| rows::insert(db, &new)).await?;
        swept.0 = true;
        if added {
            self.0.bus.publish(Topic::Artefacts(task));
        }
        Ok(artefact)
    }

    /// The newest revision of every artefact, the most recently saved first.
    pub async fn list(&self, task: TaskId, after: Option<i64>) -> Result<Page> {
        let items = self.0.store.read(move |db| rows::list(db, task, after, PAGE + 1)).await?;
        Ok(page(items))
    }

    /// All revisions of one artefact, the newest first.
    pub async fn revisions(&self, task: TaskId, id: &str, after: Option<i64>) -> Result<Page> {
        let id = id.to_owned();
        let find = move |db: &store::Connection| rows::revisions(db, task, &id, after, PAGE + 1);
        Ok(page(self.0.store.read(find).await?))
    }

    /// One revision, the newest if none is named.
    pub async fn find(&self, task: TaskId, id: &str, revision: Option<u32>) -> Result<Artefact> {
        let id = id.to_owned();
        let saved = self.0.store.read(move |db| rows::find(db, task, &id, revision)).await?;
        saved.map(|saved| saved.artefact).ok_or_else(|| {
            Error::not_found("This artefact revision does not exist in this task.").code("missing")
        })
    }

    /// A file of a revision, the document itself if no path is given.
    pub async fn contents(&self, artefact: &Artefact, path: Option<&str>) -> Result<Contents> {
        let mut files = artefact.files.iter();
        let file =
            path.map_or_else(|| artefact.files.first(), |path| files.find(|f| f.path == path));
        let file = file.ok_or_else(|| {
            Error::not_found("This file is not part of the saved revision.").code("missing")
        })?;
        let bytes = self.blobs(artefact.task_id).get(file.digest).await?;
        let content_type = match artefact.format {
            Format::Image => crate::kind::picture(&bytes),
            _ => content_type(&file.path),
        };
        let content_type = content_type.unwrap_or("application/octet-stream");
        Ok(Contents { bytes, digest: file.digest, content_type })
    }

    /// The text behind an address, from byte `offset` on.
    pub async fn excerpt(&self, address: &Address, offset: usize) -> Result<Excerpt> {
        const LENGTH: usize = 12_000;
        let artefact = self.find(address.task_id, &address.id, address.revision).await?;
        let part = address.part.as_ref();
        let part = part.and_then(|id| artefact.parts.iter().find(|part| part.id == *id)).cloned();
        let mut excerpt =
            Excerpt { artefact, text: None, next: None, part, part_found: None, point: None };
        if excerpt.artefact.format == Format::Image {
            return Ok(excerpt);
        }
        let contents = self.contents(&excerpt.artefact, address.page.as_deref()).await?;
        let source = String::from_utf8_lossy(&contents.bytes);
        let mut text = &*source;
        if let Some(id) = &address.part {
            match excerpt.artefact.format {
                Format::Html => {
                    let element = html::element(&source, id);
                    excerpt.part_found = Some(element.is_some());
                    text = element.unwrap_or(text);
                }
                Format::Markdown => {
                    let section =
                        outline::outline(&source).into_iter().find(|(part, _)| part.id == *id);
                    text = section.map_or(text, |(_, range)| &source[range]);
                }
                Format::Chart => {
                    let chart: Chart = serde_json::from_str(&source)?;
                    excerpt.point = chart.point(id);
                }
                _ => {}
            }
        }
        let start = text.floor_char_boundary(offset.min(text.len()));
        let end = text.floor_char_boundary((start + LENGTH).min(text.len()));
        excerpt.text = Some(text[start..end].to_owned());
        excerpt.next = (end < text.len()).then_some(end);
        Ok(excerpt)
    }

    /// Delete the files of tasks that no longer exist. Call it after deleting
    /// tasks, and once at start-up in case the engine stopped in between.
    pub async fn collect(&self) -> Result<()> {
        let kept = crate::prune::prune(&self.0.store, &self.0.folder, "task").await?;
        self.0.turns.lock().retain(|task, _| kept.contains(&task.get()));
        Ok(())
    }
}

fn page(mut items: Vec<Artefact>) -> Page {
    let more = items.len() > PAGE;
    items.truncate(PAGE);
    let next = items.last().filter(|_| more).map(|last| last.cursor);
    Page { items, next }
}

/// One line of text that is not blank.
fn is_label(text: &str, most: usize) -> bool {
    !text.trim().is_empty()
        && base::utf16_len(text) <= most
        && !text.chars().any(|c| c < ' ' || c == '\u{7f}')
}
