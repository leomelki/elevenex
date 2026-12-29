//! Workspace-only. Agent calls go through MCP with their session identity.
use crate::{
    app::App,
    web::{Access, Answer, Body, Call, Route, Within},
};
use base::{Error, Result};
use serde::Deserialize;
use std::sync::Arc;

pub fn routes() -> Vec<Route> {
    let workspace = Access::Workspace;
    vec![
        Route::get("/api/desktop-workspace/inbox", workspace, list),
        Route::get("/api/desktop-workspace/inbox/receipts/{name}", workspace, receipt),
        Route::get("/api/desktop-workspace/inbox/{name}", workspace, detail),
        Route::post("/api/desktop-workspace/inbox/commands", workspace, command)
            .takes(Body::Json(128 * 1024))
            .within(Within::Seconds(165)),
    ]
}

async fn list(app: Arc<App>, call: Call) -> Result<Answer> {
    Answer::json(&app.sessions.inbox(call.query()?).await?)
}

async fn detail(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Page {
        before: Option<i64>,
    }
    let name = call.name()?;
    let id = name
        .parse::<i64>()
        .ok()
        .filter(|n| *n > 0 && n.to_string() == name)
        .ok_or_else(|| Error::invalid("Invalid outcome id."))?;
    Answer::json(&app.sessions.inbox_detail(id, call.query::<Page>()?.before).await?)
}

async fn receipt(app: Arc<App>, call: Call) -> Result<Answer> {
    Answer::json(&app.sessions.inbox_receipt(call.name()?.to_owned()).await?)
}

async fn command(app: Arc<App>, call: Call) -> Result<Answer> {
    Answer::json(&app.sessions.inbox_command(call.json()?).await?)
}
