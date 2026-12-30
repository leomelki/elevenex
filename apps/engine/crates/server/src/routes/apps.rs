//! Apps of a task, for the person. Agents have tools for them.

use crate::{
    app::App,
    web::{Access, Answer, Call, Route, Within},
};
use apps::{Packet, Row, Viewer};
use axum::{
    extract::{
        FromRequestParts,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    response::IntoResponse,
};
use base::{Error, Result};
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use std::{sync::Arc, time::Duration};
use tokio::time::{Instant, MissedTickBehavior};

macro_rules! apps {
    ($rest:literal) => {
        concat!("/api/desktop-workspace/tasks/{task}/apps", $rest)
    };
}

pub fn routes() -> Vec<Route> {
    // They run programs. A window asks for them through the desktop's main process.
    let person = Access::Native;
    vec![
        Route::get(apps!(""), person, list),
        Route::post(apps!("/{name}"), person, act),
        Route::get(apps!("/{name}/output"), person, output),
        Route::get(apps!("/{name}/view"), person, view).within(Within::Open),
    ]
}

async fn list(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Serialize)]
    struct List {
        apps: Vec<Row>,
    }
    Answer::json(&List { apps: app.apps.list(call.task()?).await? })
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum Action {
    /// Start one that asks, or whose problem is solved.
    Allow,
    Decline,
    Stop,
    /// Start one that has ended once more.
    Again,
    /// Open what helps with its problem on the engine's machine.
    Help,
}

async fn act(app: Arc<App>, call: Call) -> Result<Answer> {
    let (task, id, apps) = (call.task()?, call.name()?, &app.apps);
    match call.json()? {
        Action::Again => return Answer::json(&apps.again(task, id).await?),
        Action::Allow => apps.allow(task, id)?,
        Action::Decline => apps.decline(task, id).await?,
        Action::Stop => drop(apps.stop(task, id).await?),
        Action::Help => apps.help(task, id).await?,
    }
    Ok(Answer::accepted())
}

async fn output(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Of {
        after: Option<u64>,
        #[serde(default = "Of::usual")]
        limit: usize,
    }
    impl Of {
        fn usual() -> usize {
            64 * 1024
        }
    }
    let Of { after, limit } = call.query()?;
    Answer::json(&app.apps.output(call.task()?, call.name()?, after, limit).await?)
}

const PING: Duration = Duration::from_secs(10);
const SILENCE: Duration = Duration::from_secs(30);

/// A WebSocket that shows the app: `apps::Viewer`.
async fn view(app: Arc<App>, mut call: Call) -> Result<Answer> {
    let viewer = app.apps.view(call.task()?, call.name()?)?;
    let upgrade = WebSocketUpgrade::from_request_parts(&mut call.parts, &());
    let upgrade = upgrade
        .await
        .map_err(|error| Error::invalid("Look at an app with a WebSocket.").source_error(error))?;
    let response =
        upgrade.max_message_size(8 << 10).max_frame_size(8 << 10).on_upgrade(move |socket| async {
            if let Err(error) = show(socket, viewer, call).await {
                tracing::debug!(%error, "a connection to an app was lost");
            }
        });
    Ok(Answer::Whole(response.into_response()))
}

/// Until the app ends, either side leaves or the credential ends.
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
            () = call.over.cancelled() => return Err("the engine is closing".into()),
            message = socket.recv() => {
                heard = Instant::now();
                match message {
                    Some(Ok(Message::Text(text))) => viewer.say(&text)?,
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                    None | Some(Ok(Message::Close(_))) => return Ok(()),
                    Some(Ok(Message::Binary(_))) => return Err("an unexpected message".into()),
                    Some(Err(error)) => return Err(error.into()),
                }
            }
            packet = viewer.next() => match packet {
                Some(Packet::Text(text)) => socket.send(Message::Text(text.into())).await?,
                Some(Packet::Picture(bytes)) => socket.send(Message::Binary(bytes)).await?,
                None => return Ok(socket.send(Message::Close(None)).await?),
            },
            _ = ping.tick() => {
                if heard.elapsed() > SILENCE {
                    return Err("nothing was heard for too long".into());
                }
                socket.send(Message::Ping(Bytes::new())).await?;
            }
        }
    }
}
