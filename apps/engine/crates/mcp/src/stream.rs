//! An answer that takes a while.
//!
//! Every agent gives up on a call at some point: Claude Code when it has heard
//! nothing for some minutes, OpenCode after a minute, others after five
//! minutes without a byte. All of them count from the last sign of life. So
//! when a call is not done within seconds, its reply becomes a stream that says
//! "still at it" until the answer is there.

use serde_json::{Value, json};
use std::{pin::Pin, time::Duration};
use tokio::time::{Instant, Interval, MissedTickBehavior, interval_at};

/// Below every limit known, with room for a machine under load.
const SIGN_OF_LIFE: Duration = Duration::from_secs(10);

/// The body of a `text/event-stream`. Dropping it stops the waiting.
pub struct Stream {
    /// `None` once the answer was given.
    call: Option<Call>,
    /// How the client wants to hear of progress, if it does.
    token: Option<Value>,
    began: Instant,
    beat: Interval,
}

/// Ends with the message to send, or without one if the call was called off.
pub(crate) type Call = Pin<Box<dyn Future<Output = Option<String>> + Send>>;

impl Stream {
    pub(crate) fn new(call: Call, token: Option<Value>, began: Instant) -> Self {
        let mut beat = interval_at(Instant::now(), SIGN_OF_LIFE);
        beat.set_missed_tick_behavior(MissedTickBehavior::Delay);
        Self { call: Some(call), token, began, beat }
    }

    /// The next piece to write and flush, `None` at the end. May be dropped and
    /// called again.
    pub async fn next(&mut self) -> Option<Vec<u8>> {
        let call = self.call.as_mut()?;
        tokio::select! {
            biased;
            answer = call => {
                self.call = None;
                answer.map(|message| event(&message))
            }
            _ = self.beat.tick() => Some(match &self.token {
                Some(token) => {
                    let seconds = self.began.elapsed().as_secs();
                    event(&json!({
                        "jsonrpc": "2.0",
                        "method": "notifications/progress",
                        "params": { "progressToken": token, "progress": seconds },
                    }).to_string())
                }
                // A comment. It keeps the connection from looking dead.
                None => b": waiting\n\n".to_vec(),
            }),
        }
    }
}

/// JSON has no line breaks of its own, so one `data` line is enough.
fn event(message: &str) -> Vec<u8> {
    format!("event: message\ndata: {message}\n\n").into_bytes()
}
