//! What runs beside the conversation, and what its runtime reported lately.

use super::{Context, context, delegates::Family};
use crate::{
    text::{cut, line},
    wire::is_false,
};
use base::Millis;
use harness::{Body, Delivery, Info, Item, NoticeKind, Tone, WorkKind, WorkStatus};
use rustc_hash::FxHashMap;
use serde::Serialize;
use session::{Phase, Snapshot};
use std::sync::Arc;

const RUNNING: usize = 16;
const RECENT: usize = 12;
/// Subagents whose model is known, before those that are not shown are dropped.
const REMEMBERED: usize = 64;
/// Of those, reports that something ended.
const FINISHED: usize = 6;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Work {
    running: Vec<Piece>,
    recent: Vec<Signal>,
    total_running: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    sessions: Vec<super::delegates::Delegate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_sessions_running: Option<usize>,
}

/// `SessionChatBackgroundWork`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Piece {
    id: String,
    kind: &'static str,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    role: Option<String>,
    detail: String,
    started_at: Option<Millis>,
    stoppable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_uses: Option<u32>,
    status: &'static str,
    background: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_tool_use_id: Option<String>,
    #[serde(skip_serializing_if = "is_false")]
    inspectable: bool,
    can_background: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    context: Option<Context>,
}

/// Something the runtime reported that deserves a look. `SessionChatWorkEvent`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Signal {
    id: String,
    kind: &'static str,
    tone: &'static str,
    title: String,
    detail: String,
    at: Millis,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent_status: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
}

/// What subagents ran with. Nothing says it any more once they have ended.
#[derive(Default)]
pub struct Agents(FxHashMap<String, (Option<String>, Option<String>)>);

impl Agents {
    pub fn see(&mut self, running: &[harness::Work]) {
        for work in running {
            if let WorkKind::Agent { agent_id, model, effort, .. } = &work.kind
                && (model.is_some() || effort.is_some())
            {
                let used = (short(model, 160), short(effort, 80));
                self.0.insert(cut(agent_id, 256), used);
            }
        }
    }

    /// Add it to the reports of those that ended. A report can come a while
    /// after the end.
    pub fn complete(&mut self, running: &[harness::Work], signals: &mut [Signal]) {
        for signal in &mut *signals {
            if let Some(used) = signal.agent_id.as_ref().and_then(|id| self.0.get(id)) {
                (signal.model, signal.effort) = used.clone();
            }
        }
        if self.0.len() <= REMEMBERED {
            return;
        }
        self.0.retain(|id, _| {
            let runs = |work: &harness::Work| matches!(&work.kind, WorkKind::Agent { agent_id, .. } if cut(agent_id, 256) == *id);
            running.iter().any(runs) || signals.iter().any(|signal| signal.agent_id.as_ref() == Some(id))
        });
    }
}

fn short(text: &Option<String>, most: usize) -> Option<String> {
    text.as_deref().map(|text| cut(text, most))
}

pub fn work(now: &Snapshot, info: &Info, family: &Family, signals: &[Signal]) -> Work {
    let mut running: Vec<&harness::Work> = now.work.iter().collect();
    running.sort_by_key(|work| (work.status != WorkStatus::Waiting, work.started_at));
    let (sessions, total_sessions_running) = family.sessions();
    let busy = now.turn.phase != Phase::Idle;
    // A retry matters only while the request is still being tried.
    let recent = signals.iter().filter(|signal| busy || signal.kind != "retry").cloned();
    Work {
        total_running: running.len(),
        running: running.into_iter().take(RUNNING).map(|work| item(work, info)).collect(),
        recent: recent.collect(),
        total_sessions_running: (!sessions.is_empty()).then_some(total_sessions_running),
        sessions,
    }
}

