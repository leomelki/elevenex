//! One question, one answer. Nothing is saved and nothing else can happen.

use crate::{
    catalog,
    inbox::{Inbox, Message, Topic},
    link::Hook,
    server::{Lease, Server},
    wire::{ItemKind, Note, Opened, ThreadItem, TurnReply, lenient},
};
use base::{Error, Life, Result};
use harness::{Catalog, OneShot};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{sync::mpsc, time::Instant};

/// Without it Codex sends the instructions for a coding agent: 15,000 tokens.
const INSTRUCTIONS: &str = "Answer with text only. You have no tools.";

pub async fn complete(
    server: &Server,
    life: &Life,
    catalog: &Catalog,
    request: OneShot,
) -> Result<String> {
    let deadline = Instant::now() + request.limit;
    let late = || Error::timeout("Codex did not answer in time.").code("codex-timeout");
    tokio::time::timeout_at(deadline, answer(server, life, catalog, &request, deadline))
        .await
        .unwrap_or_else(|_| Err(late()))
}

async fn answer(
    server: &Server,
    life: &Life,
    catalog: &Catalog,
    request: &OneShot,
    deadline: Instant,
) -> Result<String> {
    let nothing = || Error::unavailable("Codex has no model to use.");
    let (model, effort) = match &request.model {
        Some(model) => (model.as_str(), None),
        None => catalog::small(catalog).ok_or_else(nothing)?,
    };
    let lease = server.lease().await?;
    let quiet = catalog::defaults(&lease, &request.cwd).await?.quiet();
    let (inbox, mut messages) = Inbox::new();
    let params = json!({
        "cwd": request.cwd,
        "model": model,
        "ephemeral": true,
        "sandbox": "read-only",
        "approvalPolicy": "never",
        // No environment, no shell.
        "environments": [],
        "baseInstructions": INSTRUCTIONS,
        "config": quiet,
    });
    let limit = deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
    let opened: Opened =
        lease.call_with("thread/start", params, Hook::Adopt(inbox.clone()), limit).await?;
    // From here on the thread is put away however this ends, even dropped.
    let thread = opened.thread.id;
    let mut open = Open { lease: lease.clone(), life: life.clone(), thread, turn: None, inbox };
    let params = json!({
        "threadId": open.thread,
        "input": [{ "type": "text", "text": request.prompt, "text_elements": [] }],
        "effort": effort,
    });
    let started: TurnReply = lease.call("turn/start", params).await?;
    open.turn = Some(started.turn.id);
    let answer = read(&mut messages).await;
    open.turn = None;
    answer
}

async fn read(messages: &mut mpsc::UnboundedReceiver<Message>) -> Result<String> {
    let mut text = None;
    let failed = |message: String| Err(Error::unavailable(message).code("codex-failed"));
    while let Some(message) = messages.recv().await {
        let (topic, note) = match message {
            Message::Note { topic, params, .. } => (topic, serde_json::from_slice::<Note>(&params)),
            Message::Down(reason) => return failed(reason.to_owned()),
            _ => continue,
        };
        match (topic, note) {
            (Topic::ItemCompleted, Ok(Note { item: Some(item), .. })) => {
                let item = lenient::<ThreadItem>(&item);
                if let Some(item) = item.filter(|item| item.kind == ItemKind::AgentMessage) {
                    text = item.text;
                }
            }
            (Topic::TurnCompleted, Ok(Note { turn: Some(turn), .. })) => {
                return match text.filter(|text| !text.trim().is_empty()) {
                    Some(text) if turn.status == "completed" => Ok(text),
                    _ => failed(crate::translate::failure(&turn)),
                };
            }
            _ => {}
        }
    }
    failed("Codex stopped before it answered.".into())
}

struct Open {
    lease: Lease,
    life: Life,
    thread: String,
    turn: Option<String>,
    inbox: Inbox,
}
impl Drop for Open {
    fn drop(&mut self) {
        self.lease.unroute(&self.inbox);
        let lease = self.lease.clone();
        let (thread, turn) = (std::mem::take(&mut self.thread), self.turn.take());
        self.life.spawn(async move {
            if let Some(turn) = turn {
                let params = json!({ "threadId": thread, "turnId": turn });
                let _ = lease.call::<Value>("turn/interrupt", params).await;
            }
            let _ = lease.call::<Value>("thread/unsubscribe", json!({ "threadId": thread })).await;
        });
    }
}
