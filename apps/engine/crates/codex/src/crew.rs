//! What runs beside the main conversation: subagents and terminals.
//!
//! Codex keeps both, and tells us when an agent or a command starts and ends.
//! Terminals are then read from its own list, so a command only counts as
//! running in the background if Codex says that it does. Nothing here polls.

use crate::{
    translate::{self, agent_title, is_readable},
    wire::{ItemKind, Terminal, Thread, ThreadItem, ThreadStatus, TokenUsage},
};
use base::{Millis, clip};
use harness::{ContextUsage, ItemId, Work, WorkKind, WorkStatus};
use rustc_hash::FxHashMap;
use std::sync::Arc;

#[derive(Debug)]
pub struct Agent {
    pub id: String,
    /// The thread that started it: the main one or another agent.
    pub parent: String,
    call_id: ItemId,
    path: Option<String>,
    prompt: Option<String>,
    name: Option<String>,
    role: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    status: WorkStatus,
    /// The turn it is working on.
    pub turn: Option<String>,
    started_at: Millis,
    detail: String,
    context: Option<ContextUsage>,
    tokens: Option<u64>,
    tools: u32,
}
impl Agent {
    pub fn active(&self) -> bool {
        matches!(self.status, WorkStatus::Pending | WorkStatus::Running | WorkStatus::Waiting)
    }
    pub fn context(&self) -> Option<ContextUsage> {
        self.context
    }
    fn title(&self) -> String {
        let task = self.prompt.as_deref().and_then(|text| text.lines().find(|l| !l.is_empty()));
        agent_title(self.path.as_deref())
            .or_else(|| task.map(|task| clip(task, 120).text.to_owned()))
            .or_else(|| self.name.clone())
            .unwrap_or_else(|| "Agent".into())
    }
}

/// A command Codex has not reported as finished.
#[derive(Clone, Debug)]
pub struct Command {
    pub thread: String,
    pub item: ItemId,
    /// Missing until it was allowed to run.
    pub process: Option<String>,
    started_at: Millis,
    /// The model went on without waiting for it.
    pub detached: bool,
}

#[derive(Debug, Default)]
pub struct Crew {
    agents: Vec<Agent>,
    commands: FxHashMap<String, Command>,
    terminals: FxHashMap<String, Vec<Terminal>>,
}

pub const AGENT: &str = "agent:";
const TERMINAL: &str = "terminal:";

/// What a work id names.
pub enum Target {
    Agent(String),
    Terminal { thread: String, process: String },
}
impl Target {
    pub fn parse(id: &str) -> Option<Self> {
        if let Some(agent) = id.strip_prefix(AGENT) {
            return Some(Self::Agent(agent.to_owned()));
        }
        let (thread, process) = id.strip_prefix(TERMINAL)?.split_once(':')?;
        Some(Self::Terminal { thread: thread.to_owned(), process: process.to_owned() })
    }
}

impl Crew {
    pub fn agent(&self, id: &str) -> Option<&Agent> {
        self.agents.iter().find(|agent| agent.id == id)
    }
    fn agent_mut(&mut self, id: &str) -> Option<&mut Agent> {
        self.agents.iter_mut().find(|agent| agent.id == id)
    }
    /// An agent and everything it started, itself first.
    pub fn family(&self, id: &str) -> Vec<&Agent> {
        let mut family: Vec<&Agent> = self.agent(id).into_iter().collect();
        let mut next = 0;
        while let Some(parent) = family.get(next).map(|agent| agent.id.as_str()) {
            let known = |id: &str| family.iter().any(|agent| agent.id == id);
            let children: Vec<_> = self
                .agents
                .iter()
                .filter(|agent| agent.parent == parent && !known(&agent.id))
                .collect();
            family.extend(children);
            next += 1;
        }
        family
    }
    pub fn agents(&self) -> impl Iterator<Item = &Agent> {
        self.agents.iter()
    }

