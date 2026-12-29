//! The turns of the main conversation and what happens in them.

use super::{Current, Open, Stream};
use crate::{
    crew,
    inbox::Topic,
    live::TurnState,
    memory::Extra,
    translate::{self, Place, ended_at, is_housekeeping, is_tool, settle},
    wire::{ItemKind, Note, ThreadItem, ThreadSettings, Turn, lenient},
};
use base::Millis;
use harness::{Body, Event, Item, ItemId, NoticeKind, Outcome, Settings, Tone, ToolKind};
use rustc_hash::FxHashSet;
use serde_json::json;

impl Stream {
    pub(super) async fn main(&mut self, topic: Topic, note: Note) {
        match topic {
            Topic::TurnStarted => {
                if let Some(turn) = note.turn {
                    self.turn_started(turn.id).await;
                }
            }
            Topic::TurnCompleted => {
                if let Some(turn) = note.turn {
                    self.turn_completed(&turn).await;
                }
            }
            Topic::ItemStarted => {
                let item = note.item.as_deref().and_then(lenient::<ThreadItem>);
                if let (Some(item), Some(turn)) = (item, note.turn_id) {
                    self.item_started(&turn, item).await;
                }
            }
            Topic::ItemCompleted => {
                let item = note.item.as_deref().and_then(lenient::<ThreadItem>);
                if let (Some(item), Some(turn)) = (item, note.turn_id) {
                    self.item_completed(&turn, item).await;
                }
            }
            Topic::MessageDelta
            | Topic::PlanDelta
            | Topic::SummaryDelta
            | Topic::ReasoningDelta => {
                if let (Some(item), Some(delta)) = (note.item_id, note.delta) {
                    self.delta(&item, delta).await;
                }
            }
            Topic::SummaryPart => {
                if note.summary_index.is_some_and(|index| index > 0)
                    && let Some(item) = note.item_id
                    && self.open.get(&item).is_some_and(|open| open.shown.is_some())
                {
                    self.delta(&item, "\n\n".into()).await;
                }
            }
            Topic::TurnPlan => {
                if let (Some(turn), Some(plan)) = (note.turn_id, note.plan) {
                    let now = Millis::now();
                    let known = self.memory.extras.iter();
                    let begun = known.rev().find(|old| old.turn == turn && old.id == "todo");
                    let begun = begun.map_or(now, |old| Millis(old.at));
                    let input = json!({ "plan": plan });
                    let list = Extra::call(&turn, "todo", begun, "update_plan", input);
                    self.keep(list.ended(now, String::new(), false)).await;
                }
            }
            Topic::TurnError => self.retrying(note).await,
            Topic::TokenUsage => {
                if let Some(usage) = note.token_usage.as_ref().and_then(crew::context) {
                    self.events.send(Event::Context(usage)).await;
                }
                self.model_answered(self.live.thread.clone());
            }
            Topic::Rerouted => {
                if let (Some(turn), Some(to)) = (note.turn_id, note.to_model) {
                    let from = note.from_model.unwrap_or_default();
                    let detail = format!("{from} → {to}");
                    let title = "Codex switched to another model";
                    let body = translate::notice(NoticeKind::Model, Tone::Warning, title, &detail);
                    let id = translate::item_id(&turn, "rerouted");
                    self.events.item(Item { id, at: Millis::now(), body }).await;
                    let settings = Settings { model: Some(Some(to)), ..Settings::default() };
                    self.differs = true;
                    self.events.send(Event::Settings(settings)).await;
                }
            }
            Topic::ThreadSettings => {
                self.settings(note.thread_settings).await;
            }
            Topic::AskResolved => self.withdrawn(note.request_id.as_deref()).await,
            Topic::ThreadStarted | Topic::ThreadStatus | Topic::ThreadClosed => {}
        }
    }

    pub(super) async fn turn_started(&mut self, id: String) {
        if self.turn.as_ref().is_some_and(|current| current.id == id) {
            return;
        }
        // Only now does Codex save the conversation.
        if std::mem::take(&mut self.memory.fresh) {
            self.bound().await;
        }
        let prompt = match self.ours.take() {
            Some((turn, prompt)) if turn == id => Some(prompt),
            other => {
                self.ours = other;
                None
            }
        };
        // A turn/start reply can precede this notification. Preserve the
        // original sandbox even if the person has changed modes meanwhile.
        let access = self.live.wanted.lock().access();
        self.live.turn.send_if_modified(|state| {
            if matches!(state, TurnState::Running { id: current, .. } if *current == id) {
                return false;
            }
            *state = TurnState::Running { id: id.clone(), access };
            true
        });
        self.turn = Some(Current { id, busy: false, retrying: false });
        self.events.send(Event::TurnStarted { prompt }).await;
    }

