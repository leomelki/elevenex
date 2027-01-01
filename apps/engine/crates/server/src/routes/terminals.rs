//! Terminals of a task, for the person. Agents have tools for theirs.

use crate::{
    app::App,
    web::{Access, Answer, Call, Route, Within},
};
use axum::{
    extract::{
        FromRequestParts,
        ws::{Message as Packet, WebSocket, WebSocketUpgrade},
    },
    response::IntoResponse,
};
use base::{Error, Result, SessionId, TaskId};
use serde::{Deserialize, Serialize};
use std::{sync::Arc, time::Duration};
use term::{Create, Frame, Message, Script, TerminalId, TerminalList, Viewer};
use tokio::time::{Instant, MissedTickBehavior};

macro_rules! terminals {
    ($rest:literal) => {
        concat!("/api/desktop-workspace/tasks/{task}/terminals", $rest)
    };
}

pub fn routes() -> Vec<Route> {
    // They run programs. A window asks for them through the desktop's main process.
    let person = Access::Native;
    vec![
        Route::get(terminals!(""), person, list),
        Route::post(terminals!(""), person, create),
        Route::post(terminals!("/{name}"), person, act),
        Route::delete(terminals!("/{name}"), person, close),
        Route::get(terminals!("/{name}/commands"), person, commands),
        Route::get(terminals!("/{name}/context"), person, excerpt),
        Route::get(terminals!("/{name}/service"), person, service),
        Route::delete("/api/desktop-workspace/terminal-owners/{name}", person, close_owner),
        Route::get(terminals!("/{name}/view"), person, view).within(Within::Open),
    ]
}

fn target(call: &Call) -> Result<(TaskId, TerminalId)> {
    let id = call.name()?.parse().map_err(|_| Error::invalid("Invalid terminal."))?;
    Ok((call.task()?, id))
}

async fn list(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Serialize)]
    struct List {
        #[serde(flatten)]
        open: TerminalList,
        /// What the project offers to run.
        scripts: Vec<Script>,
    }
    let task = call.task()?;
    let checkout = app.work.checkout(task).await?;
    let (open, scripts) = tokio::join!(app.terminals.list(task), term::scripts(&checkout.path));
    Answer::json(&List { open, scripts })
}

async fn create(app: Arc<App>, call: Call) -> Result<Answer> {
    let (task, create): (_, Create) = (call.task()?, call.json()?);
    let checkout = app.work.checkout(task).await?;
    Answer::json(&app.terminals.create(task, &checkout.path, create).await?)
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", rename_all_fields = "camelCase")]
enum Action {
    Close,
    Interrupt,
    Rerun,
    /// Take the keyboard from the agent, or give it back.
    TakeKeyboard,
    HandBack,
    /// Let a conversation see this terminal, and type in it.
    Share {
        session_id: SessionId,
        #[serde(default)]
        typing: bool,
    },
    Unshare,
    /// About a command an agent asked to run.
    Decide {
        allow: bool,
    },
}

#[derive(Deserialize)]
struct Act {
    /// The program the person saw, not one that took its place.
    generation: String,
    #[serde(flatten)]
    action: Action,
}

async fn act(app: Arc<App>, call: Call) -> Result<Answer> {
    let ((task, id), terminals) = (target(&call)?, &app.terminals);
    let Act { generation, action } = call.json()?;
    match action {
        Action::Close => terminals.close_generation(task, id, &generation).await?,
        Action::Rerun => {
            return Answer::json(&terminals.rerun(task, id, &generation).await?);
        }
        Action::Interrupt => terminals.interrupt(task, id, &generation)?,
        Action::TakeKeyboard => terminals.take_keyboard(task, id, &generation)?,
        Action::HandBack => terminals.hand_back(task, id, &generation)?,
        Action::Unshare => terminals.unshare(task, id, &generation)?,
        Action::Decide { allow } => terminals.decide(task, id, &generation, allow).await?,
        Action::Share { session_id, typing } => {
            if app.sessions.row(session_id).await?.task != task {
                return Err(Error::not_found("This conversation is not part of the task."));
            }
            #[derive(Serialize)]
            struct Shared {
                handle: String,
            }
            let handle = terminals.share(task, id, &generation, session_id, typing)?;
            return Answer::json(&Shared { handle });
        }
    }
    Ok(Answer::accepted())
}

async fn close(app: Arc<App>, call: Call) -> Result<Answer> {
    let (task, id) = target(&call)?;
    app.terminals.close(task, id).await?;
    Ok(Answer::accepted())
}

async fn close_owner(app: Arc<App>, call: Call) -> Result<Answer> {
    app.terminals.close_owner(call.name()?).await?;
    Ok(Answer::accepted())
}

#[derive(Deserialize)]
struct Of {
    generation: String,
}

async fn commands(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct After {
        #[serde(default)]
        after: u64,
    }
    let ((task, id), Of { generation }) = (target(&call)?, call.query()?);
    let After { after } = call.query()?;
    Answer::json(&app.terminals.commands(task, id, &generation, after)?)
}

async fn excerpt(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Serialize)]
    struct Excerpt {
        text: String,
    }
    let ((task, id), Of { generation }) = (target(&call)?, call.query()?);
    Answer::json(&Excerpt { text: app.terminals.excerpt(task, id, &generation)? })
}

