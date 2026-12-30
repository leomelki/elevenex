//! Calls that use other agents, in one form for the cards that show them:
//! subagents of the harness and Elevenex conversations alike.

use super::{
    input::{Fields, string},
    outcome,
    sender::{bare, is_time, selection},
};
use crate::{
    text::{cut, line},
    wire::{
        AgentEntry, AgentOutcome, AgentStatus, ChangeSummary, ChangedFile, FileStatus, Operation,
        OperationKind, OperationResult, Reply, SessionRef,
    },
};
use base::{SessionId, TaskId, utf16_len};
use harness::{Body, Delivery, Item, Notice, ToolCall, ToolKind, ToolResult, WorkStatus};

const DETAIL: usize = 360;
const MOST: usize = 16;
const REPLY: usize = 8_000;

/// The entry for a call, with what its result says so far.
pub fn of_call(
    harness: &str,
    item: &Item,
    call: &ToolCall,
    result: Option<&Item>,
) -> Option<AgentEntry> {
    let mut entry = entry(harness, item, call, result)?;
    // The whole reply stands where the result arrived. The card has its start.
    if let Some(outcome) = &mut entry.result
        && let Some(reply) = outcome.reply.take()
        && outcome.detail.is_none()
    {
        outcome.detail = line(&reply.text, DETAIL);
    }
    Some(entry)
}

/// The same entry on the result, which also holds the reply that was returned.
pub fn of_result(harness: &str, call_item: &Item, result: &Item) -> Option<AgentEntry> {
    let Body::Call(call) = &call_item.body else { return None };
    entry(harness, call_item, call, Some(result))
}

/// A subagent reported back by itself.
pub fn of_notice(item: &Item, notice: &Notice) -> Option<AgentEntry> {
    let inbound = notice.inbound.as_ref()?;
    let agent_id = agent_id(inbound.agent_id.as_deref()?)?;
    let status = match inbound.delivery {
        Delivery::Completed => AgentStatus::Completed,
        Delivery::Failed => AgentStatus::Error,
        Delivery::Stopped => AgentStatus::Stopped,
        Delivery::Unavailable => AgentStatus::Unavailable,
        Delivery::Message | Delivery::Assignment => return None,
    };
    let outcome =
        AgentOutcome { agent_id: agent_id.clone(), detail: line(&notice.detail, DETAIL), status };
    Some(AgentEntry {
        at: item.at,
        ended_at: Some(item.at),
        failed: false,
        id: item.id.clone(),
        operation: Operation {
            kind: OperationKind::NativeWait,
            agents: vec![agent_id],
            ..Operation::default()
        },
        result: Some(OperationResult { agents: vec![outcome], ..OperationResult::default() }),
        tool_id: None,
    })
}

fn entry(harness: &str, item: &Item, call: &ToolCall, result: Option<&Item>) -> Option<AgentEntry> {
    if !matches!(call.kind, ToolKind::Agent | ToolKind::AgentMessage | ToolKind::Mcp)
        || !is_time(item.at)
    {
        return None;
    }
    let received = result.and_then(|result| match &result.body {
        Body::Result(result) => Some(result),
        _ => None,
    });
    let input = Fields::of(call.input.as_str());
    let (operation, outcome) = match call.kind {
        ToolKind::Mcp => {
            let operation = elevenex(&input)?;
            let outcome = received.map(|result| told(&operation, result));
            (operation, outcome)
        }
        _ => native(harness, call, &input, received)?,
    };
    let failed = received.is_some_and(|result| outcome::of_result(result, Some(call)).failed)
        || outcome.as_ref().is_some_and(|outcome| {
            received.is_some() && outcome.status == Some(AgentStatus::Error)
        });
    Some(AgentEntry {
        at: item.at,
        ended_at: result.map(|result| if is_time(result.at) { result.at } else { item.at }),
        failed,
        id: item.id.clone(),
        operation,
        result: outcome,
        tool_id: Some(call.call_id.clone()),
    })
}

// Subagents of the harness. Adapters keep a call up to date with the agent it
// started, so its status is read from there and not from the result.