    async fn turn_completed(&mut self, turn: &Turn) {
        if self.turn.as_ref().is_none_or(|current| current.id != turn.id) {
            return;
        }
        self.recovered().await;
        self.flush().await;
        self.withdraw_from(&self.live.thread.clone()).await;
        // Codex saves an item when it completes. What did not complete is not
        // part of the conversation, except a command that still runs.
        let running: FxHashSet<ItemId> = {
            let crew = self.live.crew.lock();
            let commands = crew.commands(&self.live.thread);
            commands.filter(|one| one.process.is_some()).map(|one| one.item.clone()).collect()
        };
        let mut dropped = Vec::new();
        self.open.retain(|id, open| {
            let keep = running.contains(&translate::item_id(&open.turn, id));
            if !keep {
                dropped.push((id.clone(), open.shown.take()));
            }
            keep
        });
        for (id, shown) in dropped {
            self.live.crew.lock().command_ended(&self.live.thread, &id);
            self.live.running.lock().remove(&id);
            let Some(shown) = shown else { continue };
            // What someone was reading when they stopped it must not vanish.
            match Extra::unfinished(&shown).filter(|_| turn.status != "completed") {
                Some(answer) => self.keep(answer).await,
                None => {
                    self.events.send(Event::Remove { id: shown.id }).await;
                }
            }
        }
        if let Some(item) = translate::ending(turn, ended_at(turn)) {
            self.events.item(item).await;
        }
        self.remember().await;
        self.turn = None;
        self.live.turn.send_replace(TurnState::Idle);
        let outcome = match turn.status.as_str() {
            "interrupted" => Outcome::Interrupted,
            "failed" => Outcome::Failed { message: translate::failure(turn) },
            "completed" => Outcome::Done,
            _ => Outcome::Failed { message: "Codex did not confirm how the turn ended.".into() },
        };
        if self.live.wanted.lock().managed == Some(harness::ManagedAccess::Workspace) {
            self.live.end_managed(outcome);
            return;
        }
        self.events.send(Event::TurnEnded { outcome }).await;
        // Another model only stood in for this turn.
        self.settings(None).await;
        if !running.is_empty() || self.live.crew.lock().has_terminals(&self.live.thread) {
            self.list_terminals(self.live.thread.clone());
        }
    }

    async fn item_started(&mut self, turn: &str, item: ThreadItem) {
        self.recovered().await;
        self.meet(&self.live.thread.clone(), turn, &item).await;
        let current = self.turn.as_mut().filter(|current| current.id == turn);
        let first = current.is_some_and(|current| {
            let first = !current.busy;
            current.busy |= !is_housekeeping(item.kind);
            first
        });
        let at = item.started_at_ms.map_or_else(Millis::now, Millis);
        let mut shown = None;
        if is_tool(item.kind) || item.kind == ItemKind::UserMessage {
            shown = translate::opening(&item, Place { turn, first, live: true }, at);
        }
        match item.kind {
            ItemKind::CommandExecution => {
                self.live.crew.lock().command_started(&self.live.thread, turn, &item);
            }
            ItemKind::FileChange => {
                self.changes.insert(item.id.clone(), translate::changes(&item));
            }
            _ => {}
        }
        if let Some(shown) = &shown {
            if is_tool(item.kind) {
                self.live.running.lock().insert(item.id.clone(), shown.clone());
                self.live.touch();
            }
            self.events.item(shown.clone()).await;
        }
        if let (ItemKind::UserMessage, Some(client)) = (item.kind, item.client_id.as_deref())
            && let Some(index) = self.sent.iter().position(|prompt| **prompt == *client)
        {
            let prompt = self.sent.remove(index);
            let item = translate::item_id(turn, &item.id);
            self.events.send(Event::PromptSeen { prompt, item }).await;
        }
        let phase = translate::phase(&item);
        self.open
            .insert(item.id, Open { turn: turn.to_owned(), kind: item.kind, phase, at, shown });
    }

    async fn delta(&mut self, id: &str, text: String) {
        self.recovered().await;
        let Some(open) = self.open.get_mut(id) else { return };
        if let Some(shown) = &mut open.shown {
            let (Body::Assistant { text: known, .. } | Body::Thinking { text: known }) =
                &mut shown.body
            else {
                return;
            };
            known.push_str(&text);
            let id = shown.id.clone();
            self.events.send(Event::Append { id, text }).await;
            return;
        }
        // Nothing is shown before there is something to read.
        if text.trim().is_empty() {
            return;
        }
        let body = match open.kind {
            ItemKind::Reasoning => Body::Thinking { text },
            ItemKind::AgentMessage | ItemKind::Plan => {
                Body::Assistant { text, phase: open.phase, plan: open.kind == ItemKind::Plan }
            }
            _ => return,
        };
        let item = Item { id: translate::item_id(&open.turn, id), at: open.at, body };
        open.shown = Some(item.clone());
        self.events.item(item).await;
    }

