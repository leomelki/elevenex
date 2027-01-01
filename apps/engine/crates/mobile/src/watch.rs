use connect::Socket;
use futures_util::StreamExt;
use serde::Deserialize;
use std::time::Duration;
use tokio::time::{Instant, sleep_until};
use tokio_tungstenite::tungstenite::Message;

const SILENCE: Duration = Duration::from_secs(60);

pub struct Watch {
    socket: Socket,
    deadline: Instant,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Notice {
    Changed {},
    Hosting { nonce: String },
}

impl Watch {
    pub fn new(socket: Socket) -> Self {
        Self { socket, deadline: Instant::now() + SILENCE }
    }

    // Only relay pings demonstrate liveness. A stream of invalidations
    // must not extend the deadline. The socket automatically answers pings.
    pub async fn changed(&mut self) -> Option<()> {
        loop {
            let frame = tokio::select! {
                biased;
                _ = sleep_until(self.deadline) => return None,
                frame = self.socket.next() => frame?.ok()?,
            };
            match frame {
                Message::Ping(_) => self.deadline = Instant::now() + SILENCE,
                Message::Pong(_) => {}
                Message::Text(text) => match serde_json::from_str(&text).ok()? {
                    Notice::Changed {} => return Some(()),
                    // Every watch gets this challenge. A viewer never registers.
                    Notice::Hosting { nonce }
                        if nonce.len() == 43
                            && nonce
                                .bytes()
                                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')) => {
                    }
                    _ => return None,
                },
                _ => return None,
            }
        }
    }
}