async fn service(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Port {
        port: u16,
    }
    let ((task, id), Port { port }) = (target(&call)?, call.query()?);
    Answer::json(&app.terminals.service(task, id, port).await?)
}

/// A paste is sent in parts of 64 KiB, which JSON can make six times longer.
const LONGEST_MESSAGE: usize = 512 * 1024;
const PING: Duration = Duration::from_secs(15);
const SILENCE: Duration = Duration::from_secs(45);

/// A WebSocket that carries `term::Frame` and `term::Message`.
async fn view(app: Arc<App>, mut call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Shown {
        /// What the view shows already: of which program, up to where.
        generation: Option<String>,
        #[serde(default)]
        after: u64,
    }
    let ((task, id), Shown { generation, after }) = (target(&call)?, call.query()?);
    let viewer = app.terminals.attach(task, id, generation.as_deref(), after)?;
    let upgrade = WebSocketUpgrade::from_request_parts(&mut call.parts, &());
    let upgrade = upgrade.await.map_err(|error| {
        Error::invalid("Connect to a terminal with a WebSocket.").source_error(error)
    })?;
    let response = upgrade
        .max_message_size(LONGEST_MESSAGE)
        .max_frame_size(LONGEST_MESSAGE)
        .on_upgrade(move |socket| async move {
            if let Err(error) = show(socket, viewer, call).await {
                tracing::debug!(%error, "a terminal view was disconnected");
            }
        });
    Ok(Answer::Whole(response.into_response()))
}

/// Until the view leaves, the terminal is closed, or the credential ends.
async fn show(
    mut socket: WebSocket,
    mut viewer: Viewer,
    call: Call,
) -> std::result::Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut ping = tokio::time::interval(PING);
    ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut heard = Instant::now();
    loop {
        tokio::select! {
            () = call.over.cancelled() => return Ok(socket.send(Packet::Close(None)).await?),
            packet = socket.recv() => {
                heard = Instant::now();
                match packet {
                    Some(Ok(Packet::Text(text))) => {
                        viewer.receive(serde_json::from_str::<Message>(&text)?)?;
                    }
                    Some(Ok(Packet::Ping(_) | Packet::Pong(_))) => {}
                    None | Some(Ok(Packet::Close(_))) => return Ok(()),
                    Some(Ok(Packet::Binary(_))) => return Err("an unexpected message".into()),
                    Some(Err(error)) => return Err(error.into()),
                }
            }
            frame = viewer.next() => {
                socket.send(Packet::Binary(frame.encode()?)).await?;
                if matches!(frame, Frame::Closed) {
                    return Ok(socket.send(Packet::Close(None)).await?);
                }
            }
            _ = ping.tick() => {
                if heard.elapsed() > SILENCE {
                    return Err("nothing was heard for too long".into());
                }
                socket.send(Packet::Ping(Default::default())).await?;
            }
        }
    }
}