fn native(
    harness: &str,
    call: &ToolCall,
    input: &Fields<'_>,
    result: Option<&ToolResult>,
) -> Option<(Operation, Option<OperationResult>)> {
    let verb: String = call
        .name
        .rsplit('.')
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|c| !matches!(c, '_' | '-'))
        .flat_map(char::to_lowercase)
        .collect();
    if call.kind == ToolKind::Agent || verb == "spawnagent" {
        return Some(launched(harness, call, input, result));
    }
    if matches!(&*verb, "wait" | "waitagent") {
        return Some(waited(input, result));
    }
    let target = agent_id(&call.agent.as_ref()?.id)?;
    let kind = match &*verb {
        "sendmessage" | "sendinput" | "resumeagent" | "followuptask" => OperationKind::Message,
        "closeagent" | "interruptagent" | "taskstop" => OperationKind::Stop,
        _ => return None,
    };
    let message = (kind == OperationKind::Message).then(|| {
        let text = input.text(&["message", "prompt", "text", "content"]).or_else(|| {
            let parts = input.list(&["items"]).into_iter();
            let texts = parts.filter_map(|part| Fields::of(part.get()).text(&["text"]));
            Some(texts.collect::<Vec<_>>().join(" "))
        });
        text.and_then(|text| line(&text, 400))
    });
    let operation = Operation {
        kind,
        agents: vec![target.clone()],
        message: message.flatten(),
        ..Operation::default()
    };
    let outcome = result.map(|result| {
        let status = match kind {
            _ if result.failed => Some(AgentStatus::Error),
            OperationKind::Stop => Some(AgentStatus::Stopped),
            // It starts another turn. Any other message leaves its state alone.
            _ if verb == "followuptask" => Some(AgentStatus::Running),
            _ => None,
        };
        let accepted = kind == OperationKind::Message && !result.failed;
        OperationResult {
            agent_id: Some(target),
            delivery: accepted.then_some("accepted"),
            detail: result.failed.then(|| line(&result.text, DETAIL)).flatten(),
            status,
            ..OperationResult::default()
        }
    });
    Some((operation, outcome))
}

fn launched(
    harness: &str,
    call: &ToolCall,
    input: &Fields<'_>,
    result: Option<&ToolResult>,
) -> (Operation, Option<OperationResult>) {
    let agent = call.agent.as_ref();
    let model = agent.and_then(|agent| agent.model.clone()).or_else(|| input.text(&["model"]));
    let effort = input.text(&["reasoning_effort", "reasoningEffort", "effort"]);
    let title = input.text(&["description", "task_name", "name", "prompt"]);
    let role = input.text(&["subagent_type", "agent_type", "agent"]);
    let operation = Operation {
        kind: OperationKind::Native,
        identity: selection(harness, model.as_ref(), effort.as_ref()),
        message: role.and_then(|role| line(&role, 80)),
        title: title.and_then(|title| line(&title, 300)),
        ..Operation::default()
    };
    let failed = result.is_some_and(|result| result.failed);
    let known = agent.and_then(|agent| agent.status).map(status);
    let status = match (known, result) {
        (_, Some(_)) if failed => AgentStatus::Error,
        (Some(status), _) => status,
        // Its identity is known, so it was started; its end is reported later.
        (None, _) if agent.is_some() => AgentStatus::Running,
        (None, Some(_)) => AgentStatus::Completed,
        (None, None) => return (operation, None),
    };
    let detail = agent.and_then(|agent| agent.detail.clone()).or_else(|| {
        let over = matches!(status, AgentStatus::Completed | AgentStatus::Error);
        result.filter(|_| over).map(|result| result.text.clone())
    });
    let outcome = OperationResult {
        agent_id: agent.and_then(|agent| agent_id(&agent.id)),
        detail: detail.and_then(|detail| line(&detail, DETAIL)),
        status: Some(status),
        ..OperationResult::default()
    };
    (operation, Some(outcome))
}

fn waited(input: &Fields<'_>, result: Option<&ToolResult>) -> (Operation, Option<OperationResult>) {
    let mut agents: Vec<String> = Vec::new();
    for id in input.texts(&["receiverThreadIds", "ids", "targets"]) {
        if agents.len() < MOST && valid_id(&id) && !agents.contains(&id) {
            agents.push(id);
        }
    }
    // Reported by id: `{"status": "completed", "message": "…"}`.
    let states = result.and_then(|result| result.detail.as_ref()).map(|detail| {
        let states = Fields::of(detail.as_str());
        let mut found: Vec<AgentOutcome> = states
            .entries()
            .filter_map(|(id, state)| {
                let fields = Fields::of(state.get());
                let word = fields.text(&["status"]).or_else(|| string(state))?;
                Some(AgentOutcome {
                    agent_id: agent_id(id)?,
                    detail: fields.text(&["message"]).and_then(|text| line(&text, DETAIL)),
                    status: worded(&word)?,
                })
            })
            .collect();
        found.sort_by(|a, b| a.agent_id.cmp(&b.agent_id));
        found.truncate(MOST);
        found
    });
    let states = states.unwrap_or_default();
    if agents.is_empty() {
        agents = states.iter().map(|state| state.agent_id.clone()).collect();
    }
    let operation = Operation { kind: OperationKind::NativeWait, agents, ..Operation::default() };
    let failed = result.is_some_and(|result| result.failed);
    let outcome = result.map(|_| OperationResult {
        agents: states,
        status: failed.then_some(AgentStatus::Error),
        ..OperationResult::default()
    });
    (operation, outcome)
}

