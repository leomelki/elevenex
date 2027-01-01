//! The state of a task's checkout: what has changed, and commits of it.

use crate::{
    app::App,
    web::{Access, Answer, Call, Route, Within},
};
use base::{Error, Result, TaskId};
use git::Combine;
use harness::OneShot;
use review::{CommitPreview, CommitRead, Comparison, Edge, FileRead, FilesRead, Selection, Unfold};
use serde::{Deserialize, Serialize};
use session::{ListQuery, Status, View};
use std::{sync::Arc, time::Duration};
use work::Phase;

/// Hooks and signing may take their time. The desktop waits three minutes.
const COMMITTING: Within = Within::Seconds(175);
/// A cold status scan alone can run for 120 seconds. Leave time for the
/// comparison and a margin for transport before the client's 180 s deadline.
pub(super) const CHECKOUT_READ: Within = Within::Seconds(165);
const WRITING: Duration = Duration::from_secs(60);

pub fn routes() -> Vec<Route> {
    let every = Access::Workspace;
    vec![
        Route::get("/api/desktop-workspace/tasks/{task}/git", every, summary).within(CHECKOUT_READ),
        Route::post("/api/desktop-workspace/tasks/{task}/git", every, act).within(COMMITTING),
        Route::post("/api/desktop-workspace/tasks/{task}/commit-preview", every, preview)
            .within(CHECKOUT_READ),
        Route::get("/api/desktop-workspace/tasks/{task}/review/files", Access::Review, files)
            .within(CHECKOUT_READ),
        Route::get("/api/desktop-workspace/tasks/{task}/review/file", Access::Review, file)
            .within(CHECKOUT_READ),
    ]
}

async fn summary(app: Arc<App>, call: Call) -> Result<Answer> {
    Answer::json(&app.work.git_summary(call.task()?).await?)
}

