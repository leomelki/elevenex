//! What is said in a conversation, and what a person does in it.

use super::stream;
use crate::{
    app::App,
    web::{Access, Answer, Body, Call, Route, Within},
};
use base::{Error, Result, SessionId, TaskId};
use chat::{ChangeSource, ChangesRead, ContentRead, Part, TextSource, ToolRead, ToolRef};
use serde::Deserialize;
use std::sync::Arc;

/// Pasted text and answers. Files go through `attachments` in parts.
const COMMAND: Body = Body::Json(2 << 20);
const PIECE: Body = Body::Json(1 << 20);

macro_rules! chat {
    ($rest:literal) => {
        concat!("/api/desktop-workspace/tasks/{task}/sessions/{session}/chat", $rest)
    };
}

pub fn routes() -> Vec<Route> {
    let every = Access::Workspace;
    vec![
        Route::get(chat!(""), every, read),
        Route::post(chat!(""), every, command).takes(COMMAND).within(Within::Seconds(60)),
        Route::get(chat!("/events"), every, stream::open).within(Within::Open),
        Route::get(chat!("/turn-work"), every, activity),
        Route::get(chat!("/tool-details"), every, tool),
        Route::get(chat!("/content"), every, content),
        Route::get(chat!("/media"), every, media),
        Route::get(chat!("/agent"), every, agent),
        Route::get(chat!("/catalog"), every, catalog),
        Route::get(chat!("/slash"), every, commands),
        Route::get(chat!("/prompt-edit"), every, prompt_edit),
        Route::get(chat!("/delivery/{name}"), every, delivery),
        Route::get(chat!("/changes"), Access::Review, changes),
        Route::post(chat!("/attachments"), every, attach).takes(PIECE),
    ]
}

fn target(call: &Call) -> Result<(TaskId, SessionId)> {
    Ok((call.task()?, call.session()?))
}

async fn read(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Asked {
        /// The first row the reader has, or the last.
        before: Option<String>,
        following: Option<String>,
        known: Option<String>,
    }
    let ((task, session), asked) = (target(&call)?, call.query::<Asked>()?);
    let page = match (asked.before, asked.following) {
        (None, None) => app.chat.open(task, session, asked.known.as_deref()).await?,
        (Some(item), None) => app.chat.before(task, session, &item).await?,
        (None, Some(item)) => app.chat.after(task, session, &item).await?,
        _ => return Err(Error::invalid("Read in one direction at a time.")),
    };
    Answer::json(&page)
}

async fn command(app: Arc<App>, call: Call) -> Result<Answer> {
    let (task, session) = target(&call)?;
    let command: chat::Command = call.json()?;
    // Order steering with the same goal's in-flight actions *outside* its
    // actor. A checkout being prepared must not bounce a person's message.
    let _turn = if matches!(command.action, chat::Action::Send { .. })
        && let Some((goal, _)) = app.sessions.goal_membership(session).await?
    {
        Some(app.leads.coordination.enter(goal).await)
    } else {
        None
    };
    Answer::json(&app.chat.command(task, session, command).await?)
}

async fn activity(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Asked {
        turn_id: String,
        revision: String,
        #[serde(default)]
        offset: usize,
    }
    let ((task, session), asked) = (target(&call)?, call.query::<Asked>()?);
    let Asked { turn_id, revision, offset } = asked;
    Answer::json(&app.chat.activity(task, session, turn_id, revision, offset).await?)
}

async fn tool(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Asked {
        turn_id: Option<String>,
        item_id: String,
        revision: String,
        result_id: Option<String>,
        result_revision: Option<String>,
    }
    let ((task, session), asked) = (target(&call)?, call.query::<Asked>()?);
    let result = match (asked.result_id, asked.result_revision) {
        (None, None) => None,
        (Some(id), Some(revision)) => Some(ToolRef { id, revision }),
        _ => return Err(Error::invalid("Name the result and its revision.")),
    };
    let item = ToolRef { id: asked.item_id, revision: asked.revision };
    let read = ToolRead { turn: asked.turn_id, item, result };
    Answer::json(&app.chat.tool(task, session, read).await?)
}

async fn content(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Asked {
        item_id: String,
        part: Part,
        #[serde(default)]
        offset: usize,
        revision: Option<String>,
        total: Option<usize>,
    }
    let ((task, session), asked) = (target(&call)?, call.query::<Asked>()?);
    let source = match (asked.revision, asked.total) {
        (None, None) => None,
        (Some(revision), Some(total)) => Some(TextSource { revision, total }),
        _ => return Err(Error::invalid("Name the version of the text and its length.")),
    };
    let read = ContentRead { item: asked.item_id, part: asked.part, offset: asked.offset, source };
    Answer::json(&app.chat.content(task, session, read).await?)
}

async fn media(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Asked {
        item_id: String,
        media_id: String,
    }
    let ((task, session), asked) = (target(&call)?, call.query::<Asked>()?);
    Answer::json(&app.chat.media(task, session, asked.item_id, asked.media_id).await?)
}

async fn agent(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Asked {
        agent_id: String,
        before: Option<String>,
    }
    let ((task, session), asked) = (target(&call)?, call.query::<Asked>()?);
    let before = asked.before.as_deref();
    Answer::json(&app.chat.agent(task, session, asked.agent_id, before).await?)
}

async fn catalog(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Asked {
        provider: String,
        refresh: Option<u8>,
    }
    let Asked { provider, refresh } = call.query()?;
    Answer::json(&app.chat.catalog(&provider, refresh == Some(1)).await?)
}

async fn commands(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Asked {
        provider: String,
    }
    let ((task, session), Asked { provider }) = (target(&call)?, call.query()?);
    Answer::json(&app.chat.commands(task, session, &provider).await?)
}

async fn prompt_edit(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Asked {
        item_id: String,
    }
    let ((task, session), Asked { item_id }) = (target(&call)?, call.query()?);
    Answer::json(&app.chat.prompt_edit(task, session, item_id).await?)
}

async fn delivery(app: Arc<App>, call: Call) -> Result<Answer> {
    let (task, session) = target(&call)?;
    Answer::json(&app.chat.delivery(task, session, call.name()?.to_owned()).await?)
}

async fn changes(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Asked {
        turn_id: String,
        #[serde(default)]
        offset: usize,
        path: Option<String>,
        #[serde(default)]
        line_offset: usize,
        revision: Option<String>,
        source: Option<String>,
        query: Option<String>,
    }
    let ((task, session), asked) = (target(&call)?, call.query::<Asked>()?);
    let source = match asked.source.as_deref() {
        None | Some("net") => None,
        Some("provider") => Some(ChangeSource::Provider),
        Some(_) => return Err(Error::invalid("These changes are not recorded.")),
    };
    let read = ChangesRead {
        offset: asked.offset,
        query: asked.query,
        path: asked.path,
        line_offset: asked.line_offset,
        revision: asked.revision,
        source,
    };
    Answer::json(&app.chat.changes(task, session, asked.turn_id, read).await?)
}

async fn attach(app: Arc<App>, call: Call) -> Result<Answer> {
    let (task, session) = target(&call)?;
    let row = app.sessions.row(session).await?;
    if row.task != task || row.archived_at.is_some() {
        return Err(
            Error::conflict("Open the conversation before attaching files.").code("archived")
        );
    }
    Answer::json(&app.uploads.take(session, call.json()?).await?)
}