    /// Learn from an item which agents its thread started. Returns the new ones.
    pub fn meet(&mut self, thread: &str, turn: &str, item: &ThreadItem) -> Vec<String> {
        let spawned: Vec<&String> = match (item.kind, item.activity.as_deref(), &item.tool) {
            (ItemKind::SubAgentActivity, Some("started"), _) => {
                item.agent_thread_id.iter().collect()
            }
            (ItemKind::CollabAgentToolCall, _, Some(tool)) if tool == "spawnAgent" => {
                item.receiver_thread_ids.iter().flatten().collect()
            }
            _ => return Vec::new(),
        };
        let mut new = Vec::new();
        for id in spawned {
            if id == thread || self.agent(id).is_some() {
                continue;
            }
            self.agents.push(Agent {
                id: id.clone(),
                parent: thread.to_owned(),
                call_id: translate::item_id(turn, &item.id),
                path: item.agent_path.clone(),
                prompt: item.prompt.clone().filter(|text| is_readable(text)),
                name: None,
                role: None,
                model: item.model.clone(),
                effort: item.reasoning_effort.clone(),
                status: WorkStatus::Pending,
                turn: None,
                started_at: Millis::now(),
                detail: String::new(),
                context: None,
                tokens: None,
                tools: 0,
            });
            new.push(id.clone());
        }
        new
    }
    pub fn describe(&mut self, thread: Thread) {
        let Some(agent) = self.agent_mut(&thread.id) else { return };
        agent.name = thread.agent_nickname;
        agent.role = thread.agent_role;
        agent.model = thread.model.or(agent.model.take());
        agent.effort = thread.reasoning_effort.or(agent.effort.take());
    }

    pub fn turn_started(&mut self, id: &str, turn: &str) {
        if let Some(agent) = self.agent_mut(id) {
            agent.status = WorkStatus::Running;
            agent.turn = Some(turn.to_owned());
        }
    }
    pub fn turn_ended(&mut self, id: &str, status: &str) {
        if let Some(agent) = self.agent_mut(id) {
            agent.turn = None;
            agent.status = finished(status);
        }
    }
    pub fn status(&mut self, id: &str, status: &ThreadStatus) {
        let Some(agent) = self.agent_mut(id) else { return };
        match status.name.as_str() {
            "active" if !status.active_flags.is_empty() => agent.status = WorkStatus::Waiting,
            "active" => agent.status = WorkStatus::Running,
            "systemError" => agent.status = WorkStatus::Error,
            "notLoaded" => agent.status = WorkStatus::Closed,
            // It is idle for a moment before its first turn, too.
            _ => {}
        }
    }
    pub fn usage(&mut self, id: &str, usage: &TokenUsage) {
        if let Some(agent) = self.agent_mut(id) {
            agent.context = context(usage);
            agent.tokens = Some(usage.total.total_tokens);
        }
    }
    /// Note an agent's latest step.
    pub fn step(&mut self, id: &str, item: &ThreadItem, begins: bool) {
        let Some(agent) = self.agent_mut(id) else { return };
        if begins && translate::is_tool(item.kind) {
            agent.tools += 1;
        }
        let text = match item.kind {
            ItemKind::CommandExecution => item.command.as_deref().map(harness::shell::unwrap),
            ItemKind::AgentMessage => item.text.as_deref(),
            ItemKind::McpToolCall | ItemKind::DynamicToolCall => item.tool.as_deref(),
            ItemKind::WebSearch => item.query.as_deref(),
            ItemKind::FileChange => {
                item.changes.as_deref().and_then(|all| all.first()).map(|one| one.path.as_str())
            }
            _ => None,
        };
        let line = text.and_then(|text| text.lines().find(|line| !line.trim().is_empty()));
        if let Some(line) = line {
            agent.detail = clip(line.trim(), 200).text.to_owned();
        }
    }

    // Commands and terminals

