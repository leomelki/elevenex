//! The desktop's side of the stream, reduced to its rules. It refuses what the
//! desktop refuses (`session-chat-stream-reader.ts`) and applies the rest.

use crate::{fake::Talk, world::LIMIT};
use chat::{Transcript, Viewer};
use harness::{Body, Item};
use serde_json::Value;
use std::{collections::HashSet, sync::Arc};

#[derive(Clone, Debug, Default)]
pub struct Reader {
    pub rows: Vec<Value>,
    pub cursor: Option<String>,
    pub state: Value,
    pub before: Value,
    pub resets: usize,
    pub updates: usize,
    /// It has had an update on this connection.
    pub connected: bool,
}

impl Reader {
    /// The same reader on a new connection.
    pub fn back(mut self) -> Self {
        self.connected = false;
        self
    }

    /// Take one update from the engine.
    pub async fn take(&mut self, viewer: &mut Viewer) {
        let update = serde_json::to_value(viewer.next().await.unwrap()).unwrap();
        self.apply(&update);
    }

    /// Take updates until this is so.
    pub async fn until(&mut self, viewer: &mut Viewer, wanted: impl Fn(&Self) -> bool) {
        let limit = tokio::time::sleep(LIMIT);
        tokio::pin!(limit);
        while !wanted(self) {
            tokio::select! {
                update = viewer.next() => {
                    self.apply(&serde_json::to_value(update.unwrap()).unwrap());
                }
                () = &mut limit => panic!("the reader never got there: {self:#?}"),
            }
        }
    }

    /// Take everything the agent has said so far.
    pub async fn sync(&mut self, viewer: &mut Viewer, talk: &mut Talk) {
        let mark = talk.mark().await;
        self.until(viewer, |reader| reader.state["context"]["tokens"] == mark).await;
    }

    /// Take updates until every item is shown as it is.
    pub async fn agree(&mut self, viewer: &mut Viewer, truth: &Transcript) {
        self.until(viewer, |reader| reader.compare(truth).is_ok()).await;
    }

    pub fn apply(&mut self, update: &Value) {
        let first = !std::mem::replace(&mut self.connected, true);
        self.updates += 1;
        let page = &update["page"];
        let cursor = page["cursor"].as_str().unwrap();
        let split = |cursor: &str| {
            let mut parts = cursor.split(':').map(str::to_owned);
            let feed = parts.next().unwrap();
            assert_eq!(feed.len(), 36, "{cursor}");
            let numbers: Vec<u64> = parts.map(|part| part.parse().unwrap()).collect();
            (feed, numbers[0], numbers[1])
        };
        assert_eq!(update["after"].as_str(), self.cursor.as_deref());
        assert!(page["next"].is_null());
        let reset = page["reset"].as_bool().unwrap();
        let (items, events) = (list(&page["items"]), list(&page["events"]));
        if reset {
            assert!(events.is_empty());
        } else {
            assert!(self.cursor.is_some() && items.is_empty());
            assert!(page.get("leadingPrompt").is_none());
        }
        if let Some(before) = &self.cursor {
            let ((feed, at, shape), (new_feed, new_at, new_shape)) = (split(before), split(cursor));
            assert!(feed != new_feed || new_at > at, "{before} then {cursor}");
            assert!(reset || (feed == new_feed && shape == new_shape), "{before} then {cursor}");
        }
        assert!(!(first || reset) || page["state"].is_object());
        if let Some(state) = page.get("state") {
            assert!(first || reset || *state != self.state, "the state has not changed");
            self.state = state.clone();
        }
        let mut seen = HashSet::new();
        assert!(events.len() <= 80);
        if reset {
            self.resets += 1;
            self.before = page["before"].clone();
            self.rows = items.to_vec();
        }
        for row in items {
            assert!(seen.insert(row["id"].as_str().unwrap()), "{row}");
        }
        for event in events {
            let is_item = event["type"] == "item";
            let id = if is_item { &event["item"]["id"] } else { &event["id"] };
            assert!(seen.insert(id.as_str().unwrap()), "one event for each row: {event}");
            let known = self.rows.iter_mut().find(|row| row["id"] == *id);
            match (known, is_item) {
                (Some(row), true) => *row = event["item"].clone(),
                (None, true) => self.rows.push(event["item"].clone()),
                (Some(row), false) => {
                    let more = event["text"].as_str().unwrap();
                    assert!(!more.is_empty() && base::utf16_len(more) <= 16_100);
                    let text = row["text"].as_str().unwrap().to_owned() + more;
                    row["text"] = text.into();
                }
                (None, false) => panic!("text for a row that is not there: {event}"),
            }
        }
        self.cursor = Some(cursor.to_owned());
    }

