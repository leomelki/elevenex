//! What Codex wants to know from a person.

use super::Stream;
use crate::{asks, live::Pending, memory::Extra, translate, wire::ThreadItem};
use base::Millis;
use harness::{AskKind, Event};
use serde_json::{Value, json, value::RawValue};
use std::sync::Arc;

impl Stream {
    pub(super) async fn questions(
        &mut self,
        turn: &str,
        item: &ThreadItem,
        at: Millis,
        agent: Option<&str>,
    ) {
        if self.live.wanted.lock().managed.is_some() {
            return;
        }
        let asked = item.questions.as_deref().filter(|asked| !asked.is_empty());
        let (Some("async"), Some(asked)) = (item.delivery.as_deref(), asked) else { return };
        let id: Arc<str> = format!("{}-{turn}/{}", self.ask_prefix, item.id).into();
        let thread = agent.unwrap_or(&self.live.thread).to_owned();
        let (mut ask, shape) = asks::later(id.clone(), at, &thread, asked);
        ask.agent_id = agent.map(Into::into);
        let pending = Pending { request: None, thread, shape, extra: None };
        self.live.asks.lock().insert(id, pending);
        self.events.send(Event::Asked(ask)).await;
    }

    pub(super) async fn asked(&mut self, request: Box<RawValue>, method: &str, params: &[u8]) {
        if self.live.wanted.lock().managed.is_some() {
            // No provider permission, link, or implicit follow-up prompt is
            // authorized by an Inbox product decision. Managed questions use
            // the host's scoped ask tool.
            let link = self.live.link().clone();
            self.live.life.spawn(async move {
                link.decline(&request, "Inbox does not grant native approvals.").await;
            });
            return;
        }
        let id: Arc<str> = format!("{}-{}", self.ask_prefix, request.get()).into();
        let changes = |item: &str| self.changes.get(item).cloned();
        let Some((mut ask, shape)) = asks::read(id.clone(), method, params, changes) else {
            let link = self.live.link().clone();
            let method = method.to_owned();
            self.live.life.spawn(async move {
                tracing::warn!(method, "Codex asked for something Elevenex does not offer");
                link.decline(&request, "Elevenex does not support this request.").await;
            });
            return;
        };
        let thread = ask.agent_id.take().unwrap_or_default();
        let from_agent = *thread != *self.live.thread;
        let mut extra = None;
        if let (AskKind::Questions { .. }, Some((turn, item)), "item/tool/requestUserInput") =
            (&ask.kind, ask.call_id.as_deref().and_then(translate::split_id), method)
            && !from_agent
        {
            let input: Value = serde_json::from_slice(params).unwrap_or_default();
            let input = json!({ "questions": input["questions"] });
            let question = Extra::call(turn, item, ask.at, "request_user_input", input);
            for item in question.items() {
                self.events.item(item).await;
            }
            extra = Some(question);
        }
        ask.agent_id = from_agent.then(|| thread.clone());
        let pending = Pending { request: Some(request), thread: thread.to_string(), shape, extra };
        self.live.asks.lock().insert(id, pending);
        self.events.send(Event::Asked(ask)).await;
    }

    /// Codex no longer waits for this. Also said of what we answered.
    pub(super) async fn withdrawn(&mut self, request: Option<&RawValue>) {
        let Some(request) = request else { return };
        let id: Arc<str> = format!("{}-{}", self.ask_prefix, request.get()).into();
        let pending = self.live.asks.lock().remove(&id);
        if let Some(pending) = pending {
            self.withdraw(id, pending).await;
        }
    }
    pub(super) async fn withdraw_from(&mut self, thread: &str) {
        let gone: Vec<_> = {
            let mut asks = self.live.asks.lock();
            let waits = |pending: &Pending| pending.request.is_some() && pending.thread == thread;
            let ids: Vec<_> =
                asks.iter().filter(|(_, one)| waits(one)).map(|(id, _)| id.clone()).collect();
            ids.into_iter().filter_map(|id| asks.remove(&id).map(|one| (id, one))).collect()
        };
        for (id, pending) in gone {
            self.withdraw(id, pending).await;
        }
    }
    async fn withdraw(&mut self, id: Arc<str>, pending: Pending) {
        if let Some(question) = pending.extra {
            self.keep(question.ended(Millis::now(), "Not answered.".into(), true)).await;
        }
        self.events.send(Event::Withdrawn { id }).await;
    }
}
