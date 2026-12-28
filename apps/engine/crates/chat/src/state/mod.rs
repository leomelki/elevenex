//! What the desktop shows around the messages: who answers, with which settings,
//! what waits and what runs. `SessionChatState` in the contract.

mod catalog;
mod delegates;
mod presets;
mod work;

pub use catalog::{CatalogReply, catalog};
pub use delegates::{Family, Progress};
pub use presets::{PresetDefault, default_harness, defaults};
pub use work::{Agents, Signal, signals, status as work_status, work_id};

use crate::{
    project::{Prompt, Shown},
    text::{cut, short_json},
    wire::{MediaRef, MentionRef, ROW_TEXT, Sender},
};
use base::Millis;
use harness::{Ask, AskKind, Catalog, Harness, Info, QuotaStatus};
use serde::Serialize;
use session::{CompletionKind, Phase, Presets, PromptState, Queued, Snapshot};
use std::{path::PathBuf, sync::Arc};

/// Everything the state is worked out from.
pub struct Inputs<'a> {
    pub snapshot: &'a Snapshot,
    pub harnesses: &'a [Arc<dyn Harness>],
    pub info: &'a Info,
    pub catalog: Option<&'a Catalog>,
    pub presets: &'a Presets,
    pub presets_revision: i64,
    pub family: &'a Family,
    /// What the agent's runtime reported lately, newest first.
    pub signals: &'a [Signal],
    /// The prompt being worked on.
    pub active: Option<&'a str>,
    /// Names the history shown. Another one means it was rewritten.
    pub history: Option<&'a str>,
    /// The prompt whose delivery was settled last.
    pub settled: Option<&'a str>,
    pub uploads: &'a [PathBuf],
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    #[serde(skip_serializing_if = "Option::is_none")]
    history_rewrite: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    settled_delivery_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    active_prompt_id: Option<String>,
    #[serde(skip_serializing_if = "crate::wire::is_false")]
    awaiting_prompt: bool,
    unseen_completion_at: Option<Millis>,
    /// The agent can be shown pictures.
    images: bool,
    presets: Vec<presets::PresetRef>,
    preset_default: PresetDefault,
    provider: String,
    providers: Vec<Named>,
    provider_locked: bool,
    controls: Controls,
    fast: bool,
    phase: &'static str,
    can_interrupt: bool,
    can_steer: bool,
    error: Option<String>,
    model: Option<String>,
    models: Vec<catalog::ModelRef>,
    reasoning: Option<String>,
    plan: bool,
    permission_mode: Option<String>,
    permission_modes: Vec<&'static str>,
    #[serde(skip_serializing_if = "crate::wire::is_false")]
    full_auto_until_turn_end: bool,
    context: Option<Context>,
    plan_usage: Option<PlanUsage>,
    model_quota: Option<ModelQuota>,
    queue: Vec<Waiting>,
    /// Why nothing in the queue starts by itself. Left out while it does.
    #[serde(skip_serializing_if = "Option::is_none")]
    queue_held: Option<&'static str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    undelivered: Vec<Undelivered>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    dispatching_prompts: Vec<Dispatching>,
    permission: Option<Permission>,
    question: Option<Question>,
    work: work::Work,
    /// Agents that this one started can be opened, also finished ones.
    native_agent_inspection: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    delegation: Option<delegates::Delegation>,
}