/// Only a branch comparison depends on the default base. New commits on
/// origin/main must not invalidate an uncommitted review or a commit preview.
async fn place(
    app: &App,
    task: TaskId,
    comparison: Comparison,
    revision: Option<&str>,
) -> Result<review::Place> {
    let checkout = app.work.checkout(task).await?;
    let base = match comparison {
        Comparison::Branch => match &checkout.base_ref {
            Some(base) => Some(base.clone()),
            None => app.git.worktree(&checkout.path).await?.repository().default_base().await?,
        },
        Comparison::Uncommitted | Comparison::LastCommit => None,
    };
    // Pinned pages verify their own revision, including after cache eviction.
    let state = if revision.is_some() {
        None
    } else {
        let refs = base.as_deref().filter(|b| b.starts_with("refs/"));
        app.work.state_of(&checkout, refs.as_slice()).await?
    };
    Ok(review::Place { path: checkout.path, base, start: checkout.start_commit, state })
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", rename_all_fields = "camelCase")]
enum Action {
    Commit {
        /// Empty lets an agent write one.
        #[serde(default)]
        message: String,
        /// Without one, everything that has changed.
        selection: Option<Selection>,
        /// Of the preview the selection was made on.
        revision: Option<String>,
        #[serde(default)]
        push: bool,
    },
    Push,
    Sync,
    RenameBranch {
        branch_name: String,
    },
}

async fn act(app: Arc<App>, call: Call) -> Result<Answer> {
    let (task, work) = (call.task()?, &app.work);
    let summary = match call.json()? {
        Action::Push => work.push(task).await?,
        Action::Sync => work.sync(task, Combine::AsConfigured).await?,
        Action::RenameBranch { branch_name } => work.rename_branch(task, &branch_name).await?,
        Action::Commit { message, selection, revision, push } => {
            let place = place(&app, task, Comparison::Uncommitted, revision.as_deref()).await?;
            let everything = Selection { include_unstaged: true, ..Selection::default() };
            let message = if message.trim().is_empty() {
                let wanted = selection.as_ref().unwrap_or(&everything);
                let _writing = work.working(task, Phase::Writing);
                write_message(&app, task, &place, wanted, revision.as_deref()).await?
            } else {
                message
            };
            match selection {
                None => work.commit_all(task, message, push).await?,
                Some(selection) => {
                    let commit =
                        app.reviews.commit_input(&place, &selection, revision.as_deref(), message);
                    work.commit(task, commit.await?, push).await?
                }
            }
        }
    };
    Answer::json(&summary)
}

/// Ask the agent that worked on the task last, and any other if it cannot.
async fn write_message(
    app: &App,
    task: TaskId,
    place: &review::Place,
    selection: &Selection,
    revision: Option<&str>,
) -> Result<String> {
    let latest = ListQuery { task, view: View::Open, cursor: None, limit: 1 };
    let used = app.sessions.list(latest).await?.rows.pop().map(|row| row.harness);
    let mut agents = app.harnesses.clone();
    agents.sort_by_key(|agent| used.as_deref() != Some(agent.info().id));
    let ask = |prompt: String| async move {
        let mut refusal = Error::unavailable("No agent is installed that could write it.");
        for agent in agents {
            let cwd = place.path.clone();
            let request = OneShot { prompt: prompt.clone(), cwd, model: None, limit: WRITING };
            match agent.complete(request).await {
                Ok(message) => return Ok(message),
                Err(error) => refusal = error,
            }
        }
        Err(refusal)
    };
    let written = app.reviews.commit_message(place, selection, revision, WRITING, ask).await;
    written.map_err(|error| match error.code_str() {
        // About the selection, not about the writing.
        Some("nothing-to-commit" | "changes-moved" | "conflicts") => error,
        _ => Error::conflict("Elevenex could not write a commit message. Enter one and try again.")
            .code("commit-message-failed")
            .source_error(error),
    })
}

async fn preview(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Preview {
        #[serde(flatten)]
        preview: CommitPreview,
        /// Names of conversations that may still be changing files.
        running: Vec<String>,
        running_count: usize,
    }
    #[derive(Deserialize)]
    struct Asked {
        #[serde(flatten)]
        selection: Selection,
        query: Option<String>,
        cursor: Option<String>,
        revision: Option<String>,
    }
    let task = call.task()?;
    let Asked { selection, query, cursor, revision } = call.json()?;
    let read = CommitRead { task_id: task, selection, query, cursor, revision };
    let place = place(&app, task, Comparison::Uncommitted, read.revision.as_deref()).await?;
    let busy = ListQuery { task, view: View::Priority, cursor: None, limit: 100 };
    let (preview, busy) =
        tokio::try_join!(app.reviews.commit_preview(&place, &read), app.sessions.list(busy))?;
    let running = busy.rows.into_iter().filter(|row| row.status == Status::Running);
    let names: Vec<_> = running.map(|row| row.name.unwrap_or_else(|| "Session".into())).collect();
    let running_count = names.len();
    let running = names.into_iter().take(20).collect();
    Answer::json(&Preview { preview, running, running_count })
}

async fn files(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Asked {
        comparison: Comparison,
        #[serde(default)]
        offset: usize,
        revision: Option<String>,
        query: Option<String>,
        exact: Option<u8>,
    }
    let Asked { comparison, offset, revision, query, exact } = call.query()?;
    let task_id = call.task()?;
    let exact = exact == Some(1);
    let read = FilesRead { task_id, comparison, offset, revision, query, exact };
    let place = place(&app, task_id, comparison, read.revision.as_deref()).await?;
    Answer::json(&app.reviews.files(&place, &read).await?)
}

async fn file(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Asked {
        comparison: Comparison,
        revision: String,
        path: String,
        #[serde(default)]
        offset: usize,
        force_file_load: Option<u8>,
        file_revision: Option<String>,
        edge: Option<Edge>,
        skip: Option<usize>,
        count: Option<usize>,
    }
    let asked: Asked = call.query()?;
    let context = match (asked.edge, asked.skip, asked.count) {
        (None, None, None) => None,
        (Some(edge), Some(skip), Some(count)) => Some(Unfold { edge, skip, count }),
        _ => return Err(Error::invalid("Say which lines to unfold.")),
    };
    let task_id = call.task()?;
    let read = FileRead {
        task_id,
        comparison: asked.comparison,
        revision: asked.revision,
        path: asked.path,
        offset: asked.offset,
        force: asked.force_file_load == Some(1),
        file_revision: asked.file_revision,
        context,
    };
    let place = place(&app, task_id, read.comparison, Some(&read.revision)).await?;
    Answer::json(&app.reviews.file(&place, &read).await?)
}