// Elevenex conversations, through the engine's own tools.

fn elevenex(input: &Fields<'_>) -> Option<Operation> {
    use OperationKind as K;
    if input.text(&["server"])? != "elevenex" {
        return None;
    }
    let kind = match &*input.text(&["tool"])? {
        "create_session" => K::Launch,
        "prompt_session" | "send_session_message" => K::Message,
        "await_session_event" => K::Wait,
        "interrupt_session" | "cancel_session_delegation" => K::Stop,
        "session_status" | "read_session" | "read_session_range" => K::Read,
        "grep_session" => K::Search,
        "list_agent_harnesses" => K::Catalog,
        _ => return None,
    };
    let nested = input.object("arguments");
    let args = if input.has("arguments") { &nested } else { input };
    let many = args.list(&["sessionIds"]).into_iter().filter_map(|raw| raw.get().parse().ok());
    let one = args.number(&["sessionId", "to"]);
    let mut sessions: Vec<SessionId> = Vec::new();
    for id in many.chain(one).filter_map(SessionId::new) {
        if sessions.len() < MOST && !sessions.contains(&id) {
            sessions.push(id);
        }
    }
    let mut operation = Operation { kind, sessions, ..Operation::default() };
    match kind {
        K::Launch => {
            let first = || args.text(&["prompt"])?.lines().next().map(str::to_owned);
            let title = args.text(&["name"]).or_else(first);
            operation.title = title.and_then(|title| line(&title, 300));
            operation.identity = identity(args);
        }
        K::Message => {
            let message = args.text(&["prompt", "message"]);
            operation.message = message.and_then(|message| line(&message, 400));
        }
        _ => {}
    }
    if matches!(kind, K::Launch | K::Message) {
        operation.request_id = args.text(&["requestId"]).and_then(|id| line(&id, 128));
    }
    Some(operation)
}

fn identity(fields: &Fields<'_>) -> Option<crate::wire::Selection> {
    let provider = fields.text(&["provider", "harness"])?;
    selection(
        &provider,
        fields.text(&["model"]).as_ref(),
        fields.text(&["effort", "reasoningEffort"]).as_ref(),
    )
}

/// What the tool answered: `{"data": {...}}` or `{"error": {"message": …}}`.
fn told(operation: &Operation, result: &ToolResult) -> OperationResult {
    use OperationKind as K;
    let detail = result.detail.as_ref().map(|detail| detail.as_str());
    let answer = [detail, Some(&*result.text)].into_iter().flatten().find_map(|json| {
        let fields = Fields::of(json);
        let nested = fields.object("structuredContent");
        let fields = if nested.is_empty() { fields } else { nested };
        (fields.has("data") || fields.has("error")).then_some(fields)
    });
    let answer = answer.unwrap_or_default();
    let (data, error) = (answer.object("data"), answer.object("error"));
    // A launch that waited holds the outcome apart from the new conversation.
    let nested = data.object("result");
    let observed = if operation.kind == K::Launch { &nested } else { &data };
    let failed = result.failed || answer.has("error");

    let asked = match operation.sessions.as_slice() {
        [only] => Some(*only),
        _ => None,
    };
    let session = session(&data, asked);
    let delivery = data.text(&["promptStatus", "status"]);
    let state = observed.text(&["status"]).filter(|_| operation.kind == K::Launch);
    let state = state.or_else(|| delivery.clone()).and_then(|word| worded(&word));
    let stopped = data.is_true("interrupted") || data.number(&["cancelled"]).is_some_and(|n| n > 0);
    let status = match operation.kind {
        _ if failed => Some(AgentStatus::Error),
        K::Stop if stopped => Some(AgentStatus::Stopped),
        K::Launch if session.is_some() => state.or(Some(AgentStatus::Pending)),
        _ => state,
    };
    let queued = data.is_true("queued") || data.text(&["disposition"]).as_deref() == Some("queued");
    let taken =
        data.is_true("accepted") || data.text(&["deliveryState"]).as_deref() == Some("accepted");
    let reply = observed.object("reply");
    let text = reply.text(&["text"]).map(|text| text.trim().to_owned()).unwrap_or_default();
    let reply = reply.text(&["id"]).filter(|_| !text.is_empty()).map(|id| Reply {
        changes: changed(&reply.object("changes")),
        id: cut(&id, 1000),
        truncated: reply.is_true("truncated") || utf16_len(&text) > REPLY,
        text: cut(&text, REPLY),
    });
    let reply = reply.filter(|_| session.is_some() && !failed);
    let problem = failed.then(|| error.text(&["message"]).unwrap_or_else(|| result.text.clone()));
    // Only a wait may carry a whole reply. A launch that waited shows its start.
    let (reply, start) = match reply {
        Some(reply) if operation.kind == K::Wait => (Some(reply), None),
        other => (None, other.map(|reply| reply.text)),
    };
    let is_uuid = |id: &String| {
        id.len() == 36 && id.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f' | b'-'))
    };
    OperationResult {
        assignment_id: data
            .number(&["assignmentId"])
            .filter(|id| operation.kind == K::Wait && *id > 0),
        delivery: match delivery.as_deref() {
            Some("unconfirmed" | "acceptance_pending") => Some("unconfirmed"),
            Some("queued") => Some("queued"),
            _ if queued => Some("queued"),
            _ if taken => Some("accepted"),
            _ => None,
        },
        detail: problem
            .or(start)
            .or_else(|| looked_up(operation.kind, &data))
            .and_then(|text| line(&text, DETAIL)),
        event: observed.text(&["event"]).map(|event| cut(&event, 80)),
        message_id: data.text(&["messageId"]).filter(is_uuid),
        reply,
        session,
        status,
        ..OperationResult::default()
    }
}

