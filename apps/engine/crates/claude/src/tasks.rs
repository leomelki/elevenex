//! Work Claude Code reports beside the turn: subagents and background commands.
//!
//! It sends the whole list of background work whenever that changes, and
//! events about single tasks. The list decides what is running. The events add
//! what the list leaves out, including work the turn is still waiting for.

use base::Millis;
use harness::{Json, Work, WorkKind, WorkStatus};
use rustc_hash::FxHashMap;
use serde::Deserialize;
use std::{borrow::Cow, sync::Arc};

#[derive(Default)]
pub struct Tasks {
    running: Vec<Task>,
    /// How agents that ended did so.
    ended: FxHashMap<Arc<str>, WorkStatus>,
    /// Tasks said to be over whose closing message is still to come, and
    /// whether that is news for the main conversation.
    closing: FxHashMap<Arc<str>, bool>,
    scheduled: Vec<Work>,
}

#[derive(Clone)]
struct Task {
    id: Arc<str>,
    call: Option<Arc<str>>,
    title: String,
    detail: String,
    agent: Option<Agent>,
    background: bool,
    /// Launched by an agent, which is also who hears about it.
    nested: bool,
    paused: bool,
    started: Millis,
    tokens: Option<u64>,
    tool_uses: Option<u32>,
}
#[derive(Clone, Default)]
struct Agent {
    name: Option<String>,
    role: Option<String>,
    model: Option<String>,
    effort: Option<String>,
}

/// Every task event, and every entry of the list, is a subset of this.
#[derive(Deserialize)]
pub struct News<'a> {
    pub task_id: &'a str,
    pub run_id: Option<&'a str>,
    pub tool_use_id: Option<&'a str>,
    task_type: Option<&'a str>,
    #[serde(borrow)]
    description: Option<Cow<'a, str>>,
    #[serde(borrow)]
    workflow_name: Option<Cow<'a, str>>,
    #[serde(borrow)]
    subagent_type: Option<Cow<'a, str>>,
    is_backgrounded: Option<bool>,
    parent_task_id: Option<&'a str>,
    start_time: Option<i64>,
    ambient: Option<bool>,
    skip_transcript: Option<bool>,
    #[serde(borrow)]
    last_tool_name: Option<Cow<'a, str>>,
    #[serde(borrow)]
    pub summary: Option<Cow<'a, str>>,
    summary_is_report: Option<bool>,
    usage: Option<Usage>,
    patch: Option<Patch<'a>>,
    pub status: Option<&'a str>,
}
#[derive(Deserialize)]
struct Usage {
    total_tokens: Option<u64>,
    tool_uses: Option<u32>,
}
#[derive(Deserialize)]
struct Patch<'a> {
    status: Option<&'a str>,
    is_backgrounded: Option<bool>,
    #[serde(borrow)]
    description: Option<Cow<'a, str>>,
}

impl Task {
    /// The turn hears about foreground work from the tool itself.
    fn is_told(&self) -> bool {
        self.background && !self.nested
    }
}

impl News<'_> {
    /// Upkeep that Claude Code does not count as activity either.
    fn is_hidden(&self) -> bool {
        self.ambient == Some(true) || self.skip_transcript == Some(true)
    }
    /// The summary is what the agent wrote, not a sentence about it.
    pub fn report(&self) -> Option<&str> {
        self.summary.as_deref().filter(|_| self.summary_is_report == Some(true))
    }
}

/// What the call that started an agent says about it.
#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Assignment {
    name: Option<String>,
    model: Option<String>,
    effort: Option<String>,
}

