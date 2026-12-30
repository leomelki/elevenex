//! Being there for the other devices of the account.
//!
//! ```text
//!  watch: a WebSocket on which the service tells what changes
//!    ◄── hosting {nonce}          who are you?
//!    ──► hosting {host, signature} this machine, and it may be reached
//!    ◄── published {sequence}      from now on somebody may come
//!    ◄── incoming {id, ticket}     somebody does: a connection of its own
//!    ◄── changed                   look at the list of devices again
//! ```

use crate::{
    directory::Directory,
    identity::{is_id, is_opaque},
    relay::{REVOKED, Relay, Socket},
    session::Session,
};
use base::{Error, Result};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    time::{Instant, sleep, timeout},
};
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;

/// The service says something at least twice as often.
const SILENCE: Duration = Duration::from_secs(60);
const LINKS: usize = 16;
/// Changes come in groups.
const GATHER: Duration = Duration::from_millis(150);

/// Somebody who was let in, until this is over.
pub trait Guest: Send + Sync + 'static {
    fn welcome(
        &self,
        stream: impl AsyncRead + AsyncWrite + Send + Unpin + 'static,
    ) -> impl Future<Output = ()> + Send;
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum News {
    Changed,
    Hosting {
        nonce: String,
    },
    Published {
        sequence: u32,
    },
    Incoming {
        id: String,
        ticket: String,
    },
    #[serde(other)]
    Other,
}

struct Watch {
    socket: Socket,
    /// What was said about this machine last, and whether that was heard.
    sequence: u32,
    is_published: bool,
}

impl Watch {
    async fn next(&mut self) -> Result<News> {
        let lost = || Error::unavailable("The connection to Elevenex Connect was lost.");
        loop {
            let message = timeout(SILENCE, self.socket.next()).await.map_err(|_| lost())?;
            match message.ok_or_else(lost)?.map_err(|error| lost().source_error(error))? {
                Message::Text(text) => return Ok(serde_json::from_str(&text)?),
                Message::Close(_) => return Err(lost()),
                _ => {}
            }
        }
    }

    async fn publish(&mut self, session: &Session, nonce: &str) -> Result<()> {
        #[derive(Serialize)]
        struct Hosting {
            kind: &'static str,
            host: &'static str,
            sequence: u32,
            cert: String,
            signature: String,
        }
        self.sequence += 1;
        self.is_published = false;
        let signed =
            session.identity.hosting(&session.account, nonce, self.sequence, Some("server"))?;
        let hosting = Hosting {
            kind: "hosting",
            host: "server",
            sequence: self.sequence,
            cert: signed.cert,
            signature: signed.signature,
        };
        let text = serde_json::to_string(&hosting)?;
        let sent = self.socket.send(Message::text(text)).await;
        sent.map_err(|error| {
            Error::unavailable("The connection to Elevenex Connect was lost.").source_error(error)
        })
    }
}

/// Runs until this machine is removed from the account.
pub async fn serve(relay: Arc<Relay>, session: Arc<Session>, guest: Arc<impl Guest>) -> Error {
    let mut wait = Duration::from_millis(500);
    loop {
        let began = Instant::now();
        let error = match one_watch(&relay, &session, &guest).await {
            Ok(never) => match never {},
            Err(error) => error,
        };
        if error.has_code(REVOKED) {
            return error;
        }
        tracing::info!(%error, "connecting to Elevenex Connect again");
        if began.elapsed() > Duration::from_secs(60) {
            wait = Duration::from_millis(500);
        }
        // Not all machines at the same moment.
        let part = f64::from(crate::identity::random()[0]) / 255.0;
        sleep(wait.mul_f64(0.75 + part / 2.0)).await;
        wait = (wait * 2).min(Duration::from_secs(30));
    }
}

enum Never {}

async fn one_watch(
    relay: &Arc<Relay>,
    session: &Arc<Session>,
    guest: &Arc<impl Guest>,
) -> Result<Never> {
    // With the watch end those that came in: nobody would tell when one of them
    // is removed from the account.
    let over = CancellationToken::new();
    let _links_end = over.clone().drop_guard();
    let mut links: HashMap<String, Vec<CancellationToken>> = HashMap::new();
    let mut watch = Watch { socket: relay.watch(session).await?, sequence: 0, is_published: false };
    loop {
        // What happened before the watch began is in this list.
        let directory = relay.directory(session).await?;
        if directory.own().pending {
            return Err(Error::forbidden("This machine is not approved."));
        }
        links.retain(|id, links| {
            let stays = directory.admits(id);
            links.retain(|link| {
                if !stays {
                    link.cancel();
                }
                !link.is_cancelled()
            });
            !links.is_empty()
        });
        while !step(&mut watch, relay, session, guest, &directory, &over, &mut links).await? {}
        sleep(GATHER).await;
    }
}

/// One piece of news. True if the list of devices has to be read again.
async fn step(
    watch: &mut Watch,
    relay: &Arc<Relay>,
    session: &Arc<Session>,
    guest: &Arc<impl Guest>,
    directory: &Directory,
    over: &CancellationToken,
    links: &mut HashMap<String, Vec<CancellationToken>>,
) -> Result<bool> {
    match watch.next().await? {
        News::Changed => return Ok(true),
        News::Hosting { nonce } if is_opaque(&nonce) => {
            watch.publish(session, &nonce).await?;
        }
        News::Published { sequence } if sequence == watch.sequence => {
            watch.is_published = true;
            tracing::info!("the devices of the account can reach this machine");
        }
        News::Incoming { id, ticket } => {
            let count: usize = links.values().flatten().filter(|link| !link.is_cancelled()).count();
            // Whoever joined a moment ago is not in the list yet and tries again.
            if !watch.is_published
                || !is_id(&id)
                || !is_opaque(&ticket)
                || !directory.admits(&id)
                || count >= LINKS
            {
                return Ok(false);
            }
            let link = over.child_token();
            links.entry(id.clone()).or_default().push(link.clone());
            let (relay, session, guest) = (relay.clone(), session.clone(), guest.clone());
            tokio::spawn(link.clone().run_until_cancelled_owned(async move {
                let _over = link.drop_guard();
                match relay.accept(&session, &id, &ticket).await {
                    Ok(stream) => guest.welcome(stream).await,
                    Err(error) => tracing::info!(%error, "a device could not be let in"),
                }
            }));
        }
        News::Hosting { .. } | News::Published { .. } | News::Other => {}
    }
    Ok(false)
}