    async fn item_completed(&mut self, turn: &str, item: ThreadItem) {
        self.recovered().await;
        self.meet(&self.live.thread.clone(), turn, &item).await;
        self.changes.remove(&item.id);
        self.live.running.lock().remove(&item.id);
        let open = self.open.remove(&item.id);
        if item.kind == ItemKind::UserMessage && open.is_some() {
            return;
        }
        let now = Millis::now();
        let end = item.completed_at_ms.map_or(now, Millis);
        let start = item.started_at_ms.map_or_else(|| open.as_ref().map_or(end, |o| o.at), Millis);
        if item.is("declined") {
            self.live.crew.lock().command_ended(&self.live.thread, &item.id);
            return self.keep(Extra::declined(turn, &item, start, end)).await;
        }
        let place = Place { turn, first: false, live: true };
        let shown = open.and_then(|open| open.shown);
        match translate::opening(&item, place, start) {
            Some(opening) if shown.as_ref() != Some(&opening) => self.report(opening).await,
            None => {
                if let Some(shown) = shown {
                    self.events.send(Event::Remove { id: shown.id }).await;
                }
            }
            Some(_) => {}
        }
        if let Some(outcome) = translate::outcome(&item, place, end) {
            self.events.item(outcome).await;
        }
        if item.kind == ItemKind::CommandExecution {
            let listed = self.live.crew.lock().command_ended(&self.live.thread, &item.id);
            if self.turn.as_ref().is_none_or(|current| current.id != turn) {
                self.live.late.lock().push(turn.to_owned());
            }
            self.live.touch();
            if listed {
                self.list_terminals(self.live.thread.clone());
            }
        }
        self.questions(turn, &item, end, None).await;
    }

    /// Report an item, and with news about an agent also the call that
    /// started it, so that the card shows how it went.
    async fn report(&mut self, item: Item) {
        let mut call = None;
        match &item.body {
            Body::Call(started) if started.kind == ToolKind::Agent => {
                if let Some(agent) = &started.agent {
                    self.spawned.insert(agent.id.clone(), item.clone());
                }
            }
            Body::Notice(notice) => {
                call = notice.inbound.as_ref().and_then(|news| {
                    let call = self.spawned.get_mut(news.agent_id.as_ref()?)?;
                    settle(call, news.delivery).then(|| call.clone())
                });
            }
            _ => {}
        }
        self.events.item(item).await;
        if let Some(call) = call {
            self.events.item(call).await;
        }
    }

    async fn retrying(&mut self, note: Note) {
        let (true, Some(error)) = (note.will_retry, note.error) else {
            // A failure without another try is repeated when the turn ends.
            return;
        };
        let Some(current) = self.turn.as_mut() else { return };
        current.retrying = true;
        let retry = translate::item_id(&current.id, "retry");
        // Codex starts the answer again, as another item.
        let texts = self.open.values_mut().filter(|open| is_text(open.kind));
        for shown in texts.filter_map(|open| open.shown.take()).collect::<Vec<_>>() {
            self.events.send(Event::Remove { id: shown.id }).await;
        }
        let attempt = error.message.strip_prefix("Reconnecting... ");
        let mut detail = match attempt.and_then(|count| count.split_once('/')) {
            Some((attempt, most)) => format!("Attempt {attempt} of {most}."),
            None => error.message.clone(),
        };
        if let Some(more) = &error.additional_details {
            detail = format!("{detail} {}", base::clip(more, 500).text);
        }
        let body =
            translate::notice(NoticeKind::Retry, Tone::Warning, "Trying again", detail.trim());
        self.events.item(Item { id: retry, at: Millis::now(), body }).await;
    }
    /// The trouble is over once anything else happens. Codex does not save it.
    async fn recovered(&mut self) {
        let Some(current) = self.turn.as_mut() else { return };
        if std::mem::take(&mut current.retrying) {
            let id = translate::item_id(&current.id, "retry");
            self.events.send(Event::Remove { id }).await;
        }
    }

    /// Say what is really used when that is not what was asked for, and again
    /// once it is. Without a report, what was asked for is used.
    async fn settings(&mut self, reported: Option<ThreadSettings>) {
        let settings = {
            let wanted = self.live.wanted.lock();
            let asked = Settings {
                model: Some(wanted.model().map(str::to_owned)),
                effort: Some(wanted.effort().map(str::to_owned)),
                fast: Some(wanted.selection.fast),
                permission_mode: None,
                plan: Some(wanted.plan),
            };
            let used = reported.map_or_else(
                || asked.clone(),
                |used| Settings {
                    model: Some(Some(used.model)),
                    effort: Some(used.effort),
                    fast: Some(used.service_tier.is_some_and(|tier| tier != "default")),
                    permission_mode: None,
                    plan: Some(used.collaboration_mode.is_some_and(|mode| mode.mode == "plan")),
                },
            );
            let differs = used != asked;
            (std::mem::replace(&mut self.differs, differs) || differs).then_some(used)
        };
        if let Some(settings) = settings {
            self.events.send(Event::Settings(settings)).await;
        }
    }
}

/// Items that arrive a piece at a time.
fn is_text(kind: ItemKind) -> bool {
    matches!(kind, ItemKind::AgentMessage | ItemKind::Plan | ItemKind::Reasoning)
}
