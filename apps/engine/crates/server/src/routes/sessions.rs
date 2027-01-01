//! Conversations as rows of a task. What is said in them is in `chat`.

use super::Paging;
use crate::{
    app::App,
    web::{Access, Answer, Call, Route, Within},
};
use base::{Error, Millis, Result, SessionId, TaskId, clip_utf16};
use harness::Selection;
use serde::{Deserialize, Serialize};
use session::{
    ArchivedBy, Brief, Children, Consent, ListQuery, New, Outline, Row, Status, ThreadTask, View,
};
use std::sync::Arc;
use work::Page;

pub fn routes() -> Vec<Route> {
    let every = Access::Workspace;
    vec![
        Route::get("/api/desktop-workspace/threads", every, threads),
        Route::post("/api/desktop-workspace/sessions", every, create),
        Route::get("/api/desktop-workspace/tasks/{task}/sessions", every, list),
        Route::post("/api/desktop-workspace/tasks/{task}/sessions/{session}/parent", every, nest),
        Route::post(
            "/api/desktop-workspace/tasks/{task}/sessions/{session}/archive",
            every,
            archive,
        )
        .within(Within::Seconds(60)),
        Route::post(
            "/api/desktop-workspace/tasks/{task}/sessions/{session}/restore",
            every,
            restore,
        ),
        Route::post("/api/desktop-workspace/tasks/{task}/sessions/{session}/delete", every, delete),
    ]
}

/// `WorkspaceSession` in `packages/shared`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Shown {
    id: SessionId,
    task_id: TaskId,
    name: String,
    /// What the agent does. Detached commands are counted apart.
    status: &'static str,
    #[serde(skip_serializing_if = "is_zero")]
    command_count: usize,
    provider: String,
    updated_at: Millis,
    #[serde(skip_serializing_if = "Option::is_none")]
    archived_at: Option<Millis>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    can_delete: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_session_id: Option<SessionId>,
    /// Among those with the same parent, smallest first.
    #[serde(skip_serializing_if = "Option::is_none")]
    order: Option<i64>,
    #[serde(skip_serializing_if = "is_zero")]
    child_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    child_summary: Option<Summary>,
    /// Nested conversations that archiving the group would stop. Consent names them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    active_child_agents: Vec<SessionId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    delegated_by: Option<Reference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent_selection: Option<Chosen>,
    #[serde(skip_serializing_if = "Option::is_none")]
    delegation_detail: Option<String>,
}

fn is_zero(count: &usize) -> bool {
    *count == 0
}

#[derive(Serialize)]
struct Summary {
    status: &'static str,
    count: usize,
}

/// `SessionAgentReference`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Reference {
    session_id: SessionId,
    task_id: TaskId,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    selection: Chosen,
}

/// `SessionAgentSelection`.
#[derive(Serialize)]
struct Chosen {
    provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
}

const UNNAMED: &str = "Session";

fn status(status: Status) -> &'static str {
    match status {
        Status::New | Status::Queued => "queued",
        Status::Running => "running",
        Status::Waiting => "attention",
        Status::Failed => "failed",
        Status::Unseen => "review",
        Status::Done => "done",
        Status::Archived => "archived",
    }
}

/// WorkspaceThread uses just the navigation fields of WorkspaceSession.
/// In particular, never include the agent's current text or lists of children.
async fn threads(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Serialize)]
    struct Thread {
        session: Conversation,
        task: ThreadTask,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Conversation {
        id: SessionId,
        task_id: TaskId,
        name: String,
        status: &'static str,
        command_count: usize,
        provider: String,
        updated_at: Millis,
        #[serde(skip_serializing_if = "Option::is_none")]
        archived_at: Option<Millis>,
        #[serde(skip_serializing_if = "Option::is_none")]
        parent_session_id: Option<SessionId>,
        #[serde(skip_serializing_if = "Option::is_none")]
        order: Option<i64>,
    }
    // Match the lookup before form decoding: digits and separators must be literal.
    // The directory's strict ThreadQuery rejects ids in any other combination.
    let query = call.parts.uri.query().unwrap_or_default();
    let ids = query
        .strip_prefix("view=all&ids=")
        .or_else(|| query.strip_prefix("ids=")?.strip_suffix("&view=all"));
    let page = match ids {
        Some(ids) => app.sessions.threads_by_ids(ids).await?,
        None => app.sessions.threads(call.query()?).await?,
    };
    let items = page
        .items
        .into_iter()
        .map(|row| Thread {
            session: Conversation {
                id: row.id,
                task_id: row.task.id,
                name: row.name,
                status: status(row.status),
                command_count: row.commands,
                provider: row.harness,
                updated_at: row.updated_at,
                archived_at: row.archived_at,
                parent_session_id: row.parent,
                order: row.parent.map(|_| row.order),
            },
            task: row.task,
        })
        .collect();
    Answer::json(&Page { items, next_cursor: page.next })
}

fn chosen(provider: String, selection: Selection) -> Chosen {
    Chosen { provider, model: selection.model, effort: selection.effort }
}

