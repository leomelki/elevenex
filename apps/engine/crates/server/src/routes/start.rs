//! The first message of a person who has set up nothing.

use crate::{
    app::App,
    web::{Access, Answer, Body, Call, Route, Within},
};
use base::Result;
use serde::Deserialize;
use std::sync::Arc;

/// A message of 64,000 characters, in any writing, with its paths.
const MESSAGE: Body = Body::Json(1 << 20);
/// A repository may have to be cloned first. The desktop waits 130 seconds, and
/// the clone goes on for whoever asks again.
const CLONING: Within = Within::Seconds(125);

pub fn routes() -> Vec<Route> {
    vec![
        Route::get("/api/desktop-workspace/start", Access::Workspace, offer),
        Route::post("/api/desktop-workspace/start", Access::Workspace, begin)
            .takes(MESSAGE)
            .within(CLONING),
    ]
}

async fn offer(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Asked {
        provider: Option<String>,
        wait: Option<u8>,
    }
    let Asked { provider, wait } = call.query()?;
    Answer::json(&app.starts.offer(provider, wait == Some(1)).await?)
}

async fn begin(app: Arc<App>, call: Call) -> Result<Answer> {
    Answer::json(&app.starts.begin(call.json()?).await?)
}
