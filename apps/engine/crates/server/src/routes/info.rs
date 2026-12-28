//! Whether the engine is there, which one it is, and credentials for windows.

use crate::{
    app::App,
    config::is_token,
    web::{Access, Answer, Body, Call, Principal, Route, clients::Role},
};
use base::{Error, Millis, Result, TaskId};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

const TOKEN: &str = "x-elevenex-client-token";

pub fn routes() -> Vec<Route> {
    vec![
        Route::get("/health", Access::Public, health),
        Route::get("/api/info", Access::Public, info),
        Route::post("/api/desktop-client/sessions", Access::Native, open).takes(Body::Json(4096)),
        Route::delete("/api/desktop-client/sessions", Access::Native, end),
    ]
}

async fn health(_: Arc<App>, _: Call) -> Result<Answer> {
    Ok(Answer::Nothing)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Info<'a> {
    backend_sha: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    machine_id: Option<&'a str>,
}

async fn info(app: Arc<App>, call: Call) -> Result<Answer> {
    Answer::json(&Info {
        backend_sha: &app.version,
        machine_id: (!matches!(call.who, Principal::Anyone)).then_some(&app.machine),
    })
}

#[derive(Deserialize)]
#[serde(tag = "role", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Open {
    Workspace { scope_id: String },
    Review { scope_id: String, task_id: TaskId },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Opened {
    token: String,
    /// In milliseconds, unlike other times: the desktop computes with it.
    expires_at: i64,
}

async fn open(app: Arc<App>, call: Call) -> Result<Answer> {
    let (scope, role) = match call.json()? {
        Open::Workspace { scope_id } => (scope_id, Role::Workspace),
        Open::Review { scope_id, task_id } => (scope_id, Role::Review(task_id)),
    };
    if !is_uuid(&scope) {
        return Err(Error::invalid("Invalid client session."));
    }
    let issued = app.clients.issue(role, scope)?;
    let Millis(expires_at) = issued.expires;
    Answer::json(&Opened { token: issued.token, expires_at })
}

fn is_uuid(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(at, b)| match at {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

async fn end(app: Arc<App>, call: Call) -> Result<Answer> {
    match call.header(TOKEN) {
        Some(token) if is_token(token) => app.clients.revoke(token),
        _ => return Err(Error::invalid("Name the client session to end.")),
    }
    Ok(Answer::Nothing)
}
