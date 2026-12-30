//! Files of a task for the editor, and links in conversations that lead to one.

use crate::{
    app::App,
    glue::{Leads, Parts, Upload, Workspace, absolute},
    web::{Access, Answer, Body, Call, Route},
};
use base::{Context, Error, Kind, Result, TaskId, clip_utf16, digest_hex};
use base64::{Engine, prelude::BASE64_STANDARD};
use bytes::BytesMut;
use files::{
    Digest, Expected, Link, NameQuery, Removal, Root, Staging, Stat, TextQuery, TreePath, Version,
    What,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::sync::Arc;

/// A file of 8 MiB in base64, with room for the rest.
const DOCUMENT: Body = Body::Json(12 << 20);
const FOLDER_PAGE: usize = 200;
const PIECE: u64 = 256 * 1024;

pub fn routes() -> Vec<Route> {
    vec![
        Route::get("/api/code-workspaces/{task}", Access::Native, describe),
        Route::post("/api/code-workspaces/{task}/{name}", Access::Native, operate).takes(DOCUMENT),
    ]
}

/// The number VS Code uses for a file and a folder.
fn number(kind: What) -> Result<u8> {
    match kind {
        What::File => Ok(1),
        What::Folder => Ok(2),
        What::Other => {
            Err(Error::invalid("Only files and folders can be opened.").code("not-a-file"))
        }
    }
}

async fn describe(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Asked {
        /// The task the window belongs to, if it was opened before.
        task_incarnation: Option<String>,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Described {
        task_id: TaskId,
        identity: String,
        storage_identity: String,
        name: String,
        branch: String,
    }
    let Asked { task_incarnation } = call.query()?;
    let workspace = app.editors.workspace(call.task()?, None).await?;
    if task_incarnation.is_some_and(|known| known != workspace.storage) {
        return Err(Error::conflict("This is another task. Open it from the task list.")
            .code("workspace-changed"));
    }
    Answer::json(&Described {
        task_id: workspace.task,
        identity: workspace.identity,
        storage_identity: workspace.storage,
        name: workspace.name,
        branch: workspace.branch,
    })
}

#[derive(Deserialize)]
struct Asked {
    identity: String,
}

async fn operate(app: Arc<App>, call: Call) -> Result<Answer> {
    let Asked { identity } = read_body(&call).await?;
    let at = app.editors.workspace(call.task()?, Some(&identity)).await?;
    let op = call.name()?.to_owned();
    let changes = matches!(&*op, "write" | "mkdir" | "rename" | "delete" | "upload-commit");
    // The checkout stays this task's until the change is made.
    let _hold = changes.then(|| app.work.hold(at.task)).transpose()?;
    let root = &at.editor.root;
    match &*op {
        "stat" => stat(root, call.json()?).await,
        "read" => read(root, call.json()?).await,
        "directory" => directory(root, call.json()?).await,
        "write" => write(root, read_body(&call).await?).await,
        "mkdir" => create_folder(root, call.json()?).await,
        "rename" => rename(root, call.json()?).await,
        "delete" => delete(root, call.json()?).await,
        "filenames" => names(&app, root, call.json()?).await,
        "search" => search(&app, &at, call.json()?).await,
        "search-page" => found(&at, call.json::<Id>()?.id).await,
        "search-cancel" => {
            at.editor.cancel(&call.json::<Id>()?.id);
            Ok(Answer::accepted())
        }
        "changes" => seen(&app, &at, call.json()?).await,
        "link-resolve" => {
            let Place { path } = call.json()?;
            resolved(&app, &Link::follow(root, &path).await?)
        }
        "link-resolve-file" => {
            let Place { path } = call.json()?;
            resolved(&app, &Link::exact(root, &path).await?)
        }
        "link-stat" => stat(&granted(&app, &call)?, call.json()?).await,
        "link-read" => read(&granted(&app, &call)?, call.json()?).await,
        "link-directory" => directory(&granted(&app, &call)?, call.json()?).await,
        "transfer-stat" => transfer_stat(root, call.json()?).await,
        "transfer-read" => transfer_read(root, call.json()?).await,
        "upload-begin" => begin(&app, &at, call.json()?).await,
        "upload-chunk" => add(&at, call.json()?).await,
        "upload-commit" => commit(&at, call.json::<Id>()?.id).await,
        "upload-abort" => {
            at.editor.call_off(&call.json::<Id>()?.id);
            Ok(Answer::accepted())
        }
        _ => Err(Error::not_found("The editor cannot do this.")),
    }
}

/// A whole file takes a while to parse, and others are waiting for the thread.
async fn read_body<T: DeserializeOwned + Send + 'static>(call: &Call) -> Result<T> {
    const LARGE: usize = 256 * 1024;
    if call.body.len() <= LARGE {
        return call.json();
    }
    let body = call.body.clone();
    let parsing = tokio::task::spawn_blocking(move || serde_json::from_slice(&body));
    let parsed = parsing.await.context(Kind::Internal, "The request was not read.")?;
    parsed.map_err(|error| Error::invalid("Invalid request.").source_error(error))
}

#[derive(Deserialize)]
struct Place {
    path: String,
}
impl Place {
    fn parse(&self) -> Result<TreePath> {
        TreePath::parse(&self.path)
    }
}
#[derive(Deserialize)]
struct Id {
    id: String,
}

async fn stat(root: &Root, place: Place) -> Result<Answer> {
    #[derive(Serialize)]
    struct Shown {
        r#type: u8,
        size: u64,
        ctime: i64,
        mtime: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        permissions: Option<u8>,
    }
    let stat = root.stat(&place.parse()?).await?;
    Answer::json(&Shown {
        r#type: number(stat.kind)?,
        size: stat.size,
        ctime: stat.created.0.max(0),
        mtime: stat.modified.0.max(0),
        permissions: stat.readonly.then_some(1),
    })
}

async fn read(root: &Root, place: Place) -> Result<Answer> {
    #[derive(Serialize)]
    struct Read {
        content: String,
        revision: Digest,
    }
    let document = root.read(&place.parse()?).await?;
    let write = move || {
        let content = BASE64_STANDARD.encode(&document.bytes);
        Answer::json(&Read { content, revision: document.digest })
    };
    tokio::task::spawn_blocking(write).await.context(Kind::Internal, "The file was not read.")?
}

async fn directory(root: &Root, place: Folder) -> Result<Answer> {
    #[derive(Serialize)]
    struct Entry {
        name: String,
        r#type: u8,
    }
    #[derive(Serialize)]
    struct Page {
        entries: Vec<Entry>,
        next: Option<String>,
    }
    let after = place.after.filter(|after| !after.is_empty());
    let listing = root.list(&TreePath::parse(&place.path)?, after, FOLDER_PAGE).await?;
    let entries = listing
        .entries
        .into_iter()
        .filter_map(|entry| Some(Entry { r#type: number(entry.kind).ok()?, name: entry.name }));
    Answer::json(&Page { entries: entries.collect(), next: listing.next })
}
#[derive(Deserialize)]
struct Folder {
    path: String,
    after: Option<String>,
}

async fn write(root: &Root, asked: Write) -> Result<Answer> {
    #[derive(Serialize)]
    struct Written {
        revision: Digest,
    }
    let place = TreePath::parse(&asked.path)?;
    let bytes = BASE64_STANDARD
        .decode(asked.content)
        .map_err(|error| Error::invalid("Invalid file contents.").source_error(error))?;
    let expected = asked.revision.map_or(Expected::Nothing, Expected::Digest);
    let saved = root.write(&place, bytes.into(), expected).await?;
    Answer::json(&Written { revision: saved.digest })
}
#[derive(Deserialize)]
struct Write {
    path: String,
    content: String,
    /// `null` for a new file. Leaving it out is a mistake.
    #[serde(deserialize_with = "Option::deserialize")]
    revision: Option<Digest>,
}

fn exists() -> Error {
    Error::conflict("Something with this name exists already.").code("target-exists")
}

async fn create_folder(root: &Root, place: Place) -> Result<Answer> {
    if root.create_folder(&place.parse()?).await? { Ok(Answer::accepted()) } else { Err(exists()) }
}

async fn rename(root: &Root, asked: Rename) -> Result<Answer> {
    let (from, to) = (TreePath::parse(&asked.path)?, TreePath::parse(&asked.target)?);
    root.rename(&from, &to).await?;
    Ok(Answer::accepted())
}
#[derive(Deserialize)]
struct Rename {
    path: String,
    target: String,
}

async fn delete(root: &Root, asked: Delete) -> Result<Answer> {
    let place = TreePath::parse(&asked.path)?;
    let removal = match asked.revision {
        Some(revision) => Removal::File(Expected::Digest(revision)),
        // Emptying a folder is a decision of its own.
        None => Removal::EmptyFolder,
    };
    root.remove(&place, removal).await?;
    Ok(Answer::accepted())
}
#[derive(Deserialize)]
struct Delete {
    path: String,
    #[serde(default)]
    revision: Option<Digest>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Where {
    folder: Option<String>,
    #[serde(default)]
    includes: Vec<String>,
    #[serde(default)]
    excludes: Vec<String>,
    use_ignore_files: Option<bool>,
}
impl Where {
    fn folder(&self) -> Result<TreePath> {
        TreePath::parse(self.folder.as_deref().unwrap_or("/"))
    }
}

async fn names(app: &App, root: &Root, asked: FindNames) -> Result<Answer> {
    #[derive(Serialize)]
    struct Found {
        paths: Vec<String>,
        limited: bool,
    }
    let query = NameQuery {
        folder: asked.within.folder()?,
        text: asked.query,
        ignored: asked.within.use_ignore_files == Some(false),
        include: asked.within.includes,
        exclude: asked.within.excludes,
        limit: asked.limit.unwrap_or(200).clamp(1, 200),
    };
    let names = app.search.names(root, query).await?;
    let paths = names.paths.iter().map(absolute).collect();
    Answer::json(&Found { paths, limited: names.more || names.listing })
}
#[derive(Deserialize)]
struct FindNames {
    query: String,
    limit: Option<usize>,
    #[serde(flatten)]
    within: Where,
}

async fn search(app: &App, at: &Workspace, asked: FindText) -> Result<Answer> {
    let query = TextQuery {
        folder: asked.within.folder()?,
        text: asked.query,
        regex: asked.regex,
        case_sensitive: asked.case_sensitive,
        word: asked.word,
        ignored: asked.within.use_ignore_files == Some(false),
        include: asked.within.includes,
        exclude: asked.within.excludes,
        limit: asked.limit.unwrap_or(2000).clamp(1, 2000),
    };
    let id = at.editor.search(&app.search, query).await?;
    found(at, id).await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FindText {
    query: String,
    limit: Option<usize>,
    #[serde(default)]
    regex: bool,
    #[serde(default)]
    case_sensitive: bool,
    #[serde(default)]
    word: bool,
    #[serde(flatten)]
    within: Where,
}

async fn found(at: &Workspace, id: String) -> Result<Answer> {
    #[derive(Serialize)]
    struct Found<R> {
        id: String,
        rows: Vec<R>,
        done: bool,
        limited: bool,
    }
    let (rows, done, limited) = at.editor.found(&id).await?;
    Answer::json(&Found { id, rows, done, limited })
}

async fn seen(app: &App, at: &Workspace, asked: Since) -> Result<Answer> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Seen<'a> {
        sequence: u64,
        reset: bool,
        paths: Vec<String>,
        task_name: &'a str,
        branch: &'a str,
    }
    let seen = app.editors.changes(at, asked.after).await?;
    Answer::json(&Seen {
        sequence: seen.sequence,
        reset: seen.reset,
        paths: seen.paths,
        task_name: clip_utf16(&at.name, 256).text,
        branch: &at.branch,
    })
}
#[derive(Deserialize)]
struct Since {
    after: u64,
}

fn resolved(app: &App, link: &Link) -> Result<Answer> {
    #[derive(Serialize)]
    struct Resolved {
        kind: &'static str,
        r#type: u8,
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        /// What the place is opened with from now on. Known to this run of the
        /// engine only.
        #[serde(skip_serializing_if = "Option::is_none")]
        grant: Option<String>,
        line: u32,
        column: u32,
    }
    let (kind, path, name, grant) = match app.editors.leads(link)? {
        Leads::Inside(path) => ("workspace", path, None, None),
        Leads::Outside { path, name, token } => ("external", path, Some(name), Some(token)),
    };
    let (line, column) = (link.line.unwrap_or(1).max(1), link.column.unwrap_or(1).max(1));
    Answer::json(&Resolved { kind, r#type: number(link.kind)?, path, name, grant, line, column })
}

fn granted(app: &App, call: &Call) -> Result<Root> {
    #[derive(Deserialize)]
    struct Opened {
        grant: String,
    }
    app.editors.granted(&call.json::<Opened>()?.grant)
}

/// The editor holds on to one state of a file of any size with this.
fn mark(version: &Version) -> String {
    digest_hex([version.as_str().as_bytes()])
}

fn moved_on() -> Error {
    Error::conflict("The file has changed. Look at it before you try again.").code("file-conflict")
}

async fn existing(root: &Root, place: &TreePath) -> Result<Option<Stat>> {
    match root.stat(place).await {
        Ok(stat) => Ok(Some(stat)),
        Err(error) if error.has_code("missing") => Ok(None),
        Err(error) => Err(error),
    }
}

async fn transfer_stat(root: &Root, place: Place) -> Result<Answer> {
    #[derive(Serialize)]
    struct Shown {
        exists: bool,
        r#type: u8,
        size: u64,
        revision: Option<String>,
    }
    let shown = match existing(root, &place.parse()?).await? {
        None => Shown { exists: false, r#type: 0, size: 0, revision: None },
        Some(stat) => Shown {
            exists: true,
            r#type: number(stat.kind)?,
            size: stat.size,
            revision: Some(mark(&stat.version)),
        },
    };
    Answer::json(&shown)
}

async fn transfer_read(root: &Root, asked: ReadPart) -> Result<Answer> {
    #[derive(Serialize)]
    struct Part {
        content: String,
        offset: u64,
    }
    let file = root.reader(&TreePath::parse(&asked.path)?).await?;
    if mark(&file.version) != asked.revision || asked.offset > file.size {
        return Err(moved_on());
    }
    let mut bytes = BytesMut::new();
    let mut pieces = file.stream(asked.offset..asked.offset.saturating_add(PIECE));
    while let Some(piece) = pieces.next().await {
        bytes.extend_from_slice(&piece?);
    }
    let offset = asked.offset + bytes.len() as u64;
    Answer::json(&Part { content: BASE64_STANDARD.encode(&bytes), offset })
}
#[derive(Deserialize)]
struct ReadPart {
    path: String,
    offset: u64,
    revision: String,
}

async fn begin(app: &App, at: &Workspace, asked: Begin) -> Result<Answer> {
    #[derive(Serialize)]
    struct Begun {
        id: String,
    }
    let place = TreePath::parse(&asked.path)?;
    let expected = match (existing(&at.editor.root, &place).await?, asked.revision) {
        (None, None) => Expected::Nothing,
        (Some(stat), Some(seen)) if stat.kind == What::File && mark(&stat.version) == seen => {
            Expected::Version(stat.version)
        }
        _ => return Err(moved_on()),
    };
    let (staging, size) = (app.staging.clone(), asked.size);
    let id = app.editors.upload(at, size, |life| Upload {
        place,
        expected,
        parts: Parts::begin(life, size, move |source| async move {
            staging.receive(source, Some(size), Staging::LIMIT).await
        }),
    })?;
    Answer::json(&Begun { id })
}
#[derive(Deserialize)]
struct Begin {
    path: String,
    size: u64,
    #[serde(deserialize_with = "Option::deserialize")]
    revision: Option<String>,
}

async fn add(at: &Workspace, asked: Add) -> Result<Answer> {
    #[derive(Serialize)]
    struct Added {
        offset: u64,
    }
    let bytes = BASE64_STANDARD
        .decode(asked.content)
        .map_err(|error| Error::invalid("Invalid file contents.").source_error(error))?;
    let Upload { place, expected, parts } = at.editor.take(&asked.id)?;
    match parts.add(asked.offset, bytes).await {
        Ok(parts) => {
            let offset = parts.offset();
            at.editor.put_back(&asked.id, Upload { place, expected, parts });
            Answer::json(&Added { offset })
        }
        Err(error) => {
            at.editor.call_off(&asked.id);
            Err(error)
        }
    }
}
#[derive(Deserialize)]
struct Add {
    id: String,
    offset: u64,
    content: String,
}

async fn commit(at: &Workspace, id: String) -> Result<Answer> {
    let upload = at.editor.take(&id);
    at.editor.call_off(&id);
    let Upload { place, expected, parts } = upload?;
    at.editor.root.put(&place, parts.finish().await?, expected).await?;
    Ok(Answer::accepted())
}