    /// Every item of the conversation from the first row on is shown once, in
    /// order and as it is.
    pub fn check(&self, truth: &Transcript) {
        self.compare(truth).unwrap();
    }

    pub fn compare(&self, truth: &Transcript) -> Result<(), String> {
        let items: Vec<&Arc<Item>> = truth.range(0..truth.len()).collect();
        let rows: Vec<&Value> =
            self.rows.iter().filter(|row| !id(row).starts_with("changes:")).collect();
        let Some(first) = rows.first() else {
            return if items.is_empty() { Ok(()) } else { Err("nothing is shown".into()) };
        };
        let wrong = |what: &str, at: usize| {
            let shown: Vec<&str> = self.rows.iter().map(id).collect();
            let items: Vec<&str> = items.iter().map(|item| &*item.id).collect();
            Err(format!("{what} at item {at}\n{shown:?}\n{items:?}"))
        };
        let Some(mut at) = items.iter().position(|item| *item.id == *id(first)) else {
            return wrong("the first row is not in the conversation", 0);
        };
        if (at > 0) != self.before.is_string() {
            return wrong("there is no way to what comes before", at);
        }
        for row in rows {
            let Some(item) = items.get(at).filter(|item| *item.id == *id(row)) else {
                return wrong("another row", at);
            };
            if let Some(turn) = row.get("completedTurn") {
                let end = turn["endId"].as_str().unwrap();
                let end = items[at..].iter().position(|item| *item.id == *end);
                let Some(end) = end.map(|end| at + end) else {
                    return wrong("a folded turn without its end", at);
                };
                let hidden = usize::try_from(turn["total"].as_u64().unwrap()).unwrap();
                if hidden + list(&turn["reply"]).len() != end - at {
                    return wrong("a folded turn that does not count every item", at);
                }
                at = end + 1;
                continue;
            }
            if let Some(difference) = differs(row, item) {
                return wrong(&difference, at);
            }
            at += 1;
        }
        if at == items.len() { Ok(()) } else { wrong("the end is missing", at) }
    }

    pub fn row(&self, id: &str) -> &Value {
        self.rows.iter().find(|row| row["id"] == id).unwrap_or_else(|| panic!("no row {id}"))
    }
}

fn differs(row: &Value, item: &Item) -> Option<String> {
    let text = |text: &str| {
        let shown = base::clip_utf16(text, 64_000);
        row["text"] == shown.text && row["truncated"] == shown.cut
    };
    let same = match &item.body {
        Body::Assistant { text: said, .. } | Body::Thinking { text: said } => text(said),
        Body::User(message) => text(&session::Envelope::decode(&message.text).text),
        Body::Call(_) => row["kind"] == "tool_use",
        Body::Result(result) => {
            // What exit code 1 means depends on the command.
            let code = result.execution.as_ref().and_then(|known| known.exit_code);
            row["kind"] == "tool_result" && (code == Some(1) || row["error"] == result.failed)
        }
        Body::Notice(_) => row["kind"] == "system",
        Body::Error { .. } => row["kind"] == "error",
    };
    (!same).then(|| format!("{row} is not {item:?}"))
}

pub fn list(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}
pub fn id(row: &Value) -> &str {
    row["id"].as_str().unwrap()
}
pub fn ids(rows: &[Value]) -> Vec<&str> {
    rows.iter().map(id).collect()
}
