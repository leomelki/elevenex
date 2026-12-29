//! The adapter's own part of a saved conversation.
//!
//! Codex reports some things while a turn runs and never saves them where its
//! history can be read: questions with their answers, to-do lists, actions
//! that were refused, and the beginning of an answer that was stopped. We keep
//! the latest of those with the session, so that they are still in the
//! conversation tomorrow, under the ids they had when they happened.

use crate::{
    translate::{self, item_id},
    wire::ThreadItem,
};
use base::Millis;
use harness::{Body, Item, Json, ToolCall, ToolResult, tool};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const MOST: usize = 100;
/// This is written with the session, every time it changes.
const MOST_BYTES: usize = 128 * 1024;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Memory {
    /// Use the same trusted server profile for history after the turn ends.
    /// This marker never grants authority to start a turn.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub managed: bool,
    /// Codex saves nothing before the first prompt. Until then a missing
    /// conversation is no loss and is simply started again.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub fresh: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub extras: Vec<Extra>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Extra {
    pub turn: String,
    pub id: String,
    pub at: Millisecond,
    what: What,
}
type Millisecond = i64;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum What {
    Call {
        tool: String,
        input: Value,
        end: Option<End>,
    },
    /// As far as it got.
    Answer {
        text: String,
        plan: bool,
    },
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct End {
    at: Millisecond,
    text: String,
    failed: bool,
}

impl Memory {
    pub fn read(state: Option<&Json>) -> Self {
        state.and_then(Json::read).unwrap_or_default()
    }
    pub fn state(&self) -> Option<Json> {
        if *self == Self::default() {
            return None;
        }
        serde_json::to_value(self).ok().map(|value| Json::from_value(&value))
    }
    /// Add or replace, forgetting the oldest when there is too much. What
    /// would push out most of the others is not kept at all.
    pub fn keep(&mut self, extra: Extra) {
        if extra.size() > MOST_BYTES / 2 {
            return;
        }
        match self.extras.iter_mut().find(|old| old.turn == extra.turn && old.id == extra.id) {
            Some(old) => *old = extra,
            None => self.extras.push(extra),
        }
        let mut bytes: usize = self.extras.iter().map(Extra::size).sum();
        while self.extras.len() > MOST || bytes > MOST_BYTES {
            bytes -= self.extras.remove(0).size();
        }
    }
}

impl Extra {
    pub fn call(turn: &str, id: &str, at: Millis, tool: &str, input: Value) -> Self {
        let what = What::Call { tool: tool.to_owned(), input, end: None };
        Self { turn: turn.to_owned(), id: id.to_owned(), at: at.0, what }
    }
    pub fn ended(mut self, at: Millis, result: String, failure: bool) -> Self {
        if let What::Call { end, .. } = &mut self.what {
            *end = Some(End { at: at.0, text: result, failed: failure });
        }
        self
    }
    /// Something Codex wanted to do and was not allowed to.
    pub fn declined(turn: &str, item: &ThreadItem, from: Millis, to: Millis) -> Self {
        let (tool, input) = translate::request(item);
        Self::call(turn, &item.id, from, &tool, input).ended(to, translate::DECLINED.into(), true)
    }
    /// An answer that was not finished. `None` for other items.
    pub fn unfinished(item: &Item) -> Option<Self> {
        let (turn, id) = translate::split_id(&item.id)?;
        let Body::Assistant { text, plan, .. } = &item.body else { return None };
        let what = What::Answer { text: text.clone(), plan: *plan };
        Some(Self { turn: turn.to_owned(), id: id.to_owned(), at: item.at.0, what })
    }

    fn size(&self) -> usize {
        200 + match &self.what {
            What::Call { input, end, .. } => {
                input.to_string().len() + end.as_ref().map_or(0, |end| end.text.len())
            }
            What::Answer { text, .. } => text.len(),
        }
    }

    /// As it is shown: for a call also its result, once there is one.
    pub fn items(&self) -> Vec<Item> {
        let (id, at) = (item_id(&self.turn, &self.id), Millis(self.at));
        let (tool, input, end) = match &self.what {
            What::Answer { text, plan } => {
                let body = Body::Assistant { text: text.clone(), phase: None, plan: *plan };
                return vec![Item { id, at, body }];
            }
            What::Call { tool, input, end } => (tool, input, end),
        };
        let common = tool::classify(tool, input.clone());
        let call = Body::Call(ToolCall {
            call_id: id.clone(),
            kind: common.kind,
            title: common.title.into(),
            name: tool.as_str().into(),
            input: Json::from_value(&common.input),
            agent: None,
        });
        let mut items = vec![Item { id: id.clone(), at, body: call }];
        if let Some(end) = end {
            let result = Body::Result(ToolResult {
                call_id: id.clone(),
                text: end.text.clone(),
                failed: end.failed,
                images: Vec::new(),
                execution: None,
                detail: None,
            });
            items.push(Item { id: translate::result_id(&id), at: Millis(end.at), body: result });
        }
        items
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn extra(n: usize, text: &str) -> Extra {
        Extra::call("t", &n.to_string(), Millis(1), "request_user_input", json!({ "text": text }))
            .ended(Millis(2), "{}".into(), false)
    }

    #[test]
    fn survives_a_round_trip_and_stays_small() {
        let mut memory = Memory::default();
        assert_eq!(memory.state(), None);
        for n in 0..300 {
            memory.keep(extra(n, "x"));
        }
        assert_eq!((memory.extras.len(), &*memory.extras[0].id), (100, "200"));
        memory.keep(extra(299, "changed"));
        assert_eq!(memory.extras.len(), 100, "replaced, not added");
        assert_eq!(Memory::read(memory.state().as_ref()), memory);
        for n in 0..10 {
            memory.keep(extra(n, &"y".repeat(50_000)));
        }
        assert_eq!(memory.extras.len(), 2, "bounded by size as well");
        memory.keep(extra(77, &"z".repeat(70_000)));
        assert!(memory.extras.iter().all(|extra| extra.id != "77"));
    }
}
