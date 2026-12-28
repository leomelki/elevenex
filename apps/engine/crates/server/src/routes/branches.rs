//! Choosing where a project or a task starts: branches and folders.

use crate::{
    app::App,
    web::{Access, Answer, Call, Route},
};
use base::{Error, RepoId, Result};
use serde::Deserialize;
use std::sync::Arc;
use work::BranchSearch;

pub fn routes() -> Vec<Route> {
    vec![
        Route::get("/api/desktop-workspace/branches", Access::Workspace, branches),
        Route::get("/api/desktop-workspace/folders", Access::Workspace, folders),
    ]
}

const MOST_BRANCHES: usize = 100;
const MOST_FOLDERS: usize = 50;

fn limited(limit: usize, most: usize) -> Result<usize> {
    if (1..=most).contains(&limit) {
        return Ok(limit);
    }
    Err(Error::invalid(format!("Ask for 1 to {most} at once.")))
}

async fn branches(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Asked {
        repo_id: RepoId,
        #[serde(default)]
        query: String,
        limit: Option<usize>,
        #[serde(default)]
        include_remote: bool,
    }
    let Asked { repo_id, query, limit, include_remote } = call.query()?;
    let limit = limited(limit.unwrap_or(50), MOST_BRANCHES)?;
    let search = BranchSearch { text: query, limit, remote: include_remote };
    Answer::json(&app.work.branches(repo_id, search).await?)
}

async fn folders(_: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Asked {
        #[serde(default)]
        query: String,
        limit: Option<usize>,
    }
    let Asked { query, limit } = call.query()?;
    let limit = limited(limit.unwrap_or(20), MOST_FOLDERS)?;
    Answer::json(&files::suggest_folders(&query, limit).await?)
}
