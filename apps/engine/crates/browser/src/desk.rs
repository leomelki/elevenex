//! A desktop that has the browser of a task open and runs code in it.
//!
//! It is handed one message per job, over a connection of its own, and answers
//! on it. A job is never handed over twice: when the connection ends first,
//! nobody knows how it went, and that is what the agent is told.

use crate::{Request, browsers::Inner, outcome::Place, process::Reply, view::PortsFeed};
use base::{Error, Result, SessionId, TaskId};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::{sync::Arc, time::Duration};
use tokio::sync::{mpsc, oneshot};

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Say<'a> {
    /// Where programs of the task listen. Comes first, and when it changes.
    Ports {
        ports: &'a [u16],
    },
    Run {
        id: &'a str,
        session_id: SessionId,
        code: &'a str,
        timeout_ms: u64,
    },
    /// Forget what the code of this conversation kept, and stop it.
    Reset {
        id: &'a str,
        session_id: SessionId,
    },
    /// Nobody waits for this any more.
    Cancel {
        id: &'a str,
    },
}

/// Which fields there are depends on `type`.
#[derive(Deserialize)]
struct Heard {
    r#type: About,
    #[serde(default)]
    id: String,
    result: Option<Box<RawValue>>,
    message: Option<String>,
    #[serde(default)]
    requests: Vec<Request>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum About {
    /// `result` is how job `id` ended.
    Done,
    /// Job `id` did not run, or nobody knows. `message` may say why.
    Failed,
    /// `requests` are all that agents asked people for there.
    Requests,
}

/// What the rest of the crate knows of it.
pub(crate) struct Taker {
    pub task: TaskId,
    /// The desktop's own name for this browser, the same after reconnecting.
    pub name: String,
    out: Mutex<Option<mpsc::UnboundedSender<String>>>,
    jobs: Mutex<FxHashMap<String, oneshot::Sender<Reply>>>,
}

pub struct Desk {
    taker: Arc<Taker>,
    outgoing: mpsc::UnboundedReceiver<String>,
    ports: PortsFeed,
    greeted: bool,
    inner: Arc<Inner>,
}

fn left() -> Error {
    Error::unavailable("The browser on the user's desktop was closed, or another task was opened there, while the code ran. It may have done its work or not; look at the page before running it again.")
        .code("browser-left")
}

impl Taker {
    pub fn is_busy(&self) -> bool {
        !self.jobs.lock().is_empty()
    }
    /// The task is over, or somebody took this one's place.
    pub fn close(&self) {
        *self.out.lock() = None;
        let jobs = std::mem::take(&mut *self.jobs.lock());
        jobs.into_values().for_each(|answer| drop(answer.send(Err(left()))));
    }

    fn say(&self, message: &Say<'_>) -> Result<()> {
        self.send(serde_json::to_string(message)?)
    }
    fn send(&self, text: String) -> Result<()> {
        let out = self.out.lock();
        out.as_ref().and_then(|out| out.send(text).ok()).ok_or_else(left)
    }
    async fn ask(
        self: &Arc<Self>,
        limit: Duration,
        message: impl FnOnce(&str) -> serde_json::Result<String>,
    ) -> Reply {
        let job = Job { taker: self.clone(), id: base::uuid() };
        let (answer, answered) = oneshot::channel();
        self.jobs.lock().insert(job.id.clone(), answer);
        self.send(message(&job.id)?)?;
        match tokio::time::timeout(limit, answered).await {
            Ok(answer) => answer.unwrap_or_else(|_| Err(left())),
            Err(_) => Err(Error::timeout("The desktop did not say how the code ended. It may have done its work or not; look at the page before running it again.")
                .code("browser-stuck")),
        }
    }
    pub async fn run(
        self: &Arc<Self>,
        session: SessionId,
        code: &str,
        time: Duration,
        grace: Duration,
    ) -> Reply {
        let timeout_ms = u64::try_from(time.as_millis()).unwrap_or(u64::MAX);
        let say = |id: &str| {
            serde_json::to_string(&Say::Run { id, session_id: session, code, timeout_ms })
        };
        self.ask(time + grace, say).await
    }
    pub async fn reset(self: &Arc<Self>, session: SessionId, limit: Duration) -> Reply {
        let say = |id: &str| serde_json::to_string(&Say::Reset { id, session_id: session });
        self.ask(limit, say).await
    }
}

/// A job somebody waits for. Dropping it calls it off.
struct Job {
    taker: Arc<Taker>,
    id: String,
}
impl Drop for Job {
    fn drop(&mut self) {
        // Whatever was answered is no longer listed.
        if self.taker.jobs.lock().remove(&self.id).is_some() {
            let _ = self.taker.say(&Say::Cancel { id: &self.id });
        }
    }
}

impl Desk {
    pub(crate) fn new(task: TaskId, name: String, ports: PortsFeed, inner: Arc<Inner>) -> Self {
        let (out, outgoing) = mpsc::unbounded_channel();
        let (out, jobs) = (Mutex::new(Some(out)), Mutex::default());
        Self {
            taker: Arc::new(Taker { task, name, out, jobs }),
            outgoing,
            ports,
            greeted: false,
            inner,
        }
    }
    pub(crate) fn taker(&self) -> &Arc<Taker> {
        &self.taker
    }

    /// What to send next, `None` once the task has no browser any more. May be
    /// dropped and called again.
    pub async fn next(&mut self) -> Option<String> {
        let ports = if self.greeted {
            tokio::select! {
                biased;
                message = self.outgoing.recv() => return message,
                ports = self.ports.changed() => ports,
            }
        } else {
            self.greeted = true;
            self.ports.known()
        };
        serde_json::to_string(&Say::Ports { ports }).ok()
    }

    /// An error means that the desktop speaks another language.
    pub fn receive(&self, text: &str) -> Result<()> {
        let heard: Heard = serde_json::from_str(text).map_err(|error| {
            Error::invalid("The desktop sent something unknown.").source_error(error)
        })?;
        let reply = match (heard.r#type, heard.result) {
            (About::Requests, _) => {
                self.inner.requests.heard(self.taker.task, Place::Desktop, heard.requests);
                return Ok(());
            }
            (About::Done, Some(result)) => Ok(result),
            (About::Done | About::Failed, _) => {
                let message = heard.message.map_or_else(
                    || "The browser on the user's desktop could not run this. Look at the page before trying again.".into(),
                    |message| base::clip(&message, 1000).text.to_owned(),
                );
                Err(Error::unavailable(message).code("browser-failed"))
            }
        };
        // Nobody may be waiting any more.
        if let Some(answer) = self.taker.jobs.lock().remove(&heard.id) {
            let _ = answer.send(reply);
        }
        Ok(())
    }
}

impl Drop for Desk {
    fn drop(&mut self) {
        self.inner.desk_left(&self.taker);
        self.taker.close();
    }
}
