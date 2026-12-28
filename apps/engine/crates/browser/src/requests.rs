//! What agents asked people for in a browser: to do something on a page, or to
//! point at a part of it.
//!
//! The browser where it was asked decides how a request ends. Here is only
//! remembered what it said, so that the agent that asked can wait for it.

use crate::outcome::{Picture, Place};
use base::{Error, Millis, Result, SessionId, TaskId};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;
use tokio::{sync::Notify, time::Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Pending,
    Completed,
    Cancelled,
    Expired,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub id: String,
    pub session_id: SessionId,
    pub tab_id: String,
    /// `action` or `element`.
    pub kind: String,
    pub message: String,
    pub status: Status,
    /// UTC milliseconds.
    pub expires_at: i64,
    /// What was pointed at, once the person confirmed it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selection: Option<Value>,
}

/// A request as the agent that asked sees it.
#[derive(Clone, Debug)]
pub struct Asked {
    pub request: Request,
    /// The part of the page that was pointed at.
    pub picture: Option<Picture>,
}

struct Entry {
    task: TaskId,
    place: Place,
    asked: Asked,
}

const MOST: usize = 256;
/// An answer is there for somebody who was away.
const KEPT: i64 = 10 * 60 * 1000;
/// Pictures are kept for the latest few.
const PICTURES: usize = 8;

#[derive(Default)]
pub(crate) struct Requests {
    entries: Mutex<FxHashMap<String, Entry>>,
    changed: Notify,
}

impl Request {
    fn past(&self, now: Millis, more: i64) -> bool {
        now.0 >= self.expires_at.saturating_add(more)
    }
}

impl Requests {
    /// New ones, and news of known ones. Nothing that has ended begins again.
    pub fn heard(&self, task: TaskId, place: Place, requests: Vec<Request>) {
        if requests.is_empty() {
            return;
        }
        let now = Millis::now();
        let mut entries = self.entries.lock();
        entries.retain(|_, entry| !entry.asked.request.past(now, KEPT));
        for request in requests {
            let known = entries.get(&request.id);
            // Only the browser that asked can say anything about it.
            let same = |entry: &Entry| {
                let known = &entry.asked.request;
                (entry.task, entry.place, known.session_id) == (task, place, request.session_id)
                    && known.status == Status::Pending
            };
            if known.is_some_and(|entry| !same(entry)) || known.is_none() && entries.len() >= MOST {
                continue;
            }
            let id = request.id.clone();
            entries.insert(id, Entry { task, place, asked: Asked::new(request) });
        }
        let mut pictured: Vec<_> =
            entries.values_mut().filter(|entry| entry.asked.picture.is_some()).collect();
        pictured.sort_unstable_by_key(|entry| std::cmp::Reverse(entry.asked.request.expires_at));
        pictured.into_iter().skip(PICTURES).for_each(|entry| entry.asked.picture = None);
        drop(entries);
        self.changed.notify_waiters();
    }

    /// The browser is closed. Nobody can answer what was still open in it.
    pub fn closed(&self, task: TaskId, place: Place) {
        self.entries.lock().retain(|_, entry| {
            (entry.task, entry.place) != (task, place)
                || entry.asked.request.status != Status::Pending
        });
        self.changed.notify_waiters();
    }

    fn look(&self, session: SessionId, id: &str) -> Result<Asked> {
        let entries = self.entries.lock();
        let entry = entries.get(id).filter(|entry| entry.asked.request.session_id == session);
        let mut asked = entry.map(|entry| entry.asked.clone()).ok_or_else(|| {
            Error::not_found("There is no such request of yours. The browser it was made in may have been closed.")
                .code("no-request")
        })?;
        if asked.request.status == Status::Pending && asked.request.past(Millis::now(), 0) {
            asked.request.status = Status::Expired;
        }
        Ok(asked)
    }

    /// Until it is answered, or `limit` has passed: then it is still pending.
    pub async fn wait(&self, session: SessionId, id: &str, limit: Duration) -> Result<Asked> {
        let end = Instant::now() + limit;
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            // From here on no change is missed.
            changed.as_mut().enable();
            let asked = self.look(session, id)?;
            if asked.request.status != Status::Pending || Instant::now() >= end {
                return Ok(asked);
            }
            let left = asked.request.expires_at.saturating_sub(Millis::now().0).max(0);
            let expired = Instant::now() + Duration::from_millis(left.unsigned_abs());
            tokio::select! {
                () = changed => {}
                () = tokio::time::sleep_until(end.min(expired)) => {}
            }
        }
    }
}

