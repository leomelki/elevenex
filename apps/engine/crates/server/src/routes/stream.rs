//! A conversation as it happens.

use crate::{
    app::App,
    web::{Answer, Call, sse},
};
use base::{Result, SessionId};
use chat::Viewer;
use serde::Deserialize;
use std::sync::Arc;

pub async fn open(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Asked {
        known: Option<String>,
    }
    let (task, session) = (call.task()?, call.session()?);
    let after = sse::position(&call);
    let known = call.query::<Asked>()?.known.filter(|_| after.is_none());
    let viewer = app.chat.watch(task, session, after, known.as_deref()).await?;
    if after.is_none() {
        somebody_looks(&app, session);
    }
    Ok(sse::answer(call, Talk(viewer)))
}

struct Talk(Viewer);

impl sse::Source for Talk {
    async fn next(&mut self) -> Result<sse::Event> {
        let update = self.0.next().await?;
        sse::Event::new(&update.page.cursor, "chat", &update)
    }
}

/// A person opened the conversation. Starting its agent now makes the first
/// answer come sooner; `sessions` decides whether that is worth it.
fn somebody_looks(app: &Arc<App>, session: SessionId) {
    let app = app.clone();
    app.life.clone().spawn(async move {
        if let Err(error) = app.sessions.prewarm(session).await {
            tracing::debug!(?error, %session, "an agent was not started ahead");
        }
    });
}
