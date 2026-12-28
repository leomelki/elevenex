//! Reading back what the engine wrapped around a prompt.

use crate::{
    text::{cut, line},
    wire::{MentionRef, Selection, Sender, SessionRef, Update},
};
use base::{Millis, SessionId, TaskId, clip_utf16};
use harness::{Body, Item, UserMessage};
use session::{Brief, Envelope, Outcome, Purpose};

const TITLE: usize = 300;
const REPLY: usize = 16_000;
const MENTIONS: usize = 8;

/// Whether this item opens a new exchange in the conversation. The desktop
/// groups by the same rule: a message from another agent that joined running
/// work belongs to that work, a person's always stands on its own.
pub fn starts(item: &Item) -> bool {
    match &item.body {
        Body::User(message) => !message.steered || !is_message(&message.text),
        _ => false,
    }
}

/// From another conversation, or news about delegated work.
fn is_message(text: &str) -> bool {
    if !text.starts_with("<elevenex-") {
        return false;
    }
    let envelope = Envelope::decode(text);
    !envelope.updates.is_empty()
        || envelope.from.is_some_and(|from| from.purpose == Purpose::Message)
}

/// What a prompt shows, taken out of its envelope.
pub struct Prompt {
    pub envelope: Envelope,
    pub sender: Option<Sender>,
}

impl Prompt {
    pub fn read(text: &str, steered: bool) -> Self {
        let mut envelope = Envelope::decode(text);
        let sender = sender(&envelope, steered);
        if envelope.text.is_empty() && !envelope.updates.is_empty() {
            envelope.text = summary(&envelope);
        }
        Self { envelope, sender }
    }
    pub fn of(message: &UserMessage) -> Self {
        Self::read(&message.text, message.steered)
    }
    pub fn editable(&self, message: &UserMessage, can_edit: bool) -> bool {
        message.editable
            && can_edit
            && self.sender.is_none()
            && !self.envelope.text.trim().is_empty()
    }
    pub fn mentions(&self) -> Vec<MentionRef> {
        let mut found: Vec<MentionRef> = Vec::new();
        for mention in &self.envelope.mentions {
            let session_id = mention.session;
            if found.len() < MENTIONS && !found.iter().any(|known| known.session_id == session_id) {
                let title = line(&mention.title, 1000);
                let title = title.unwrap_or_else(|| format!("Session {session_id}"));
                found.push(MentionRef { session_id, title });
            }
        }
        found
    }
}

fn sender(envelope: &Envelope, steered: bool) -> Option<Sender> {
    let updates: Vec<Update> = envelope.updates.iter().take(session::UPDATES).map(update).collect();
    if let Some(from) = &envelope.from {
        let message = from.purpose == Purpose::Message;
        let uuid = |id: &&String| {
            id.len() == 36 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
        };
        return Some(Sender {
            message_id: Some(&from.id).filter(uuid).cloned(),
            purpose: if message { "message" } else { "assignment" },
            session: SessionRef {
                selection: selection(&from.harness, from.model.as_ref(), from.effort.as_ref()),
                session_id: from.session,
                task_id: from.task,
                title: from.title.as_deref().and_then(|title| line(title, TITLE)),
            },
            starts_turn: message && !steered,
            updates: if message { updates } else { vec![] },
        });
    }
    // News comes from the engine. It is addressed from the first one it is about.
    let session = updates.first()?.session.clone();
    Some(Sender { message_id: None, purpose: "message", session, starts_turn: !steered, updates })
}

fn update(update: &session::Update) -> Update {
    let reply = clip_utf16(&update.reply, REPLY);
    let decision = update.outcome == Outcome::Decision;
    let shown = !decision && !reply.text.is_empty();
    Update {
        assignment_id: Some(update.assignment).filter(|id| *id > 0),
        outcome: outcome(update.outcome),
        reply: shown.then(|| reply.text.to_owned()),
        session: SessionRef {
            selection: None,
            session_id: update.session,
            task_id: None,
            title: update.title.as_deref().and_then(|title| line(title, TITLE)),
        },
        truncated: shown && (update.cut || reply.cut),
    }
}

fn outcome(outcome: Outcome) -> &'static str {
    match outcome {
        Outcome::Done => "completed",
        // The contract has no word for work that was called off.
        Outcome::Failed | Outcome::Cancelled => "failed",
        Outcome::Decision => "decision",
    }
}

/// A message made of news alone still needs words where only text is shown, as
/// in the queue.
fn summary(envelope: &Envelope) -> String {
    let lines = envelope.updates.iter().map(|update| {
        let name = update.title.as_deref().and_then(|title| line(title, TITLE));
        let name = name.unwrap_or_else(|| format!("Session {}", update.session));
        match update.outcome {
            Outcome::Done => format!("{name} finished."),
            Outcome::Failed => format!("{name} failed."),
            Outcome::Cancelled => format!("{name} was cancelled."),
            Outcome::Decision => format!("{name} needs a decision."),
        }
    });
    lines.collect::<Vec<_>>().join("\n")
}

pub fn selection(
    provider: &str,
    model: Option<&String>,
    effort: Option<&String>,
) -> Option<Selection> {
    Some(Selection {
        effort: effort.map(|effort| cut(effort, 80)),
        model: model.map(|model| cut(model, 160)),
        provider: line(provider, 80)?,
    })
}

pub fn reference(brief: &Brief) -> SessionRef {
    SessionRef {
        selection: selection(
            &brief.harness,
            brief.selection.model.as_ref(),
            brief.selection.effort.as_ref(),
        ),
        session_id: brief.id,
        task_id: Some(brief.task),
        title: brief.name.as_deref().and_then(|name| line(name, TITLE)),
    }
}

/// A reference known only by its id.
pub fn bare(session_id: SessionId, task_id: Option<TaskId>) -> SessionRef {
    SessionRef { selection: None, session_id, task_id, title: None }
}

/// JavaScript has to be able to read it as a date.
pub fn is_time(at: Millis) -> bool {
    (0..=8_640_000_000_000_000).contains(&at.0)
}
