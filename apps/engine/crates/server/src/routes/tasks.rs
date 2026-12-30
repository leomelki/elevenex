use super::{Paging, sessions::Sidebar};
use crate::{
    app::App,
    web::{Access, Answer, Call, Route, Within},
};
use base::{Error, ProjectId, RepoId, Result, SessionId, TaskId};
use serde::{Deserialize, Serialize};
use std::{sync::Arc, time::Duration};
use work::{Consent, NewTask, Page, Recovery, Retry, Stage, StartWith, State, Task, TaskQuery};

/// How long an answer waits for a task that is being closed to be closed. After
/// that it says `finishing`, and the window hears of the end like of any change.
const CLOSING: Duration = Duration::from_secs(25);

pub fn routes() -> Vec<Route> {
    let every = Access::Workspace;
    vec![
        Route::get("/api/desktop-workspace/tasks", every, list),
        Route::post("/api/desktop-workspace/tasks", every, create),
        Route::get("/api/desktop-workspace/task-search", every, search),
        Route::get("/api/desktop-workspace/task-requests", every, by_request),
        Route::get("/api/desktop-workspace/tasks/{task}", every, one),
        Route::patch("/api/desktop-workspace/tasks/{task}", every, rename),
        Route::patch("/api/desktop-workspace/tasks/{task}/stage", every, set_stage),
        Route::get("/api/desktop-workspace/tasks/{task}/close-preview", every, close_preview)
            .within(super::commits::CHECKOUT_READ),
        Route::post("/api/desktop-workspace/tasks/{task}/finish", every, finish)
            .within(Within::Seconds(90)),
        Route::post("/api/desktop-workspace/tasks/{task}/keep-open", every, keep_open),
        Route::post("/api/desktop-workspace/tasks/{task}/retry", every, retry),
        Route::post("/api/desktop-workspace/tasks/{task}/reopen", every, reopen),
    ]
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Which {
    #[default]
    Active,
    Finished,
}

/// `WorkspaceTaskPage` in `packages/shared`: tasks with what a sidebar shows of
/// their conversations.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct List {
    items: Vec<Listed>,
    next_cursor: Option<String>,
    /// Which of the two lists this is.
    state: Which,
    /// There are tasks before these.
    earlier: bool,
    /// Where `events` goes on from here.
    changes: String,
}

#[derive(Serialize)]
struct Listed {
    #[serde(flatten)]
    task: Task,
    sessions: Sidebar,
}

async fn list(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Asked {
        project_id: Option<ProjectId>,
        state: Option<Which>,
        /// Show the part of the list that has this task, if it is in it. Without
        /// `state`, the list that it is in.
        task: Option<TaskId>,
        /// A conversation of that task to include, wherever it is.
        session: Option<SessionId>,
    }
    let Asked { project_id, state, task, session } = call.query()?;
    let Paging { limit, cursor } = call.query()?;
    // Before the read, so that nothing is missed in between.
    let changes = app.position(app.bus.revision());
    let wanted = match task {
        Some(id) => app.work.task(id).await.map(Some).or_else(|error| match error.code_str() {
            Some("missing-task") => Ok(None),
            _ => Err(error),
        })?,
        None => None,
    };
    let own = wanted.as_ref().map(|task| match task.state {
        State::Finished => Which::Finished,
        _ => Which::Active,
    });
    let state = state.or(own).unwrap_or_default();
    let fits = |task: &Task| {
        own == Some(state) && project_id.is_none_or(|project| project == task.project_id)
    };
    let wanted = wanted.filter(fits).map(|task| task.id);
    let read = async |cursor, from| {
        let finished = state == Which::Finished;
        app.work.tasks(TaskQuery { project: project_id, finished, limit, cursor, from }).await
    };
    let mut earlier = cursor.is_some();
    let mut page = read(cursor, None).await?;
    if let Some(wanted) = wanted.filter(|id| page.items.iter().all(|task| task.id != *id)) {
        page = read(None, Some(wanted)).await?;
        earlier = true;
    }
    let ids = page.items.iter().map(|task| task.id).collect();
    let outlines = app.sessions.outline(ids, Sidebar::LATEST, session.filter(|_| wanted.is_some()));
    let Page { items, next_cursor } = page;
    let sessions = outlines.await?.into_iter().map(Sidebar::new);
    let items = items.into_iter().zip(sessions);
    let items = items.map(|(task, sessions)| Listed { task, sessions }).collect();
    Answer::json(&List { items, next_cursor, state, earlier, changes })
}