    pub fn command_started(&mut self, thread: &str, turn: &str, item: &ThreadItem) {
        let command = Command {
            thread: thread.to_owned(),
            item: translate::item_id(turn, &item.id),
            process: item.process_id.clone(),
            started_at: item.started_at_ms.map_or_else(Millis::now, Millis),
            detached: false,
        };
        self.commands.insert(item.id.clone(), command);
    }
    /// True if Codex counted it as a background terminal until now.
    pub fn command_ended(&mut self, thread: &str, item: &str) -> bool {
        self.commands.remove(item);
        let listed = self.terminals.get(thread);
        listed.is_some_and(|all| all.iter().any(|terminal| terminal.item_id == item))
    }
    /// The model got an answer for every tool it called, so what still runs
    /// was left running. True if that is news.
    pub fn detach_commands(&mut self, thread: &str) -> bool {
        let mut news = false;
        for command in self.commands.values_mut().filter(|command| command.thread == thread) {
            news |= !std::mem::replace(&mut command.detached, true);
        }
        news
    }
    pub fn commands(&self, thread: &str) -> impl Iterator<Item = &Command> {
        self.commands.values().filter(move |command| command.thread == thread)
    }
    pub fn set_terminals(&mut self, thread: &str, terminals: Vec<Terminal>) {
        if terminals.is_empty() {
            self.terminals.remove(thread);
        } else {
            self.terminals.insert(thread.to_owned(), terminals);
        }
    }
    pub fn has_terminals(&self, thread: &str) -> bool {
        self.terminals.contains_key(thread)
    }

    /// Everything still running, for the event stream.
    pub fn work(&self) -> Vec<Work> {
        let agents = self.agents.iter().filter(|agent| agent.active()).map(|agent| Work {
            id: format!("{AGENT}{}", agent.id).into(),
            kind: WorkKind::Agent {
                agent_id: agent.id.as_str().into(),
                name: agent.name.clone(),
                role: agent.role.clone(),
                model: agent.model.clone(),
                effort: agent.effort.clone(),
                context: agent.context,
            },
            title: agent.title(),
            detail: agent.detail.clone(),
            status: agent.status,
            started_at: Some(agent.started_at),
            background: true,
            can_stop: true,
            can_background: false,
            call_id: Some(agent.call_id.clone()),
            tokens: agent.tokens,
            tool_uses: Some(agent.tools),
        });
        let mut terminals: Vec<Work> = self
            .terminals
            .iter()
            .flat_map(|(thread, all)| all.iter().map(move |terminal| (thread, terminal)))
            .map(|(thread, terminal)| {
                let command = self.commands.get(&terminal.item_id);
                Work {
                    id: format!("{TERMINAL}{thread}:{}", terminal.process_id).into(),
                    kind: WorkKind::Task,
                    title: clip(terminal.command.trim(), 200).text.to_owned(),
                    detail: String::new(),
                    status: WorkStatus::Running,
                    started_at: command.map(|command| command.started_at),
                    background: true,
                    can_stop: true,
                    can_background: false,
                    call_id: command.map(|command| Arc::clone(&command.item)),
                    tokens: None,
                    tool_uses: None,
                }
            })
            .collect();
        terminals.sort_by(|a, b| (a.started_at, &a.id).cmp(&(b.started_at, &b.id)));
        agents.chain(terminals).collect()
    }
}

/// How a turn's status reads for an agent whose only turn it was.
pub fn finished(status: &str) -> WorkStatus {
    match status {
        "completed" => WorkStatus::Completed,
        "interrupted" => WorkStatus::Interrupted,
        "failed" => WorkStatus::Error,
        _ => WorkStatus::Running,
    }
}

pub fn context(usage: &TokenUsage) -> Option<ContextUsage> {
    let limit = usage.model_context_window.filter(|limit| *limit > 0)?;
    Some(ContextUsage { tokens: usage.last.total_tokens, limit })
}
