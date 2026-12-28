//! Which tool calls started which of the conversation's own agents.
//!
//! An agent is named when it is launched and only mentioned by id afterwards,
//! so later messages need this to say who they are from.

use crate::words;
use harness::{Body, Item, ItemId, Json, NativeAgent, ToolCall, ToolKind, WorkStatus};
use rustc_hash::FxHashMap;
use serde::Deserialize;
use serde_json::value::RawValue;
use std::{borrow::Cow, sync::Arc};

#[derive(Default)]
pub struct Agents {
    calls: FxHashMap<ItemId, Launch>,
    /// Agent id to the call that started it.
    started: FxHashMap<Arc<str>, ItemId>,
}

struct Launch {
    item: Item,
    label: Option<Arc<str>>,
}

/// What launching an agent returned.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Receipt<'a> {
    #[serde(alias = "agent_id", rename = "agentId")]
    agent: Option<&'a str>,
    status: Option<&'a str>,
    #[serde(rename = "isAsync")]
    detached: Option<bool>,
    #[serde(borrow, rename = "resolvedModel")]
    model: Option<Cow<'a, str>>,
    #[serde(borrow)]
    content: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct Assignment {
    name: Option<String>,
    description: Option<String>,
}

impl Agents {
    /// Remember a call that may start an agent.
    pub fn called(&mut self, item: &Item) {
        if let Body::Call(call) = &item.body
            && call.kind == ToolKind::Agent
        {
            let label = call.input.read::<Assignment>().and_then(|input| {
                input.name.or(input.description).filter(|label| !label.trim().is_empty())
            });
            let launch = Launch { item: item.clone(), label: label.map(Arc::from) };
            self.calls.insert(item.id.clone(), launch);
        }
    }

    /// An agent is running for this call. Returns the call when that is news.
    pub fn started(&mut self, call: &str, agent: &str, model: Option<&str>) -> Option<Item> {
        self.update(call, agent, |known| {
            known.model = model.map(str::to_owned).or(known.model.take());
        })
    }

    /// The tool result of a launch: the finished agent's report, or a note
    /// that it carries on in the background.
    pub fn answered(
        &mut self,
        call: &str,
        outcome: Option<&RawValue>,
        text: &str,
        failed: bool,
    ) -> Option<Item> {
        if !self.calls.contains_key(call) {
            return None;
        }
        let receipt: Receipt<'_> =
            outcome.and_then(|raw| serde_json::from_str(raw.get()).ok()).unwrap_or_default();
        let agent = receipt.agent.or_else(|| mentioned(text))?;
        let detached = receipt.status != Some("completed")
            && (receipt.detached == Some(true) || receipt.status == Some("async_launched"));
        let status = match (failed, detached) {
            (true, _) => Some(WorkStatus::Error),
            (false, false) => Some(WorkStatus::Completed),
            // The result says it started. Its end is reported separately.
            (false, true) => None,
        };
        let report = receipt.content.filter(|_| status.is_some()).map(|content| {
            let blocks = crate::record::Block::list(content);
            let texts: Vec<_> = blocks.iter().filter_map(|block| block.text.as_deref()).collect();
            texts.join("\n\n")
        });
        self.update(call, agent, |known| {
            known.model = receipt.model.map(Cow::into_owned).or(known.model.take());
            known.status = status.or(known.status);
            known.detail = report.filter(|text| !text.is_empty()).or(known.detail.take());
        })
    }

    /// An agent ended. Returns the call that started it, if it changed.
    pub fn finished(&mut self, agent: &str, status: WorkStatus) -> Option<Item> {
        let call = self.started.get(agent)?.clone();
        self.update(&call, agent, |known| known.status = Some(status))
    }

    fn update(
        &mut self,
        call: &str,
        agent: &str,
        change: impl FnOnce(&mut NativeAgent),
    ) -> Option<Item> {
        let launch = self.calls.get_mut(call)?;
        let Body::Call(tool) = &mut launch.item.body else { return None };
        let before = tool.agent.clone();
        let mut known = before.clone().filter(|known| *known.id == *agent).unwrap_or_else(|| {
            NativeAgent { id: agent.into(), model: None, status: None, detail: None }
        });
        change(&mut known);
        self.started.insert(known.id.clone(), launch.item.id.clone());
        let changed = before.as_ref() != Some(&known);
        tool.agent = Some(known);
        changed.then(|| launch.item.clone())
    }

    /// The agent that work or a message belongs to, by its id or by the call
    /// that started it.
    pub fn find(&self, id: &str, call: Option<&str>) -> Option<Arc<str>> {
        if let Some((agent, _)) = self.started.get_key_value(id) {
            return Some(agent.clone());
        }
        let Body::Call(tool) = &self.calls.get(call?)?.item.body else { return None };
        tool.agent.as_ref().map(|agent| agent.id.clone())
    }

    /// The agent a message is addressed to, or from. A name counts only while
    /// a single agent has it.
    pub fn named(&self, target: &str) -> Option<Arc<str>> {
        if let Some(agent) = self.find(target, None) {
            return Some(agent);
        }
        let mut matches = self.started.iter().filter(|(_, call)| {
            self.calls.get(*call).and_then(|launch| launch.label.as_deref()) == Some(target)
        });
        let (agent, _) = matches.next()?;
        matches.next().is_none().then(|| agent.clone())
    }

    /// What the agent was called when it was launched.
    pub fn label(&self, agent: &str) -> Option<Arc<str>> {
        self.calls.get(self.started.get(agent)?)?.label.clone()
    }

    /// What the call told the agent to do.
    pub fn assignment(&self, call: &str) -> Option<&Json> {
        match &self.calls.get(call)?.item.body {
            Body::Call(tool) => Some(&tool.input),
            _ => None,
        }
    }

    /// Calls that address an agent already running read as such.
    pub fn address(&self, call: &mut ToolCall) {
        #[derive(Deserialize)]
        struct Target {
            #[serde(alias = "recipient", alias = "task_id")]
            to: Option<String>,
        }
        let title = match &*call.name {
            "SendMessage" => "Message agent",
            "TaskStop" => "Stop agent",
            _ => return,
        };
        let target = call.input.read::<Target>().and_then(|input| input.to);
        if let Some(id) = target.and_then(|target| self.named(&target)) {
            call.kind = ToolKind::AgentMessage;
            call.title = title.into();
            call.agent = Some(NativeAgent { id, model: None, status: None, detail: None });
        }
    }
}

/// Older versions name the agent only in the text for the model.
fn mentioned(text: &str) -> Option<&str> {
    let rest = text[text.find("agentId:")? + 8..].trim_start();
    let end = rest.find(|c: char| !is_id(c)).unwrap_or(rest.len());
    Some(&rest[..end]).filter(|id| !id.is_empty())
}

fn is_id(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '-' | '_')
}
/// Safe to use in a file name.
pub fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len()) && id.chars().all(is_id)
}

/// The text of an agent's report, without the frame it may arrive in.
pub fn report(text: &str) -> String {
    words::hand_back(text).unwrap_or_else(|| text.trim().to_owned())
}
