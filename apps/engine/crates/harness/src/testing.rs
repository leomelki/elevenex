//! Helpers for adapter and session tests.

use crate::{Event, Events};
use std::time::Duration;
use tokio::sync::mpsc;

/// Collect events until one matches, failing loudly instead of hanging.
pub struct Recorder {
    pub seen: Vec<Event>,
    receiver: mpsc::Receiver<Event>,
}

impl Recorder {
    pub fn new() -> (Events, Self) {
        let (events, receiver) = Events::channel();
        (events, Self { seen: Vec::new(), receiver })
    }

    /// Everything up to and including the first match, moved into `seen`.
    ///
    /// # Panics
    /// If the stream ends or `limit` passes first, with what did arrive.
    pub async fn until(&mut self, limit: Duration, wanted: impl Fn(&Event) -> bool) -> &Event {
        let deadline = tokio::time::Instant::now() + limit;
        loop {
            match tokio::time::timeout_at(deadline, self.receiver.recv()).await {
                Ok(Some(event)) => {
                    let found = wanted(&event);
                    self.seen.push(event);
                    if found {
                        return &self.seen[self.seen.len() - 1];
                    }
                }
                Ok(None) => panic!("the event stream ended first; saw {:#?}", self.seen),
                Err(_) => panic!("nothing matched within {limit:?}; saw {:#?}", self.seen),
            }
        }
    }
}