async fn search(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Asked {
        query: String,
        project_id: Option<ProjectId>,
        #[serde(default)]
        state: Which,
    }
    let Asked { query, project_id, state } = call.query()?;
    if query.trim().chars().count() < 2 || query.len() > 640 {
        return Err(Error::invalid("Type at least two characters."));
    }
    let finished = state == Which::Finished;
    Answer::json(&app.work.search_tasks(&query, project_id, finished).await?)
}

async fn by_request(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Asked {
        repo_id: RepoId,
        request_id: String,
    }
    #[derive(Serialize)]
    struct Found {
        task: Option<Task>,
    }
    let Asked { repo_id, request_id } = call.query()?;
    Answer::json(&Found { task: app.work.task_by_request(repo_id, &request_id).await? })
}

async fn one(app: Arc<App>, call: Call) -> Result<Answer> {
    Answer::json(&app.work.task(call.task()?).await?)
}

async fn create(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Default, Deserialize)]
    #[serde(rename_all = "lowercase")]
    enum Mode {
        #[default]
        New,
        Existing,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Create {
        repo_id: RepoId,
        name: String,
        request_id: String,
        #[serde(default)]
        mode: Mode,
        branch_name: Option<String>,
        base_ref: Option<String>,
    }
    let new: Create = call.json()?;
    let start = match (new.mode, new.branch_name) {
        (Mode::New, name) => StartWith::NewBranch { name, base: new.base_ref },
        (Mode::Existing, Some(branch)) => StartWith::Branch(branch),
        (Mode::Existing, None) => return Err(Error::invalid("Choose a branch.")),
    };
    let new = NewTask {
        repo: new.repo_id,
        name: new.name,
        start,
        request_id: new.request_id,
        creator: None,
        temporary: false,
        draft: String::new(),
    };
    Answer::json(&app.work.create_task(new).await?)
}

async fn rename(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Rename {
        name: String,
    }
    let Rename { name } = call.json()?;
    Answer::json(&app.work.rename_task(call.task()?, &name).await?)
}

async fn set_stage(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Staged {
        stage: Stage,
    }
    let Staged { stage } = call.json()?;
    Answer::json(&app.work.set_stage(call.task()?, stage).await?)
}

async fn close_preview(app: Arc<App>, call: Call) -> Result<Answer> {
    Answer::json(&app.work.close_preview(call.task()?).await?)
}

async fn finish(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Finish {
        confirm_stop: bool,
        confirmed_apps: Option<usize>,
    }
    let Finish { confirm_stop, confirmed_apps } = call.json()?;
    let task = call.task()?;
    app.work.finish_task(task, Consent { stop: confirm_stop, apps: confirmed_apps }).await?;
    Answer::json(&app.work.settled(task, CLOSING).await?)
}

async fn keep_open(app: Arc<App>, call: Call) -> Result<Answer> {
    Answer::json(&app.work.keep_open(call.task()?).await?)
}

async fn retry(app: Arc<App>, call: Call) -> Result<Answer> {
    // Recovery owns the whole object, including its "recovery" tag. Only an
    // empty request may retry without a choice, never an unrecognised choice.
    #[derive(Deserialize)]
    #[serde(untagged, deny_unknown_fields)]
    enum Again {
        Chosen(Recovery),
        Plain {},
    }
    let recovery = match call.json()? {
        Again::Chosen(recovery) => Some(recovery),
        Again::Plain {} => None,
    };
    Answer::json(&app.work.retry_task(call.task()?, Retry { recovery, start: None }).await?)
}

async fn reopen(app: Arc<App>, call: Call) -> Result<Answer> {
    Answer::json(&app.work.reopen_task(call.task()?).await?)
}
