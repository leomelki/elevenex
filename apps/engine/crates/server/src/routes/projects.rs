use super::Paging;
use crate::{
    app::App,
    glue::{Activity, activity},
    web::{Access, Answer, Call, Route, Within},
};
use base::{Error, ProjectId, Result};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use work::{Appearance, NewProject, Page, Project, ProjectChange, Source};

/// Cloning takes as long as the network does. The desktop waits 130 seconds.
const CLONING: Within = Within::Seconds(125);
/// Whatever runs in the project is stopped first.
const STOPPING: Within = Within::Seconds(170);

pub fn routes() -> Vec<Route> {
    let every = Access::Workspace;
    vec![
        Route::get("/api/desktop-workspace/projects", every, list),
        Route::post("/api/desktop-workspace/projects", every, create).within(CLONING),
        Route::get("/api/desktop-workspace/projects/name-availability", every, is_free),
        Route::get("/api/desktop-workspace/projects/{project}", every, one),
        Route::patch("/api/desktop-workspace/projects/{project}", every, update),
        Route::post("/api/desktop-workspace/projects/{project}/repositories", every, add),
        Route::post("/api/desktop-workspace/projects/{project}/archive", every, archive)
            .within(STOPPING),
        Route::post("/api/desktop-workspace/projects/{project}/restore", every, restore),
        Route::post("/api/desktop-workspace/projects/{project}/delete", every, delete)
            .within(STOPPING),
    ]
}

/// `WorkspaceProjectPage` in `packages/shared`.
#[derive(Serialize)]
struct List {
    inbox: bool,
    #[serde(flatten)]
    page: Page<Project>,
    earlier: bool,
    activity: Activity,
    /// Where the stream of changes goes on from here.
    changes: String,
}

async fn list(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Asked {
        /// Show the part of the list that has this project.
        project: Option<ProjectId>,
    }
    let (Asked { project }, Paging { limit, cursor }) = (call.query()?, call.query()?);
    let changes = app.position(app.bus.revision());
    let read = async |cursor: Option<&str>| app.work.projects(false, limit, cursor).await;
    let (mut page, activity) =
        tokio::try_join!(read(cursor.as_deref()), activity(&app.store, &app.sessions))?;
    let mut earlier = cursor.is_some();
    if let Some(wanted) = project.filter(|id| page.items.iter().all(|project| project.id != *id)) {
        // They are listed by id.
        let from = read(Some(&(wanted.get() - 1).to_string())).await?;
        if from.items.first().is_some_and(|first| first.id == wanted) {
            (page, earlier) = (from, true);
        }
    }
    Answer::json(&List { page, earlier, activity, changes, inbox: true })
}

async fn is_free(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Asked {
        name: String,
    }
    #[derive(Serialize)]
    struct Free {
        available: bool,
    }
    let Asked { name } = call.query()?;
    Answer::json(&Free { available: app.work.is_project_name_free(&name).await? })
}

async fn one(app: Arc<App>, call: Call) -> Result<Answer> {
    Answer::json(&app.work.project(call.project()?).await?)
}

/// `path` and `additionalPaths` name the folders; `repositorySetup` says for
/// the same folders how each comes to be.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Create {
    name: String,
    path: String,
    #[serde(default)]
    additional_paths: Vec<String>,
    repository_setup: Option<Vec<Source>>,
    #[serde(default)]
    appearance: Appearance,
}

async fn create(app: Arc<App>, call: Call) -> Result<Answer> {
    let new: Create = call.json()?;
    let paths = || std::iter::once(&new.path).chain(&new.additional_paths);
    let sources = match new.repository_setup {
        Some(sources) if !sources.iter().map(|source| &source.path).eq(paths()) => {
            return Err(Error::invalid("The repositories and how to set them up do not match."));
        }
        Some(sources) => sources,
        None => paths().map(|path| Source { path: path.clone(), ..Source::default() }).collect(),
    };
    let new = NewProject { name: new.name, appearance: new.appearance, sources };
    Answer::json(&app.work.create_project(new).await?)
}

async fn update(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Update {
        name: Option<String>,
        agent_instructions: Option<String>,
        appearance: Option<Appearance>,
    }
    let Update { name, agent_instructions, appearance } = call.json()?;
    let change = ProjectChange { name, instructions: agent_instructions, appearance };
    Answer::json(&app.work.update_project(call.project()?, change).await?)
}

async fn add(app: Arc<App>, call: Call) -> Result<Answer> {
    Answer::json(&app.work.add_repository(call.project()?, call.json()?).await?)
}

async fn archive(app: Arc<App>, call: Call) -> Result<Answer> {
    app.work.archive_project(call.project()?).await?;
    Ok(Answer::accepted())
}

async fn restore(app: Arc<App>, call: Call) -> Result<Answer> {
    app.work.restore_project(call.project()?).await?;
    Ok(Answer::accepted())
}

async fn delete(app: Arc<App>, call: Call) -> Result<Answer> {
    let project: ProjectId = call.project()?;
    app.work.delete_project(project).await?;
    app.clean_up();
    Ok(Answer::accepted())
}
