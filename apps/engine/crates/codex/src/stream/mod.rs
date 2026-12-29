//! Turns what Codex says about one conversation into events, in order.
//!
//! One task per conversation owns this state. It never waits for Codex:
//! anything it wants to know is asked on the side and arrives in the inbox.

mod beside;
mod requests;
mod turn;

use crate::{
    inbox::{Message, Topic},
    live::{Inner, Live, TurnState},
    memory::{Extra, Memory},
    wire::{ItemKind, Note},
};
use base::{Error, Millis};
use bytes::Bytes;
use harness::{Event, Events, Item, Outcome, Phase, PlanUsage, Settings, Work};
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::Value;
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::{mpsc, watch},
    time::Instant,
};

/// Progress that changes many times a second is reported this often.
const BEAT: Duration = Duration::from_millis(300);

pub struct Stream {
    live: Arc<Live>,
    events: Events,
    memory: Memory,
    remembered: bool,
    /// Tells our requests from those of an earlier process with the same ids.
    ask_prefix: String,
    /// The last settings reported are not the ones asked for.
    differs: bool,
    turn: Option<Current>,
    /// Prompts whose message has not appeared yet.
    sent: Vec<Arc<str>>,
    starting: Option<Arc<str>>,
    /// The turn `turn/start` answered with, and the prompt it is for.
    ours: Option<(String, Arc<str>)>,
    /// What came after a turn started that may be ours, until that is known.
    held: Vec<Message>,
    open: FxHashMap<String, Open>,
    /// Proposed file changes by item, for the question whether to allow them.
    changes: FxHashMap<String, Value>,
    /// The call that started each agent, to keep its outcome up to date.
    spawned: FxHashMap<Arc<str>, Item>,
    listing: FxHashSet<String>,
    list_again: FxHashSet<String>,
    work: Vec<Work>,
    beat: Option<Instant>,
}

struct Current {
    id: String,
    /// Something other than housekeeping happened in it.
    busy: bool,
    retrying: bool,
}

/// An item that started and has not completed.
struct Open {
    turn: String,
    kind: ItemKind,
    phase: Option<Phase>,
    at: Millis,
    /// What was reported for it so far.
    shown: Option<Item>,
}

impl Stream {
    pub fn new(live: Arc<Live>, events: Events, memory: Memory) -> Self {
        Self {
            live,
            events,
            memory,
            remembered: true,
            ask_prefix: base::hex_token(4),
            differs: false,
            turn: None,
            sent: Vec::new(),
            starting: None,
            ours: None,
            held: Vec::new(),
            open: FxHashMap::default(),
            changes: FxHashMap::default(),
            spawned: FxHashMap::default(),
            listing: FxHashSet::default(),
            list_again: FxHashSet::default(),
            work: Vec::new(),
            beat: None,
        }
    }

    /// Runs until the conversation is closed, lost, or nobody listens.
    pub async fn run(
        mut self,
        settings: Settings,
        mut inbox: mpsc::UnboundedReceiver<Message>,
        mut plan: watch::Receiver<Option<PlanUsage>>,
    ) {
        self.bound().await;
        if settings != Settings::default() {
            self.events.send(Event::Settings(settings)).await;
        }
        plan.mark_changed();
        let end = loop {
            let beat = self.beat;
            tokio::select! {
                biased;
                () = self.events.closed() => break None,
                () = async { tokio::time::sleep_until(beat.unwrap_or_else(Instant::now)).await },
                    if beat.is_some() => self.flush().await,
                message = inbox.recv() => match message {
                    Some(Message::Down(reason)) => break Some(Err(reason)),
                    Some(Message::Inner(Inner::Finish)) => break Some(Ok(())),
                    Some(Message::Note { topic: Topic::ThreadClosed, params, .. })
                        if self.is_root(&params) =>
                    {
                        // Ours when closing, and then `Finish` follows.
                        if !self.live.closing() {
                            break Some(Err("Codex closed this conversation."));
                        }
                    }
                    Some(message) => self.receive(message).await,
                    None => break Some(Err("Codex stopped unexpectedly.")),
                },
                Ok(()) = plan.changed() => {
                    let usage = plan.borrow_and_update().clone();
                    if let Some(usage) = usage {
                        self.events.send(Event::Plan(usage)).await;
                    }
                }
            }
        };
        if let Some(end) = end {
            self.close(end).await;
        }
        self.live.ended.cancel();
        self.live.link().unroute(&self.live.inbox);
    }