/// What a read or a search found, in a few words.
fn looked_up(kind: OperationKind, data: &Fields<'_>) -> Option<String> {
    let count =
        |n: usize, one: &str, many: &str| Some(format!("{n} {}", if n == 1 { one } else { many }));
    match kind {
        OperationKind::Read => {
            let turns =
                data.number(&["returnedTurns", "newTurns"]).and_then(|n| usize::try_from(n).ok());
            match turns {
                Some(turns) => count(turns, "turn", "turns"),
                None => data.text(&["runtimeState"]).map(|state| state.replace('_', " ")),
            }
        }
        OperationKind::Search if data.has("matches") => {
            count(data.list(&["matches"]).len(), "match", "matches")
        }
        OperationKind::Catalog if data.has("harnesses") => {
            count(data.list(&["harnesses"]).len(), "harness", "harnesses")
        }
        OperationKind::Catalog if data.has("models") => {
            count(data.list(&["models"]).len(), "model", "models")
        }
        _ => None,
    }
}

fn session(data: &Fields<'_>, asked: Option<SessionId>) -> Option<SessionRef> {
    let nested = data.object("session");
    let from = if nested.is_empty() { data } else { &nested };
    let id = from.number(&["sessionId"]).and_then(SessionId::new).or(asked)?;
    let chosen = nested.object("selection");
    Some(SessionRef {
        selection: identity(if chosen.is_empty() { from } else { &chosen }),
        title: from.text(&["title", "name"]).and_then(|title| line(&title, 300)),
        ..bare(id, from.number(&["taskId"]).and_then(TaskId::new))
    })
}

fn changed(changes: &Fields<'_>) -> Option<ChangeSummary> {
    let mut files: Vec<ChangedFile> = Vec::new();
    for file in changes.list(&["files"]) {
        let file = Fields::of(file.get());
        let count = |key| file.number(&[key]).and_then(|n| u64::try_from(n).ok()).unwrap_or(0);
        let path = file.text(&["path"]).filter(|path| utf16_len(path) <= 1000);
        let Some(path) = path else { continue };
        if files.len() < 3 && files.iter().all(|known| known.path != path) {
            let status = match file.text(&["status"]).as_deref() {
                Some("A") => FileStatus::Added,
                Some("D") => FileStatus::Deleted,
                _ => FileStatus::Modified,
            };
            files.push(ChangedFile { added: count("add"), deleted: count("del"), path, status });
        }
    }
    let total = changes.number(&["total"]).and_then(|n| usize::try_from(n).ok()).unwrap_or(0);
    (!files.is_empty()).then(|| ChangeSummary {
        total: total.max(files.len()),
        files,
        shared: changes.is_true("shared"),
        ..ChangeSummary::default()
    })
}

fn agent_id(id: &str) -> Option<String> {
    valid_id(id).then(|| id.to_owned())
}

pub(super) fn valid_id(id: &str) -> bool {
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_');
    (1..=256).contains(&id.len()) && id.chars().all(plain)
}