#[derive(Debug, Serialize)]
struct Named {
    id: String,
    label: String,
}
#[derive(Debug, Serialize)]
struct Controls {
    plan: bool,
    reasoning: bool,
    fast: bool,
}
/// How full the agent's context is.
#[derive(Clone, Copy, Debug, Serialize)]
pub struct Context {
    tokens: u64,
    limit: u64,
    percentage: u64,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlanUsage {
    provider: String,
    plan_name: Option<String>,
    status: &'static str,
    windows: Vec<UsageWindow>,
    updated_at: Millis,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UsageWindow {
    id: String,
    label: String,
    remaining_percentage: f64,
    /// Unix seconds.
    resets_at: Option<i64>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelQuota {
    provider: String,
    tier: Option<String>,
    models: Vec<Quota>,
    updated_at: Millis,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Quota {
    id: String,
    label: String,
    remaining_percentage: Option<f64>,
    exhausted: bool,
    resets_at: Option<i64>,
}
#[derive(Debug, Serialize)]
struct Waiting {
    id: String,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    sender: Option<Sender>,
}
/// A message that the agent does not have, or may not have.
#[derive(Debug, Serialize)]
struct Undelivered {
    #[serde(flatten)]
    message: Waiting,
    state: &'static str,
    /// In words for a person.
    reason: String,
}
#[derive(Debug, Serialize)]
struct Dispatching {
    id: String,
    text: String,
    timestamp: Millis,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    media: Vec<MediaRef>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    mentions: Vec<MentionRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sender: Option<Sender>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Permission {
    id: String,
    title: String,
    description: String,
    input: String,
    allow_always: bool,
}
#[derive(Debug, Serialize)]
struct Question {
    id: String,
    message: String,
    questions: Vec<QuestionPart>,
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    decision: Option<Decision>,
}
#[derive(Debug, Serialize)]
struct QuestionPart {
    id: String,
    question: String,
    multiple: bool,
    options: Vec<Choice>,
}
#[derive(Debug, Serialize)]
struct Choice {
    label: String,
    detail: String,
}
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Decision {
    Confirm { title: String, source: String, description: String },
    Unsupported,
}

pub fn state(from: &Inputs<'_>) -> State {
    let (now, can) = (from.snapshot, from.info.can);
    let blocked = now.blocked_on().is_some();
    let busy = now.turn.phase != Phase::Idle;
    let phase = match (blocked, busy) {
        (true, _) => "waiting",
        (_, true) => "running",
        _ if now.error.is_some() => "error",
        _ => "idle",
    };
    let active = from.active.filter(|id| (blocked || busy) && id.len() <= 1000);
    let mut room = QUEUE_TEXT;
    let undelivered = now.undelivered.iter().take(20).map(|entry| Undelivered {
        message: waiting(&entry.prompt, &mut room),
        state: if entry.state == PromptState::Failed { "failed" } else { "unconfirmed" },
        reason: cut(&entry.reason, 1000),
    });
    let undelivered = undelivered.collect();
    let queue = now.queue.iter().take(50).map(|prompt| waiting(prompt, &mut room)).collect();
    // The one that has waited longest and holds up the agent comes first.
    let ask = now.blocked_on().or(now.asks.first());
    let selection = &now.settings.selection;
    let plan = now.reported.plan.unwrap_or(now.settings.plan);
    let permission_mode =
        now.reported.permission_mode.as_ref().or(now.settings.permission_mode.as_ref());
    let model = now.reported.model.clone().unwrap_or_else(|| selection.model.clone());
    let models = from.catalog.map(|catalog| catalog::models(catalog, can)).unwrap_or_default();
    State {
        history_rewrite: from.history.map(str::to_owned),
        settled_delivery_id: from.settled.map(str::to_owned),
        active_prompt_id: active.map(str::to_owned),
        awaiting_prompt: phase == "running"
            && active.is_none()
            && now.turn.prompt.is_some()
            && now.turn.item.is_none(),
        unseen_completion_at: now.completion.filter(|over| !over.seen).map(|over| over.at),
        images: can.images,
        presets: presets::list(from.presets, from.harnesses, from.catalog),
        preset_default: defaults(from.presets, from.presets_revision),
        provider: from.info.id.to_owned(),
        providers: from
            .harnesses
            .iter()
            .map(|harness| harness.info())
            .take(32)
            .map(named)
            .collect(),
        provider_locked: now.started || now.archived || busy || !now.queue.is_empty(),
        controls: Controls { plan: can.plan, reasoning: can.effort, fast: can.fast },
        fast: now.reported.fast.unwrap_or(selection.fast),
        phase,
        can_interrupt: busy,
        can_steer: can.steer,
        error: now.error.as_deref().map(|error| cut(error, 1000)),
        model: model.map(|model| cut(&from.known_name(model), 1000)),
        models,
        reasoning: now.reported.effort.clone().unwrap_or_else(|| selection.effort.clone()),
        plan,
        full_auto_until_turn_end: now.turn_keeps_full_access
            && (plan || permission_mode.map(String::as_str) != Some(harness::UNRESTRICTED)),
        permission_mode: permission_mode.cloned(),
        permission_modes: from.info.permission_modes.iter().copied().take(20).collect(),
        context: now.context.and_then(context),
        plan_usage: from.plan_usage(),
        model_quota: from.model_quota(),
        queue,
        queue_held: held(now),
        undelivered,
        dispatching_prompts: now
            .sent
            .iter()
            .take(8)
            .map(|prompt| dispatching(prompt, from.uploads))
            .collect(),
        permission: ask.and_then(permission),
        question: ask.and_then(question),
        work: work::work(now, from.info, from.family, from.signals),
        native_agent_inspection: can.agents,
        delegation: from.family.delegation(now),
    }
}

impl Inputs<'_> {
    /// Agents may report a model under a longer name than it was chosen by.
    fn known_name(&self, model: String) -> String {
        let models = self.catalog.map(|catalog| catalog.models.as_slice()).unwrap_or_default();
        if models.iter().any(|known| known.id == model) {
            return model;
        }
        let known = models.iter().find(|known| known.resolved.as_ref() == Some(&model));
        known.map_or(model, |known| known.id.clone())
    }

    fn plan_usage(&self) -> Option<PlanUsage> {
        let usage = self.snapshot.plan_usage.as_ref()?;
        // The contract knows subscriptions of these two only.
        if !matches!(self.info.id, "codex" | "claude") {
            return None;
        }
        let mut windows: Vec<UsageWindow> = Vec::new();
        for window in &usage.windows {
            let (id, label) = (cut(&window.id, 100), cut(&window.label, 100));
            let known = windows.iter().any(|known| known.id == id);
            if windows.len() < 8 && !known && !id.is_empty() && !label.is_empty() {
                let remaining_percentage = percentage(window.remaining);
                let resets_at = window.resets_at.and_then(seconds);
                windows.push(UsageWindow { id, label, remaining_percentage, resets_at });
            }
        }
        (!windows.is_empty()).then(|| PlanUsage {
            provider: self.info.id.to_owned(),
            plan_name: usage.plan.as_deref().map(|plan| cut(plan, 100)),
            status: match usage.status {
                QuotaStatus::Available => "available",
                QuotaStatus::Warning => "warning",
                QuotaStatus::Exhausted => "exhausted",
            },
            windows,
            updated_at: usage.at,
        })
    }

    fn model_quota(&self) -> Option<ModelQuota> {
        let quota = self.snapshot.model_quota.as_ref()?;
        let mut models: Vec<Quota> = Vec::new();
        for model in &quota.models {
            let id = cut(&model.model, 1000);
            if models.len() < 32 && !id.is_empty() && models.iter().all(|known| known.id != id) {
                let label = if model.label.is_empty() { &model.model } else { &model.label };
                models.push(Quota {
                    label: cut(label, 1000),
                    id,
                    remaining_percentage: model.remaining.map(percentage),
                    exhausted: model.exhausted,
                    resets_at: model.resets_at.and_then(seconds),
                });
            }
        }
        Some(ModelQuota {
            provider: self.info.id.to_owned(),
            tier: quota.tier.as_deref().map(|tier| cut(tier, 100)),
            models,
            updated_at: quota.at,
        })
    }
}

fn named(info: &Info) -> Named {
    Named { id: info.id.to_owned(), label: info.label.to_owned() }
}

fn percentage(value: f64) -> f64 {
    if value.is_finite() { value.clamp(0.0, 100.0) } else { 0.0 }
}
fn seconds(at: Millis) -> Option<i64> {
    Some(at.seconds()).filter(|at| (1..=8_640_000_000_000).contains(at))
}

pub fn context(usage: harness::ContextUsage) -> Option<Context> {
    let harness::ContextUsage { tokens, limit } = usage;
    let share = tokens.saturating_mul(100).checked_div(limit)?;
    Some(Context { tokens, limit, percentage: share.min(100) })
}

/// Prompts that wait start when the turn before them is over. After one that did
/// not end well a person looks first.
fn held(now: &Snapshot) -> Option<&'static str> {
    (now.paused && !now.queue.is_empty()).then(|| match now.completion.map(|over| over.kind) {
        _ if now.error.is_some() => "failed",
        Some(CompletionKind::Failed) => "failed",
        Some(CompletionKind::Interrupted) => "stopped",
        _ => "waiting",
    })
}

/// What all waiting messages may take together, so that the state always fits
/// into one update. Past it they are shown by their beginning.
const QUEUE_TEXT: usize = 256_000;
const BEGINNING: usize = 1_000;

fn waiting(prompt: &Queued, room: &mut usize) -> Waiting {
    let read = Prompt::read(&prompt.text, false);
    let text = cut(&read.envelope.text, ROW_TEXT.min(*room).max(BEGINNING));
    *room = room.saturating_sub(base::utf16_len(&text));
    Waiting { id: prompt.id.to_string(), text, sender: read.sender }
}

fn dispatching(prompt: &Queued, uploads: &[PathBuf]) -> Dispatching {
    let read = Prompt::read(&prompt.text, false);
    // Pictures without a file are read from the transcript once it is there.
    let shown = Shown::named(&read.envelope.text, &read.envelope.attachments, uploads);
    Dispatching {
        id: prompt.id.to_string(),
        text: cut(&read.envelope.text, ROW_TEXT),
        timestamp: prompt.at,
        media: shown.refs(),
        mentions: read.mentions(),
        sender: read.sender,
    }
}

fn permission(ask: &Ask) -> Option<Permission> {
    let id = ask.id.to_string();
    match &ask.kind {
        AskKind::Permission { title, description, input, can_always } => Some(Permission {
            id,
            title: cut(title, 1000),
            description: cut(description, 4000),
            input: match input.as_str() {
                "null" => String::new(),
                json => short_json(json, 16_000).0,
            },
            allow_always: *can_always,
        }),
        AskKind::Plan { text } => Some(Permission {
            id,
            title: "Review plan".into(),
            description: String::new(),
            input: short_json(&serde_json::json!({ "plan": text }).to_string(), 16_000).0,
            allow_always: false,
        }),
        _ => None,
    }
}

fn question(ask: &Ask) -> Option<Question> {
    let blank = Question {
        id: ask.id.to_string(),
        message: String::new(),
        questions: vec![],
        url: None,
        decision: None,
    };
    Some(match &ask.kind {
        AskKind::Permission { .. } | AskKind::Plan { .. } => return None,
        AskKind::Questions { message, questions, .. } => Question {
            message: cut(message, 4000),
            questions: questions.iter().take(20).map(question_part).collect(),
            ..blank
        },
        AskKind::Confirm { title, source, description } => Question {
            message: cut(title, 4000),
            decision: Some(Decision::Confirm {
                title: cut(title, 1000),
                source: cut(source, 1000),
                description: cut(description, 4000),
            }),
            ..blank
        },
        AskKind::Link { message, url } => {
            Question { message: cut(message, 4000), url: Some(cut(url, 1000)), ..blank }
        }
        AskKind::Unsupported { message } => {
            Question { message: cut(message, 4000), decision: Some(Decision::Unsupported), ..blank }
        }
    })
}

fn question_part(question: &harness::Question) -> QuestionPart {
    let choice = |choice: &harness::Choice| Choice {
        label: cut(&choice.label, 1000),
        detail: cut(&choice.detail, 2000),
    };
    QuestionPart {
        id: cut(&question.id, 1000),
        question: cut(&question.text, 4000),
        multiple: question.multiple,
        options: question.choices.iter().take(30).map(choice).collect(),
    }
}

/// Whether the difference between two snapshots can show in the state. While an
/// agent writes, a new one comes every few milliseconds with nothing but its
/// position in the transcript and a line for the sidebar changed.
pub fn differs(before: &Snapshot, now: &Snapshot) -> bool {
    let quiet = Snapshot { tail: before.tail, activity: before.activity.clone(), ..now.clone() };
    quiet != *before
}