/// The most pressing thing that goes on below a conversation.
fn summary(children: &Children) -> Option<Summary> {
    let Children { total, running, waiting, failed, unseen, .. } = *children;
    let rest = total.saturating_sub(running + waiting + failed + unseen);
    [("attention", waiting), ("failed", failed), ("running", running), ("done", rest)]
        .into_iter()
        .find(|(_, count)| *count > 0)
        .map(|(status, count)| Summary { status, count })
}

impl Shown {
    pub fn new(row: Row) -> Self {
        let delegator = row.delegated_by;
        let reference = |by: Brief| Reference {
            session_id: by.id,
            task_id: by.task,
            title: by.name.map(|name| clip_utf16(&name, 300).text.to_owned()),
            selection: chosen(by.harness, by.selection),
        };
        let detail = row.activity.map(|now| clip_utf16(&now.detail, 300).text.to_owned());
        Self {
            id: row.id,
            task_id: row.task,
            name: clip_utf16(row.name.as_deref().unwrap_or(UNNAMED), 160).text.to_owned(),
            status: status(row.status),
            command_count: row.commands,
            updated_at: row.updated_at,
            archived_at: row.archived_at,
            can_delete: row.can_delete,
            parent_session_id: row.parent,
            order: row.parent.map(|_| row.order),
            child_count: row.children.total,
            child_summary: summary(&row.children),
            active_child_agents: row.children.live,
            delegation_detail: detail.filter(|text| delegator.is_some() && !text.is_empty()),
            agent_selection: delegator.as_ref().map(|_| chosen(row.harness.clone(), row.selection)),
            delegated_by: delegator.map(reference),
            provider: row.harness,
        }
    }
}

/// What a sidebar shows of a task's conversations: `WorkspaceTaskSessions` in
/// `packages/shared`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sidebar {
    items: Vec<Shown>,
    /// Where `view=roots` goes on.
    next_cursor: Option<String>,
    /// There are archived ones.
    archived: bool,
}

impl Sidebar {
    /// More are read when somebody asks for them.
    pub const LATEST: usize = 20;

    pub fn new(outline: Outline) -> Self {
        let items = outline.rows.into_iter().map(Shown::new).collect();
        Self { items, next_cursor: outline.next, archived: outline.archived }
    }
}

/// The route's conversation, which has to be one of the route's task.
async fn own(app: &App, call: &Call) -> Result<Row> {
    let row = app.sessions.row(call.session()?).await?;
    if row.task == call.task()? {
        return Ok(row);
    }
    Err(Error::not_found("This conversation is not part of the task.").code("session-gone"))
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Which {
    Roots,
    Children,
    Archived,
}

/// The latest ones, or those before the cursor. Within a page the oldest comes
/// first.
async fn list(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Asked {
        view: Which,
        /// Whose children.
        parent: Option<SessionId>,
    }
    let (Asked { view, parent }, Paging { limit, cursor }) = (call.query()?, call.query()?);
    let view = match (view, parent) {
        (Which::Roots, None) => View::Roots,
        (Which::Archived, None) => View::Archived,
        (Which::Children, Some(parent)) => View::Children(parent),
        _ => return Err(Error::invalid("Invalid list of conversations.")),
    };
    let page = app.sessions.list(ListQuery { task: call.task()?, view, cursor, limit }).await?;
    let items = page.rows.into_iter().rev().map(Shown::new).collect();
    Answer::json(&Page { items, next_cursor: page.next })
}

async fn create(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Create {
        task_id: TaskId,
        name: Option<String>,
    }
    let Create { task_id, name } = call.json()?;
    let new = New { task: task_id, name, harness: None, selection: None, parent: None };
    Answer::json(&Shown::new(app.sessions.create(new).await?))
}

async fn nest(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Nest {
        // Not optional: leaving it out is a mistake, `null` is the top level.
        #[serde(deserialize_with = "Option::deserialize")]
        parent_session_id: Option<SessionId>,
    }
    let Nest { parent_session_id } = call.json()?;
    let id = own(&app, &call).await?.id;
    app.sessions.nest(id, parent_session_id, None).await?;
    Answer::json(&Shown::new(app.sessions.row(id).await?))
}

async fn archive(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Archive {
        confirm_stop: bool,
        #[serde(default)]
        include_children: bool,
        #[serde(default)]
        stop_agents: Vec<SessionId>,
    }
    let Archive { confirm_stop, include_children, stop_agents } = call.json()?;
    let id = own(&app, &call).await?.id;
    let consent =
        Consent { stop: confirm_stop, children: include_children, stop_children: stop_agents };
    app.sessions.archive(id, consent, ArchivedBy::Person).await?;
    Ok(Answer::accepted())
}

async fn restore(app: Arc<App>, call: Call) -> Result<Answer> {
    let id = own(&app, &call).await?.id;
    app.sessions.restore(id).await?;
    Answer::json(&Shown::new(app.sessions.row(id).await?))
}

async fn delete(app: Arc<App>, call: Call) -> Result<Answer> {
    let id = own(&app, &call).await?.id;
    app.sessions.delete(id).await?;
    app.clean_up();
    Ok(Answer::accepted())
}
