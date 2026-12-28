//! What reaches a conversation, in the order it happened.

use crate::live::Inner;
use bytes::Bytes;
use serde_json::value::RawValue;
use std::{sync::Arc, time::Duration};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};

/// Unread messages one conversation may hold, in KiB.
const ROOM: usize = 16 * 1024;
/// How long one conversation may hold up the others once its inbox is full.
const PATIENCE: Duration = Duration::from_secs(60);

/// What a conversation is told about.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Topic {
    ItemStarted,
    ItemCompleted,
    MessageDelta,
    PlanDelta,
    SummaryDelta,
    SummaryPart,
    ReasoningDelta,
    TurnStarted,
    TurnCompleted,
    TurnPlan,
    TurnError,
    TokenUsage,
    Rerouted,
    ThreadStarted,
    ThreadStatus,
    ThreadSettings,
    ThreadClosed,
    AskResolved,
}
impl Topic {
    pub fn of(method: &str) -> Option<Self> {
        Some(match method {
            "item/started" => Self::ItemStarted,
            "item/completed" => Self::ItemCompleted,
            "item/agentMessage/delta" => Self::MessageDelta,
            "item/plan/delta" => Self::PlanDelta,
            "item/reasoning/summaryTextDelta" => Self::SummaryDelta,
            "item/reasoning/summaryPartAdded" => Self::SummaryPart,
            "item/reasoning/textDelta" => Self::ReasoningDelta,
            "turn/started" => Self::TurnStarted,
            "turn/completed" => Self::TurnCompleted,
            "turn/plan/updated" => Self::TurnPlan,
            "error" => Self::TurnError,
            "thread/tokenUsage/updated" => Self::TokenUsage,
            "model/rerouted" => Self::Rerouted,
            "thread/started" => Self::ThreadStarted,
            "thread/status/changed" => Self::ThreadStatus,
            "thread/settings/updated" => Self::ThreadSettings,
            "thread/closed" | "thread/deleted" => Self::ThreadClosed,
            "serverRequest/resolved" => Self::AskResolved,
            _ => return None,
        })
    }
}

/// What arrives in a conversation's inbox, in the order it happened.
#[derive(Debug)]
pub enum Message {
    Note {
        topic: Topic,
        params: Bytes,
        _room: OwnedSemaphorePermit,
    },
    /// Codex waits for our answer.
    Ask {
        id: Box<RawValue>,
        method: Box<str>,
        params: Bytes,
        _room: OwnedSemaphorePermit,
    },
    /// How our `turn/start` went, in order with what followed from it. `None`
    /// when no turn is known to have started.
    TurnReply(Option<String>),
    /// From the conversation to itself.
    Inner(Inner),
    /// The process is gone, or could not wait for us any longer.
    Down(&'static str),
}

/// The receiving end is one conversation. Bounded by size, not by count.
#[derive(Clone, Debug)]
pub struct Inbox {
    queue: mpsc::UnboundedSender<Message>,
    room: Arc<Semaphore>,
}
impl Inbox {
    pub fn new() -> (Self, mpsc::UnboundedReceiver<Message>) {
        let (queue, receiver) = mpsc::unbounded_channel();
        (Self { queue, room: Arc::new(Semaphore::new(ROOM)) }, receiver)
    }
    /// For the few small messages that must not wait.
    pub fn push(&self, message: Message) -> bool {
        self.queue.send(message).is_ok()
    }
    /// For what Codex says, which can be a lot. Waits while the conversation
    /// is far behind: that slows Codex down instead of filling our memory. It
    /// slows it down for everyone, so not for long. False if undelivered.
    pub async fn deliver(
        &self,
        params: Bytes,
        message: impl FnOnce(Bytes, OwnedSemaphorePermit) -> Message,
    ) -> bool {
        let size = u32::try_from((params.len() / 1024 + 1).min(ROOM)).unwrap_or(1);
        let room = self.room.clone().acquire_many_owned(size);
        match tokio::time::timeout(PATIENCE, room).await {
            Ok(Ok(room)) => self.push(message(params, room)),
            _ => {
                self.push(Message::Down("Elevenex could not keep up with this conversation."));
                false
            }
        }
    }
    pub fn is_closed(&self) -> bool {
        self.queue.is_closed()
    }
    pub fn same(&self, other: &Self) -> bool {
        self.queue.same_channel(&other.queue)
    }
}