/// The contract tells fewer states apart than the harness does.
pub fn status(status: WorkStatus) -> AgentStatus {
    match status {
        WorkStatus::Pending => AgentStatus::Pending,
        WorkStatus::Running => AgentStatus::Running,
        WorkStatus::Waiting => AgentStatus::Waiting,
        WorkStatus::Paused => AgentStatus::Paused,
        WorkStatus::Completed => AgentStatus::Completed,
        WorkStatus::Interrupted | WorkStatus::Stopped | WorkStatus::Closed => AgentStatus::Stopped,
        WorkStatus::Error => AgentStatus::Error,
        WorkStatus::Unavailable => AgentStatus::Unavailable,
    }
}

/// States as tools and agents spell them.
fn worded(word: &str) -> Option<AgentStatus> {
    Some(match word {
        "requires_action" | "waiting" => AgentStatus::Waiting,
        "queued" | "not_started" | "acceptance_pending" | "created" | "pending"
        | "pending_init" | "pendingInit" | "starting" => AgentStatus::Pending,
        "accepted" | "active" | "running" | "inProgress" => AgentStatus::Running,
        "errored" | "systemError" | "failed" | "error" => AgentStatus::Error,
        "paused" => AgentStatus::Paused,
        "completed" | "idle" | "done" => AgentStatus::Completed,
        "stopped" | "interrupted" | "shutdown" | "cancelled" => AgentStatus::Stopped,
        "notFound" | "not_found" | "archived" | "gone" => AgentStatus::Unavailable,
        _ => return None,
    })
}

/// The agents of a folded turn: every launch and the latest that happened to
/// them, within what the contract allows.
#[derive(Default)]
pub struct Index(Vec<AgentEntry>);

impl Index {
    pub fn add(&mut self, entry: AgentEntry) {
        use OperationKind as K;
        let kind = entry.operation.kind;
        if is_launch(&entry) {
            let same = |other: &&mut AgentEntry| is_launch(other) && is_same_agent(other, &entry);
            if let Some(known) = self.0.iter_mut().find(same) {
                if entry.result.is_some() || known.result.is_none() {
                    *known = AgentEntry { id: known.id.clone(), ..entry };
                }
                return;
            }
        } else if !matches!(kind, K::Wait | K::NativeWait | K::Message | K::Stop) {
            return;
        }
        if self.0.len() == MOST {
            // Launches stay. What happened to them is kept in their entry.
            let Some(at) = self.0.iter().position(|known| !is_launch(known)) else {
                self.fold(&entry);
                return;
            };
            let oldest = self.0.remove(at);
            self.fold(&oldest);
        }
        self.0.push(entry);
    }

    fn fold(&mut self, entry: &AgentEntry) {
        let (Some(result), Some(ended)) = (&entry.result, entry.ended_at) else { return };
        if is_launch(entry) || entry.failed {
            return;
        }
        for launch in self.0.iter_mut().filter(|known| is_launch(known) && known.at <= ended) {
            let Some(child) = &mut launch.result else { continue };
            let seen =
                result.agents.iter().find(|agent| Some(&agent.agent_id) == child.agent_id.as_ref());
            let session = |result: &OperationResult| result.session.as_ref().map(|s| s.session_id);
            let direct = (child.agent_id.is_some() && result.agent_id == child.agent_id)
                || (session(child).is_some() && session(result) == session(child));
            let status = seen.map(|agent| agent.status).or(result.status.filter(|_| direct));
            if let Some(status) = status {
                let detail =
                    seen.and_then(|agent| agent.detail.clone()).or_else(|| result.detail.clone());
                child.status = Some(status);
                child.detail = detail.or_else(|| child.detail.take());
                launch.ended_at = Some(ended);
            }
        }
    }

    pub fn entries(self) -> Vec<AgentEntry> {
        self.0
    }
}

fn is_launch(entry: &AgentEntry) -> bool {
    matches!(entry.operation.kind, OperationKind::Launch | OperationKind::Native)
}

fn is_same_agent(a: &AgentEntry, b: &AgentEntry) -> bool {
    let request = |entry: &AgentEntry| entry.operation.request_id.clone();
    let agent = |entry: &AgentEntry| entry.result.as_ref()?.agent_id.clone();
    let session = |entry: &AgentEntry| Some(entry.result.as_ref()?.session.as_ref()?.session_id);
    (request(a).is_some() && request(a) == request(b))
        || (agent(a).is_some() && agent(a) == agent(b))
        || (session(a).is_some() && session(a) == session(b))
}