impl Asked {
    fn new(mut request: Request) -> Self {
        let mut picture = None;
        if request.status != Status::Completed {
            // Not for the agent before the person has confirmed it.
            request.selection = None;
        } else if let Some(snapshot) =
            request.selection.as_mut().and_then(|selection| selection.get_mut("snapshot"))
        {
            let size = |side| {
                let size = snapshot.pointer(&format!("/reference/image/{side}"))?.as_u64()?;
                u32::try_from(size).ok()
            };
            let (width, height) = (size("width").unwrap_or(0), size("height").unwrap_or(0));
            if let Some(Value::String(data)) =
                snapshot.as_object_mut().and_then(|fields| fields.remove("jpeg"))
            {
                picture = Picture::decode("image/jpeg".into(), &data, width, height).ok();
            }
        }
        Self { request, picture }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const TASK: TaskId = TaskId::from_row(7);
    const ME: SessionId = SessionId::from_row(1);
    const SOON: Duration = Duration::from_millis(50);

    fn request(id: &str, status: &str, lasts: i64) -> Request {
        serde_json::from_value(json!({
            "id": id, "sessionId": 1, "tabId": "t", "kind": "element", "message": "Which?",
            "status": status, "expiresAt": Millis::now().0 + lasts,
            "selection": { "tag": "b", "snapshot": {
                "jpeg": "/9g=", "reference": { "image": { "width": 3, "height": 2 } } } },
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn an_answer_reaches_whoever_waits_and_stays() {
        let requests = Requests::default();
        requests.heard(TASK, Place::Desktop, vec![request("a", "pending", 60_000)]);
        let early = requests.wait(ME, "a", SOON).await.unwrap();
        assert_eq!(early.request.status, Status::Pending);
        assert!(early.request.selection.is_none(), "nobody has confirmed it");

        let answer = async {
            tokio::task::yield_now().await;
            requests.heard(TASK, Place::Desktop, vec![request("a", "completed", 60_000)]);
        };
        let (asked, ()) = tokio::join!(requests.wait(ME, "a", Duration::from_secs(9)), answer);
        let asked = asked.unwrap();
        assert_eq!(asked.request.status, Status::Completed);
        assert_eq!(asked.picture.unwrap().bytes, &[0xff, 0xd8][..]);
        assert!(!asked.request.selection.unwrap().to_string().contains("jpeg"));

        // It has ended, whatever is said later.
        requests.heard(TASK, Place::Desktop, vec![request("a", "cancelled", 60_000)]);
        let again = requests.wait(ME, "a", SOON).await.unwrap();
        assert_eq!(again.request.status, Status::Completed);
    }

    #[tokio::test]
    async fn requests_belong_to_one_conversation_and_one_browser() {
        let requests = Requests::default();
        requests.heard(TASK, Place::Desktop, vec![request("a", "pending", 60_000)]);
        let other = requests.wait(SessionId::from_row(2), "a", SOON).await;
        assert!(other.unwrap_err().has_code("no-request"));
        requests.heard(TASK, Place::Background, vec![request("a", "completed", 60_000)]);
        requests.heard(TaskId::from_row(8), Place::Desktop, vec![request("a", "completed", 9)]);
        assert_eq!(requests.wait(ME, "a", SOON).await.unwrap().request.status, Status::Pending);

        let closing = async {
            tokio::task::yield_now().await;
            requests.closed(TASK, Place::Desktop);
        };
        let (gone, ()) = tokio::join!(requests.wait(ME, "a", Duration::from_secs(9)), closing);
        assert!(gone.unwrap_err().has_code("no-request"));
    }

    #[tokio::test]
    async fn nobody_answers_in_time() {
        let requests = Requests::default();
        requests.heard(TASK, Place::Desktop, vec![request("a", "pending", 60)]);
        let asked = requests.wait(ME, "a", Duration::from_secs(9)).await.unwrap();
        assert_eq!(asked.request.status, Status::Expired);
    }
}