impl Tasks {
    /// The full list of background work.
    pub fn listed(&mut self, list: &[News<'_>]) {
        self.running
            .retain(|task| !task.background || list.iter().any(|news| *news.task_id == *task.id));
        for news in list {
            self.update(news, true);
        }
    }
    pub fn started(&mut self, news: &News<'_>, assignment: Option<&Json>) {
        self.update(news, news.is_backgrounded == Some(true));
        let assignment = assignment.and_then(Json::read::<Assignment>).unwrap_or_default();
        if let Some(agent) = self.find(news.task_id).and_then(|task| task.agent.as_mut()) {
            agent.name = assignment.name;
            agent.effort = assignment.effort;
            agent.model = agent.model.take().or(assignment.model);
        }
    }

    fn update(&mut self, news: &News<'_>, background: bool) {
        if news.is_hidden() {
            return;
        }
        let known = self.running.iter().position(|task| *task.id == *news.task_id);
        let index = known.unwrap_or_else(|| {
            self.ended.remove(news.task_id);
            self.running.push(Task {
                id: news.task_id.into(),
                call: None,
                title: String::new(),
                detail: String::new(),
                agent: None,
                background,
                nested: false,
                paused: false,
                started: news.start_time.map_or_else(Millis::now, Millis),
                tokens: None,
                tool_uses: None,
            });
            self.running.len() - 1
        });
        let task = &mut self.running[index];
        task.background |= background;
        task.nested |= news.parent_task_id.is_some();
        if let Some(call) = news.tool_use_id {
            task.call = Some(call.into());
        }
        let title = [&news.workflow_name, &news.description];
        if let Some(title) = title.into_iter().flatten().find(|title| !title.is_empty()) {
            task.title = title.clone().into_owned();
        }
        if news.task_type == Some("local_agent") || news.subagent_type.is_some() {
            let agent = task.agent.get_or_insert_default();
            if let Some(role) = &news.subagent_type {
                agent.role = Some(role.clone().into_owned());
            }
        }
    }

    pub fn progressed(&mut self, news: &News<'_>) {
        let Some(task) = self.find(news.task_id) else { return };
        let detail = [&news.summary, &news.description, &news.last_tool_name];
        if let Some(detail) = detail.into_iter().flatten().find(|detail| !detail.is_empty()) {
            task.detail = detail.clone().into_owned();
        }
        if let Some(usage) = &news.usage {
            task.tokens = usage.total_tokens.or(task.tokens);
            task.tool_uses = usage.tool_uses.or(task.tool_uses);
        }
    }

    pub fn patched(&mut self, news: &News<'_>) {
        let Some(patch) = &news.patch else { return };
        if let Some(status) = patch.status.and_then(ended) {
            if let Some(task) = self.find(news.task_id) {
                let (id, told) = (task.id.clone(), task.is_told());
                self.closing.insert(id, told);
            }
            self.end(news.task_id, status);
        }
        let Some(task) = self.find(news.task_id) else { return };
        if let Some(status) = patch.status {
            task.paused = status == "paused";
        }
        task.background |= patch.is_backgrounded == Some(true);
        if let Some(title) = patch.description.as_deref().filter(|title| !title.is_empty()) {
            task.title = title.to_owned();
        }
    }

    /// A task ended. True if Claude Code also tells the main conversation, with
    /// a message that is saved.
    pub fn finished(&mut self, news: &News<'_>) -> bool {
        let running = self.find(news.task_id).map(|task| task.is_told());
        let told = running.or(self.closing.remove(news.task_id)).unwrap_or(false);
        if let Some(status) = news.status.and_then(ended) {
            self.end(news.task_id, status);
        }
        told && !news.is_hidden()
    }

    fn end(&mut self, id: &str, status: WorkStatus) {
        if let Some(index) = self.running.iter().position(|task| *task.id == *id) {
            let task = self.running.remove(index);
            if task.agent.is_some() {
                self.ended.insert(task.id, status);
            }
        }
    }

    /// Nothing the turn was waiting for outlives it.
    pub fn turn_ended(&mut self) {
        self.running.retain(|task| task.background);
    }
    pub fn clear(&mut self) {
        *self = Self::default();
    }

    /// Prompts Claude Code will send itself later, which only happens while it
    /// is running.
    pub fn schedule(&mut self, scheduled: Vec<Work>) {
        self.scheduled = scheduled;
    }
    pub fn has_schedule(&self) -> bool {
        !self.scheduled.is_empty()
    }

    pub fn model(&mut self, agent: &str, model: &str) {
        if let Some(agent) = self.find(agent).and_then(|task| task.agent.as_mut()) {
            agent.model = Some(model.to_owned());
        }
    }

    fn find(&mut self, id: &str) -> Option<&mut Task> {
        self.running.iter_mut().find(|task| *task.id == *id)
    }
    pub fn is_running(&self, id: &str) -> bool {
        self.running.iter().any(|task| *task.id == *id)
    }
    pub fn background_ids(&self) -> Vec<Arc<str>> {
        let background = self.running.iter().filter(|task| task.background);
        background.map(|task| task.id.clone()).collect()
    }
    /// The call to name when asking for this task to be moved aside.
    pub fn movable(&self, id: &str) -> Option<Arc<str>> {
        let task = self.running.iter().find(|task| *task.id == *id && !task.background)?;
        task.call.clone()
    }
    pub fn status(&self, agent: &str) -> Option<WorkStatus> {
        if self.is_running(agent) {
            return Some(WorkStatus::Running);
        }
        self.ended.get(agent).copied()
    }

    /// `asking` says whether an agent waits for a decision.
    pub fn work(&self, asking: impl Fn(&str) -> bool) -> Vec<Work> {
        let running = self.running.iter().map(|task| Work {
            id: task.id.clone(),
            kind: match &task.agent {
                None => WorkKind::Task,
                Some(agent) => WorkKind::Agent {
                    agent_id: task.id.clone(),
                    name: agent.name.clone(),
                    role: agent.role.clone(),
                    model: agent.model.clone(),
                    effort: agent.effort.clone(),
                    context: None,
                },
            },
            title: if task.title.is_empty() {
                "Background task".into()
            } else {
                task.title.clone()
            },
            detail: task.detail.clone(),
            status: match (asking(&task.id), task.paused) {
                (true, _) => WorkStatus::Waiting,
                (false, true) => WorkStatus::Paused,
                (false, false) => WorkStatus::Running,
            },
            started_at: Some(task.started),
            background: task.background,
            can_stop: true,
            can_background: !task.background && task.call.is_some(),
            call_id: task.call.clone(),
            tokens: task.tokens,
            tool_uses: task.tool_uses,
        });
        running.chain(self.scheduled.iter().cloned()).collect()
    }
}

fn ended(status: &str) -> Option<WorkStatus> {
    Some(match status {
        "completed" => WorkStatus::Completed,
        "failed" => WorkStatus::Error,
        "killed" | "stopped" => WorkStatus::Stopped,
        _ => return None,
    })
}

/// The scheduled prompts in an answer to `initialize`.
pub fn scheduled(answer: &Json) -> Vec<Work> {
    #[derive(Deserialize)]
    struct Answer {
        work_in_flight: Option<InFlight>,
    }
    #[derive(Deserialize)]
    struct InFlight {
        #[serde(default)]
        session_cron_list: Vec<Cron>,
    }
    #[derive(Deserialize)]
    struct Cron {
        id: String,
        #[serde(default)]
        prompt: String,
        #[serde(default)]
        schedule: String,
        recurring: Option<bool>,
        next_fire_at: Option<i64>,
    }
    let list = answer.read::<Answer>().and_then(|answer| answer.work_in_flight);
    let list = list.map(|list| list.session_cron_list).unwrap_or_default();
    list.into_iter()
        .map(|cron| Work {
            id: format!("schedule:{}", cron.id).into(),
            kind: WorkKind::Task,
            title: base::clip(cron.prompt.trim(), 200).text.to_owned(),
            detail: match cron.next_fire_at {
                Some(at) if cron.recurring != Some(true) => {
                    format!("Scheduled for {}", Millis(at).iso())
                }
                _ => format!("Repeats on schedule {}", cron.schedule),
            },
            status: WorkStatus::Waiting,
            started_at: None,
            background: true,
            can_stop: false,
            can_background: false,
            call_id: None,
            tokens: None,
            tool_uses: None,
        })
        .collect()
}
