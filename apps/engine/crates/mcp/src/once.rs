//! Requests whose effect the services below cannot recognize as a repeat.
//!
//! Kept in memory only. That is enough for a reply that got lost: the agent
//! that would repeat the request ends together with the engine.

use base::{Error, Result, SessionId};
use parking_lot::Mutex;
use std::{collections::VecDeque, sync::Arc};
use tokio::sync::OnceCell;

const REMEMBERED: usize = 512;

pub(crate) struct Once<T>(Mutex<VecDeque<Entry<T>>>);

struct Entry<T> {
    caller: SessionId,
    request: String,
    /// Of everything asked for.
    digest: String,
    done: Arc<OnceCell<T>>,
}

impl<T> Default for Once<T> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<T: Clone> Once<T> {
    /// Do `work` unless this caller asked for the same before. A second call
    /// during the first waits for it; one after a failure tries again.
    pub async fn run(
        &self,
        caller: SessionId,
        request: &str,
        digest: String,
        work: impl Future<Output = Result<T>>,
    ) -> Result<T> {
        let done = {
            let mut known = self.0.lock();
            let same = |entry: &&Entry<T>| entry.caller == caller && entry.request == request;
            match known.iter().find(same) {
                Some(entry) if entry.digest == digest => entry.done.clone(),
                Some(_) => {
                    return Err(Error::conflict(
                        "This requestId was already used with other arguments. Use a new one.",
                    )
                    .code("request-reused"));
                }
                None => {
                    if known.len() == REMEMBERED {
                        known.pop_front();
                    }
                    let done = Arc::new(OnceCell::new());
                    let request = request.to_owned();
                    known.push_back(Entry { caller, request, digest, done: done.clone() });
                    done
                }
            }
        };
        done.get_or_try_init(|| work).await.cloned()
    }
}
