//! Subagents, commands left running, and progress that is reported in beats.

use super::{BEAT, Stream};
use crate::{
    inbox::Topic,
    translate,
    wire::{ItemKind, Note, ThreadItem, lenient},
};
use base::Millis;
use harness::Event;
use tokio::time::Instant;

impl Stream {
    pub(super) async fn agent(&mut self, topic: Topic, note: Note) {
        let id = note.thread_id;
        let mut now = false;
        match topic {
            Topic::TurnStarted => {
                if let Some(turn) = note.turn {
                    self.live.crew.lock().turn_started(&id, &turn.id);
                    now = true;
                }
            }
            Topic::TurnCompleted => {
                if let Some(turn) = note.turn {
                    self.live.crew.lock().turn_ended(&id, &turn.status);
                    self.withdraw_from(&id).await;
                    let commands = self.live.crew.lock().commands(&id).next().is_some();
                    if commands {
                        self.list_terminals(id);
                    }
                    now = true;
                }
            }
            Topic::ThreadStatus => {
                if let Some(status) = note.status {
                    self.live.crew.lock().status(&id, &status);
                    now = true;
                }
            }
            Topic::ItemStarted | Topic::ItemCompleted => {
                let begins = topic == Topic::ItemStarted;
                let item = note.item.as_deref().and_then(lenient::<ThreadItem>);
                if let (Some(item), Some(turn)) = (item, note.turn_id) {
                    self.agent_item(&id, &turn, &item, begins).await;
                }
            }
            Topic::TokenUsage => {
                if let Some(usage) = note.token_usage {
                    self.live.crew.lock().usage(&id, &usage);
                }
                self.model_answered(id);
            }
            Topic::AskResolved => self.withdrawn(note.request_id.as_deref()).await,
            _ => return,
        }
        if now {
            self.report_work().await;
        } else {
            self.beat.get_or_insert_with(|| Instant::now() + BEAT);
        }
    }

    async fn agent_item(&mut self, id: &str, turn: &str, item: &ThreadItem, begins: bool) {
        self.meet(id, turn, item).await;
        self.live.crew.lock().step(id, item, begins);
        match (item.kind, begins) {
            (ItemKind::CommandExecution, true) => {
                self.live.crew.lock().command_started(id, turn, item);
            }
            (ItemKind::CommandExecution, false) => {
                if self.live.crew.lock().command_ended(id, &item.id) {
                    self.list_terminals(id.to_owned());
                }
            }
            (ItemKind::FileChange, true) => {
                self.changes.insert(item.id.clone(), translate::changes(item));
            }
            (ItemKind::FileChange, false) => {
                self.changes.remove(&item.id);
            }
            (ItemKind::AgentMessage, false) => {
                self.questions(turn, item, Millis::now(), Some(id)).await;
            }
            _ => {}
        }
    }

    pub(super) async fn meet(&mut self, thread: &str, turn: &str, item: &ThreadItem) {
        let new = self.live.crew.lock().meet(thread, turn, item);
        if new.is_empty() {
            return;
        }
        for agent in new {
            self.live.describe(agent);
        }
        self.report_work().await;
    }

    /// The model has its answers, so commands still open were left running.
    pub(super) fn model_answered(&mut self, thread: String) {
        if self.live.crew.lock().detach_commands(&thread) {
            self.list_terminals(thread);
        }
    }

    /// One list at a time per thread, so that an older one never wins.
    pub(super) fn list_terminals(&mut self, thread: String) {
        if self.listing.insert(thread.clone()) {
            self.live.refresh_terminals(thread);
        } else {
            self.list_again.insert(thread);
        }
    }

    pub(super) async fn report_work(&mut self) {
        let work = self.live.crew.lock().work();
        if work != self.work {
            self.work.clone_from(&work);
            self.events.send(Event::Work(work)).await;
        }
    }

    pub(super) async fn flush(&mut self) {
        self.beat = None;
        self.report_work().await;
    }
}
