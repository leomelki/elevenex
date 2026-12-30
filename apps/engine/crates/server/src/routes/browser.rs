//! Browsers of tasks, for the desktop's main process. Agents have tools.

use crate::{
    app::App,
    web::{Access, Answer, Call, Route, Within},
};
use axum::{
    extract::{
        FromRequestParts,
        ws::{CloseFrame, Message as Packet, WebSocket, WebSocketUpgrade},
    },
    response::IntoResponse,
};
use base::{Error, Result};
use browser::{Desk, Viewer};
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use std::{sync::Arc, time::Duration};
use tokio::time::{Instant, MissedTickBehavior};

macro_rules! browser {
    ($rest:literal) => {
        concat!("/api/desktop-browser/", $rest)
    };
}

pub fn routes() -> Vec<Route> {
    let person = Access::Native;
    vec![
        Route::get(browser!("tasks/{task}"), person, about),
        Route::get(browser!("tasks/{task}/closed"), person, closed).within(Within::Open),
        Route::get(browser!("tasks/{task}/sessions/{session}"), person, may_have_pages),
        Route::get(browser!("tasks/{task}/jobs"), person, jobs).within(Within::Open),
        Route::get(browser!("runtime/tasks/{task}/initial"), person, initial),
        Route::get(browser!("runtime/tasks/{task}/stream"), person, stream).within(Within::Open),
    ]
}

/// What a desktop needs to open a browser of its own for a task.
async fn about(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct About {
        id: base::TaskId,
        repo_id: base::RepoId,
        state: &'static str,
        /// Names the task for as long as anything of it can exist, so that
        /// cookies never reach another one with the same id.
        identity: String,
        ports: Vec<u16>,
    }
    let task = call.task()?;
    let checkout = app.work.checkout(task).await?;
    let identity = base::digest_hex([app.machine.as_bytes(), &task.get().to_be_bytes()]);
    let ports = crate::glue::ports(&app.terminals, task).await;
    Answer::json(&About { id: task, repo_id: checkout.repo, state: "ready", identity, ports })
}

/// Shorter than clients and whatever is between wait for the first byte.
const HOLD: Duration = Duration::from_secs(60);

/// Answers when the task is closed, or after a while that it is not.
async fn closed(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Serialize)]
    struct Closed {
        closed: bool,
    }
    Answer::json(&Closed { closed: app.browsers.until_closed(call.task()?, HOLD).await? })
}

/// Whether a page can be handed to this conversation.
async fn may_have_pages(app: Arc<App>, call: Call) -> Result<Answer> {
    let (task, session) = (call.task()?, call.session()?);
    let row = app.sessions.row(session).await?;
    if row.task != task || row.archived_at.is_some() {
        return Err(Error::not_found("This conversation is not open in the task."));
    }
    app.work.checkout(task).await?;
    Ok(Answer::accepted())
}

async fn initial(app: Arc<App>, call: Call) -> Result<Answer> {
    Answer::json(&app.browsers.state(call.task()?).await?)
}

/// A WebSocket over which the desktop is given code to run: `browser::Desk`.
async fn jobs(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Of {
        /// The desktop's own name for this browser.
        desktop: String,
    }
    let Of { desktop } = call.query()?;
    if desktop.is_empty() || desktop.len() > 64 {
        return Err(Error::invalid("Invalid request."));
    }
    let desk = app.browsers.desk(call.task()?, desktop).await?;
    // A result with its pictures.
    connect(call, 13 << 20, Line::Desk(desk)).await
}

/// A WebSocket that shows the browser in the background: `browser::Viewer`.
async fn stream(app: Arc<App>, call: Call) -> Result<Answer> {
    let viewer = app.browsers.view(call.task()?).await?;
    connect(call, 512 << 10, Line::Viewer(viewer)).await
}

enum Line {
    Desk(Desk),
    Viewer(Viewer),
}

/// Somebody else looks at the browser now. Coming back at once would only take
/// it away from them.
const TAKEN: u16 = 4001;
const PING: Duration = Duration::from_secs(10);
const SILENCE: Duration = Duration::from_secs(30);

impl Line {
    async fn next(&mut self) -> Option<Packet> {
        match self {
            Self::Desk(desk) => desk.next().await.map(|text| Packet::Text(text.into())),
            Self::Viewer(viewer) => viewer.next().await.map(|packet| match packet {
                browser::Packet::Text(text) => Packet::Text(text.into()),
                browser::Packet::Binary(bytes) => Packet::Binary(bytes),
            }),
        }
    }
    async fn receive(&self, text: &str) -> Result<()> {
        match self {
            Self::Desk(desk) => desk.receive(text),
            Self::Viewer(viewer) => viewer.say(text).await,
        }
    }
    fn goodbye(&self) -> Option<CloseFrame> {
        let taken = matches!(self, Self::Viewer(viewer) if viewer.was_taken());
        taken.then(|| CloseFrame { code: TAKEN, reason: "taken".into() })
    }
}

async fn connect(mut call: Call, longest: usize, line: Line) -> Result<Answer> {
    let upgrade = WebSocketUpgrade::from_request_parts(&mut call.parts, &());
    let upgrade = upgrade.await.map_err(|error| {
        Error::invalid("Connect to a browser with a WebSocket.").source_error(error)
    })?;
    let response = upgrade.max_message_size(longest).max_frame_size(longest).on_upgrade(
        move |socket| async move {
            if let Err(error) = pass_on(socket, line, call).await {
                tracing::debug!(%error, "a connection to a browser was lost");
            }
        },
    );
    Ok(Answer::Whole(response.into_response()))
}

/// Until either side leaves or the credential ends.
async fn pass_on(
    mut socket: WebSocket,
    mut line: Line,
    call: Call,
) -> std::result::Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut ping = tokio::time::interval(PING);
    ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut heard = Instant::now();
    loop {
        tokio::select! {
            () = call.over.cancelled() => return Err("the engine is closing".into()),
            packet = socket.recv() => {
                heard = Instant::now();
                match packet {
                    Some(Ok(Packet::Text(text))) => line.receive(&text).await?,
                    Some(Ok(Packet::Ping(_) | Packet::Pong(_))) => {}
                    None | Some(Ok(Packet::Close(_))) => return Ok(()),
                    Some(Ok(Packet::Binary(_))) => return Err("an unexpected message".into()),
                    Some(Err(error)) => return Err(error.into()),
                }
            }
            packet = line.next() => match packet {
                Some(packet) => socket.send(packet).await?,
                None => return Ok(socket.send(Packet::Close(line.goodbye())).await?),
            },
            _ = ping.tick() => {
                if heard.elapsed() > SILENCE {
                    return Err("nothing was heard for too long".into());
                }
                socket.send(Packet::Ping(Bytes::new())).await?;
            }
        }
    }
}