    async fn close(&mut self, end: Result<(), &'static str>) {
        for message in std::mem::take(&mut self.held) {
            self.handle(message).await;
        }
        let asked: Vec<_> = self.live.asks.lock().drain().map(|(id, _)| id).collect();
        for id in asked {
            self.events.send(Event::Withdrawn { id }).await;
        }
        let working = self.turn.is_some() || !self.live.crew.lock().work().is_empty();
        self.live.turn.send_replace(TurnState::Idle);
        self.remember().await;
        if self.turn.take().is_some() {
            let outcome = match end {
                Ok(()) => Outcome::Interrupted,
                Err(reason) => Outcome::Failed { message: reason.to_owned() },
            };
            self.events.send(Event::TurnEnded { outcome }).await;
        }
        let closed = match end {
            Err(reason) if working => Err(Error::unavailable(reason).code("codex-stopped")),
            _ => Ok(()),
        };
        self.events.send(Event::Closed(closed)).await;
    }

    fn is_root(&self, params: &Bytes) -> bool {
        serde_json::from_slice::<Note>(params).is_ok_and(|note| note.thread_id == self.live.thread)
    }

    // Order

    async fn receive(&mut self, message: Message) {
        match message {
            Message::Inner(Inner::Sending(prompt)) => {
                self.starting = Some(prompt.clone());
                self.expect(prompt);
            }
            Message::TurnReply(turn) => {
                let prompt = self.starting.take();
                if let (Some(turn), Some(prompt)) = (turn.clone(), prompt) {
                    self.ours = Some((turn, prompt));
                }
                self.live.turn.send_if_modified(|state| {
                    let TurnState::Starting(access) = *state else { return false };
                    *state = turn.map_or(TurnState::Idle, |id| TurnState::Running { id, access });
                    true
                });
                for message in std::mem::take(&mut self.held) {
                    self.handle(message).await;
                }
                // A successful reply already identifies the running turn. Its
                // notification can arrive later, or be lost with the process.
                if self.turn.is_none()
                    && let Some((id, _)) = &self.ours
                {
                    self.turn_started(id.clone()).await;
                }
            }
            // Codex starts turns by itself too. Which one this is only the
            // reply to our request can tell, and it is on its way.
            Message::Note { topic: Topic::TurnStarted, ref params, .. }
                if self.starting.is_some() && self.held.is_empty() && self.is_root(params) =>
            {
                self.held.push(message);
            }
            message if !self.held.is_empty() => self.held.push(message),
            message => self.handle(message).await,
        }
    }

    fn expect(&mut self, prompt: Arc<str>) {
        // One that never appears, because Codex refused it, is forgotten.
        if self.sent.len() >= 32 {
            self.sent.remove(0);
        }
        self.sent.push(prompt);
    }

    async fn handle(&mut self, message: Message) {
        match message {
            Message::Note { topic, params, .. } => match serde_json::from_slice::<Note>(&params) {
                Ok(note) if note.thread_id == self.live.thread => self.main(topic, note).await,
                Ok(note) => self.agent(topic, note).await,
                Err(error) => tracing::warn!(?topic, %error, "unreadable Codex notification"),
            },
            Message::Ask { id, method, params, .. } => self.asked(id, &method, &params).await,
            Message::Inner(inner) => self.inner(inner).await,
            Message::TurnReply(_) | Message::Down(_) => {}
        }
    }

    async fn inner(&mut self, inner: Inner) {
        match inner {
            Inner::Steering(prompt) => self.expect(prompt),
            Inner::Answered(extra) => {
                if let Some(extra) = extra {
                    self.keep(extra).await;
                }
            }
            Inner::Terminals { thread, list } => {
                if let Some(list) = list {
                    self.live.crew.lock().set_terminals(&thread, list);
                }
                self.listing.remove(&thread);
                if self.list_again.remove(&thread) {
                    self.list_terminals(thread);
                }
                self.report_work().await;
            }
            Inner::Described(thread) => {
                self.live.crew.lock().describe(*thread);
                self.report_work().await;
            }
            Inner::ManagedEnd(outcome) => {
                self.events.send(Event::TurnEnded { outcome }).await;
            }
            Inner::Sending(_) | Inner::Finish => {}
        }
    }

    // What Codex does not save

    async fn keep(&mut self, extra: Extra) {
        for item in extra.items() {
            self.events.item(item).await;
        }
        self.memory.keep(extra);
        self.remembered = false;
    }
    async fn remember(&mut self) {
        if !std::mem::replace(&mut self.remembered, true) {
            self.bound().await;
        }
    }
    async fn bound(&self) {
        let native_id = self.live.thread.clone();
        self.events.send(Event::Bound { native_id, state: self.memory.state() }).await;
    }
}
