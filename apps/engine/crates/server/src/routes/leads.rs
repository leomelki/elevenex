use crate::{
    app::App,
    web::{Access, Answer, Call, Route, Within},
};
use base::{Result, TaskId};
use serde::Deserialize;
use std::sync::Arc;

pub fn routes() -> Vec<Route> {
    vec![
        Route::get("/api/desktop-workspace/leads", Access::Workspace, desk),
        Route::get("/api/desktop-workspace/leads/{task}", Access::Workspace, detail),
        Route::post("/api/desktop-workspace/leads", Access::Workspace, change)
            .within(Within::Seconds(120)),
    ]
}

#[derive(Deserialize)]
struct Page {
    before: Option<TaskId>,
    task: Option<TaskId>,
}

async fn desk(app: Arc<App>, call: Call) -> Result<Answer> {
    let Page { before, task } = call.query()?;
    Answer::json(&app.leads.desk(before, task).await?)
}

async fn detail(app: Arc<App>, call: Call) -> Result<Answer> {
    Answer::json(&app.leads.detail(call.task()?).await?)
}

async fn change(app: Arc<App>, call: Call) -> Result<Answer> {
    Answer::json(&app.leads.run(None, call.json()?).await?)
}