fn item(work: &harness::Work, info: &Info) -> Piece {
    let title = line(&work.title, 200);
    let base = Piece {
        id: work_id(work),
        kind: "task",
        title: String::new(),
        agent_name: None,
        role: None,
        detail: line(&work.detail, 240).unwrap_or_default(),
        started_at: work.started_at,
        stoppable: work.can_stop,
        tokens: work.tokens,
        tool_uses: work.tool_uses,
        status: status(work.status),
        background: work.background,
        agent_id: None,
        parent_tool_use_id: work.call_id.as_deref().map(|id| cut(id, 1000)),
        inspectable: false,
        can_background: work.can_background,
        model: None,
        effort: None,
        context: None,
    };
    match &work.kind {
        WorkKind::Task => {
            let title = title.unwrap_or_else(|| "Background task".into());
            Piece { title, ..base }
        }
        WorkKind::Agent { agent_id, name, role, model, effort, context: usage } => {
            let name = name.as_deref().and_then(|name| line(name, 160));
            let role = role.as_deref().and_then(|role| line(role, 80));
            let title = title.or_else(|| name.clone()).unwrap_or_else(|| "Agent".into());
            Piece {
                kind: "agent",
                agent_name: name.filter(|name| !name.eq_ignore_ascii_case(&title)),
                title,
                role,
                agent_id: Some(cut(agent_id, 256)),
                inspectable: info.can.agents,
                model: short(model, 160),
                effort: short(effort, 80),
                context: usage.and_then(context),
                ..base
            }
        }
    }
}

/// How the contract names a piece of work. The part after the colon is ours.
pub fn work_id(work: &harness::Work) -> String {
    let prefix = if work.kind == WorkKind::Task { "task" } else { "subagent" };
    cut(&format!("{prefix}:{}", work.id), 400)
}

pub fn status(status: WorkStatus) -> &'static str {
    match status {
        WorkStatus::Pending => "pending",
        WorkStatus::Running => "running",
        WorkStatus::Waiting => "waiting",
        WorkStatus::Paused => "paused",
        WorkStatus::Completed => "completed",
        WorkStatus::Interrupted => "interrupted",
        WorkStatus::Stopped => "stopped",
        WorkStatus::Error => "error",
        WorkStatus::Closed => "closed",
        WorkStatus::Unavailable => "unavailable",
    }
}

/// The latest reports among these items, newest first.
pub fn signals<'a>(items: impl DoubleEndedIterator<Item = &'a Arc<Item>>) -> Vec<Signal> {
    let mut found: Vec<Signal> = Vec::new();
    let mut finished = 0;
    for item in items.rev() {
        let Body::Notice(notice) = &item.body else { continue };
        let mut agent = None;
        let kind = match notice.kind {
            NoticeKind::Background => "finished",
            NoticeKind::Agent => {
                let Some(inbound) = &notice.inbound else { continue };
                let ended = match inbound.delivery {
                    Delivery::Completed => WorkStatus::Completed,
                    Delivery::Failed => WorkStatus::Error,
                    Delivery::Stopped => WorkStatus::Stopped,
                    Delivery::Unavailable => WorkStatus::Unavailable,
                    Delivery::Message | Delivery::Assignment => continue,
                };
                agent = inbound.agent_id.as_deref().map(|id| (cut(id, 256), status(ended)));
                "finished"
            }
            // Hooks that did their work are routine.
            NoticeKind::Hook if matches!(notice.tone, Tone::Warning | Tone::Danger) => "hook",
            NoticeKind::Retry => "retry",
            NoticeKind::Compaction => "compaction",
            NoticeKind::Notification => "notification",
            _ => continue,
        };
        if kind == "finished" {
            finished += 1;
            if finished > FINISHED {
                continue;
            }
        }
        let (agent_id, agent_status) = agent.unzip();
        found.push(Signal {
            id: cut(&item.id, 420),
            kind,
            tone: match notice.tone {
                Tone::Info => "info",
                Tone::Success => "success",
                Tone::Warning => "warning",
                Tone::Danger => "danger",
            },
            title: line(&notice.title, 300).unwrap_or_else(|| "Notice".into()),
            detail: cut(notice.detail.trim(), 1000),
            at: item.at,
            agent_id,
            agent_status,
            model: None,
            effort: None,
        });
        if found.len() == RECENT {
            break;
        }
    }
    found
}
