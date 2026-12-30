//! Saved conversations, read through Codex.
//!
//! Codex keeps an index of its transcripts and serves it a page at a time,
//! whether or not the conversation is open. We read that instead of the
//! rollout files: those are compressed after some weeks, are split and chained
//! by forks and edits, and mostly hold what only the model reads. The largest
//! conversation at hand is a few megabytes this way and takes about 60 ms.
//! Items also come in exactly the shape they had live, so ids cannot differ.
//!
//! The file is still what tells us whether anything changed. While it has the
//! same size and time nothing is read, and Codex is not even started.

use crate::{
    live::Live,
    memory::Memory,
    server::{Lease, Server},
    translate::{self, Place, ended_at, settle},
    wire::{Entry, Page, ThreadItem, ThreadReply, Turn, lenient},
};
use base::{Context, Error, Kind, Millis, Result};
use harness::{AgentPage, Body, Item, Json, Saved, Timeline, WorkStatus};
use rustc_hash::FxHashMap;
use serde_json::{Value, json};
use std::{
    borrow::Cow,
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{Arc, atomic::Ordering},
    time::{Duration, SystemTime},
};

/// Codex caps pages at 100 turns. One turn can hold hundreds of items.
const TURNS: [u32; 4] = [2, 8, 32, 100];
const AGENT_PAGE: u32 = 100;
/// Codex writes the file first and its index right after. A file that changed
/// this recently is read again next time, in case we were in between.
const SETTLING: Duration = Duration::from_secs(2);

/// What the next read needs to know.
struct Bookmark {
    thread: String,
    state: Option<Json>,
    file: Option<File>,
    /// Counts what an open conversation adds that is not in the file.
    live: Option<u64>,
    turns: Vec<Arc<TurnPart>>,
}
/// A conversation's file at one moment.
#[derive(Debug)]
struct File {
    /// As Codex names it, also when it has compressed the file since.
    path: PathBuf,
    size: u64,
    modified: SystemTime,
    settled: bool,
}
impl File {
    async fn read(path: PathBuf) -> Option<Self> {
        let about = match tokio::fs::metadata(&path).await {
            Ok(about) => about,
            Err(_) => {
                let mut compressed = path.clone().into_os_string();
                compressed.push(".zst");
                tokio::fs::metadata(compressed).await.ok()?
            }
        };
        let modified = about.modified().ok()?;
        let settled = modified.elapsed().is_ok_and(|age| age > SETTLING);
        Some(Self { path, size: about.len(), modified, settled })
    }
    async fn unchanged(&self) -> bool {
        self.settled
            && Self::read(self.path.clone())
                .await
                .is_some_and(|now| (now.size, now.modified) == (self.size, self.modified))
    }
}

/// One turn, ready to be put in order with the others.
#[derive(Debug)]
struct TurnPart {
    id: String,
    /// It is over, so it will not change by itself.
    over: bool,
    parts: Vec<Arc<Item>>,
    /// Results of commands that outlived the turn.
    later: Vec<Arc<Item>>,
    ending: Option<Arc<Item>>,
}

pub async fn read(
    server: &Server,
    live: Option<Arc<Live>>,
    saved: Saved,
    previous: Option<Arc<Timeline>>,
) -> Result<Arc<Timeline>> {
    let memory = Memory::read(saved.state.as_ref());
    let version = live.as_ref().map(|live| live.version.load(Ordering::Acquire));
    let bookmark = previous
        .as_ref()
        .and_then(|previous| previous.bookmark.downcast_ref::<Bookmark>())
        .filter(|mark| mark.thread == saved.native_id);
    if let (Some(mark), Some(previous)) = (bookmark, &previous)
        && mark.live == version
        && mark.state == saved.state
        && let Some(file) = &mark.file
        && file.unchanged().await
        && is_current(server, &saved.native_id, &file.path).await
    {
        return Ok(previous.clone());
    }

    let lease = server.lease().await?;
    let begins =
        memory.fresh || live.is_some() && bookmark.is_none_or(|mark| mark.turns.is_empty());
    let thread = match thread(&lease, &saved.native_id).await {
        Ok(thread) => thread,
        Err(error) if is_missing(&error) => {
            // Codex saves a conversation with its first prompt.
            return if memory.fresh { Ok(Timeline::empty()) } else { Err(missing()) };
        }
        Err(error) if is_unwritten(&error) => {
            return if begins { Ok(Timeline::empty()) } else { Err(missing()) };
        }
        Err(error) => return Err(error),
    };
    // Before reading, so that what is written meanwhile is noticed next time.
    let file = match thread.path {
        Some(path) => File::read(path.into()).await,
        None => None,
    };
    let known = bookmark.map_or(&[][..], |mark| &mark.turns);
    let late = live.as_ref().map(|live| live.late.lock().clone()).unwrap_or_default();
    let mut turns = match turns(&lease, &saved.native_id, known, &late).await {
        Err(error) if begins && is_unwritten(&error) => return Ok(Timeline::empty()),
        turns => turns?,
    };
    if turns.is_empty() && !thread.preview.is_empty() {
        index(&lease, &saved.native_id).await?;
        turns = self::turns(&lease, &saved.native_id, &[], &[]).await?;
    }
    let items = merge(&turns, &memory, live.as_deref());

    let (epoch, revision) = match &previous {
        Some(previous) if previous.items == items => (previous.epoch, previous.revision),
        Some(previous) => {
            let grew = items.len() >= previous.items.len()
                && previous.items.iter().zip(&items).all(|(old, new)| old.id == new.id);
            (previous.epoch + u64::from(!grew), previous.revision + 1)
        }
        None => (1, 1),
    };
    let bookmark =
        Bookmark { thread: saved.native_id, state: saved.state, file, live: version, turns };
    Ok(Arc::new(Timeline { items, epoch, revision, bookmark: Box::new(bookmark) }))
}

/// Editing a conversation in Codex itself continues it in another file. Only
/// Codex knows, so this is asked when it is running anyway.
async fn is_current(server: &Server, id: &str, path: &Path) -> bool {
    let Some(lease) = server.running().await else { return true };
    match thread(&lease, id).await {
        Ok(thread) => thread.path.is_some_and(|current| Path::new(&current) == path),
        Err(_) => false,
    }
}

pub async fn thread(lease: &Lease, id: &str) -> Result<crate::wire::Thread> {
    let reply: ThreadReply = lease.call("thread/read", json!({ "threadId": id })).await?;
    Ok(reply.thread)
}
pub fn missing() -> Error {
    Error::not_found("Codex no longer has this conversation.").code("missing-history")
}
/// Codex refuses with these words when it has nothing under an id.
pub fn is_missing(error: &Error) -> bool {
    let words = error.message();
    error.has_code("codex-refused")
        && ["no rollout found", "thread not loaded", "thread not found", "not materialized"]
            .iter()
            .any(|known| words.contains(known))
}

/// With the first prompt Codex creates a conversation's file a moment before it
/// writes the first line. In between it fails to read the file, or says that it
/// cannot list turns yet. Both only mean "nothing" where a conversation begins.
fn is_unwritten(error: &Error) -> bool {
    let words = error.message();
    match error.code_str() {
        Some("codex-failed") => words.contains("rollout at") && words.ends_with("is empty"),
        Some("codex-refused") => words.contains("list_turns is not supported yet"),
        _ => false,
    }
}

/// Rebuild the index of a conversation it does not cover, such as one copied
/// from another machine. Without it Codex would report an empty conversation.
async fn index(lease: &Lease, id: &str) -> Result<()> {
    tracing::info!(id, "asking Codex to index a conversation");
    let quiet = json!({ "threadId": id, "excludeTurns": true,
        "config": { "thread_unload_delay_secs": 0, "features.apps": false } });
    let opened = lease.call::<Value>("thread/resume", quiet).await;
    let _ = lease.call::<Value>("thread/unsubscribe", json!({ "threadId": id })).await;
    opened.map(drop).map_err(|error| {
        Error::unavailable("Codex could not open the history of this conversation.")
            .code("history-unindexed")
            .source_error(Error::from(error))
    })
}

/// The turns, oldest first. Reads backwards until one that is known and over,
/// and takes the rest from what is known.
async fn turns(
    lease: &Lease,
    id: &str,
    known: &[Arc<TurnPart>],
    late: &[String],
) -> Result<Vec<Arc<TurnPart>>> {
    let positions: FxHashMap<&str, usize> =
        known.iter().enumerate().map(|(index, turn)| (turn.id.as_str(), index)).collect();
    // Everything from the oldest turn that changed after it ended.
    let from = late.iter().filter_map(|turn| positions.get(turn.as_str())).min();
    let from = from.copied().unwrap_or(known.len());
    let mut new = Vec::new();
    let mut cursor: Option<String> = None;
    let mut sizes = TURNS.into_iter();
    let mut size = TURNS[0];
    loop {
        size = sizes.next().unwrap_or(size);
        let params = json!({
            "threadId": id,
            "limit": if known.is_empty() { TURNS[2] } else { size },
            "cursor": cursor,
            "sortDirection": "desc",
            "itemsView": "full",
        });
        let page: Page<Turn> = match lease.call("thread/turns/list", params).await {
            Ok(page) => page,
            Err(error) => {
                let error = Error::from(error);
                // Loaded, and not yet given anything to save.
                return if is_missing(&error) { Ok(Vec::new()) } else { Err(error) };
            }
        };
        cursor = page.next_cursor;
        let parts = tokio::task::spawn_blocking(move || {
            page.data.iter().map(|turn| Arc::new(part(turn))).collect::<Vec<_>>()
        });
        for turn in parts.await.context(Kind::Internal, "Reading a conversation failed.")? {
            let position = positions.get(turn.id.as_str());
            if let Some(&position) = position.filter(|&&at| at < from && known[at].over) {
                let mut turns = known[..=position].to_vec();
                turns.extend(new.into_iter().rev());
                return Ok(turns);
            }
            new.push(turn);
        }
        if cursor.is_none() {
            new.reverse();
            return Ok(new);
        }
    }
}

/// Saved items come in the order they completed. People saw them in the order
/// they started, with results where they arrived.
fn part(turn: &Turn) -> TurnPart {
    let begun = turn.started_at.unwrap_or_default() * 1000;
    // Seconds, so anything within the last one still belongs to the turn.
    let over_at = turn.completed_at.map(|at| at * 1000 + 999);
    let mut items: Vec<(i64, i64, ThreadItem)> = Vec::with_capacity(turn.items.len());
    let mut clock = begun;
    for item in turn.items.iter().filter_map(|raw| lenient::<ThreadItem>(raw)) {
        // Older conversations have no times. Those keep their order.
        let start = item.started_at_ms.or(item.completed_at_ms).unwrap_or(clock);
        let end = item.completed_at_ms.unwrap_or(start);
        clock = start.max(clock);
        items.push((start, end, item));
    }
    items.sort_by_key(|(start, ..)| *start);

    let (mut parts, mut later) = (Vec::new(), Vec::new());
    let mut first = true;
    for (start, end, item) in &items {
        let place = Place { turn: &turn.id, first, live: false };
        first &= translate::is_housekeeping(item.kind);
        if let Some(opening) = translate::opening(item, place, Millis(*start)) {
            parts.push(Arc::new(opening));
        }
        if let Some(outcome) = translate::outcome(item, place, Millis(*end)) {
            let part = Arc::new(outcome);
            let outlived = over_at.is_some_and(|over| *end > over);
            if outlived { later.push(part) } else { parts.push(part) }
        }
    }
    parts.sort_by_key(|part| part.at);
    TurnPart {
        id: turn.id.clone(),
        over: turn.status != "inProgress",
        parts,
        later,
        ending: translate::ending(turn, ended_at(turn)).map(Arc::new),
    }
}

fn merge(turns: &[Arc<TurnPart>], memory: &Memory, live: Option<&Live>) -> Vec<Arc<Item>> {
    // Only the few turns with unsaved items need copying and sorting.
    let mut extra: FxHashMap<String, Vec<Arc<Item>>> = FxHashMap::default();
    for saved in &memory.extras {
        extra
            .entry(saved.turn.clone())
            .or_default()
            .extend(saved.items().into_iter().map(Arc::new));
    }
    // Codex only saves a command when it ends.
    if let Some(live) = live {
        for item in live.running.lock().values() {
            if let Some((turn, _)) = translate::split_id(&item.id) {
                extra.entry(turn.to_owned()).or_default().push(Arc::new(item.clone()));
            }
        }
    }

    let mut items: Vec<Arc<Item>> = Vec::new();
    let mut later: VecDeque<Arc<Item>> = VecDeque::new();
    // Where each agent was started, to note there how it ended.
    let mut started: FxHashMap<Arc<str>, usize> = FxHashMap::default();
    let mut add = |items: &mut Vec<Arc<Item>>, item: Arc<Item>| {
        match &item.body {
            Body::Call(call) if call.kind == harness::ToolKind::Agent => {
                if let Some(agent) = &call.agent {
                    started.insert(agent.id.clone(), items.len());
                }
            }
            Body::Notice(notice) => {
                if let Some(news) = &notice.inbound
                    && let Some(&at) = news.agent_id.as_ref().and_then(|id| started.get(id))
                {
                    settle(Arc::make_mut(&mut items[at]), news.delivery);
                }
            }
            _ => {}
        }
        items.push(item);
    };
    for turn in turns {
        let mut parts = Cow::Borrowed(&turn.parts);
        if let Some(mut added) = extra.remove(&turn.id) {
            // Codex may well save more one day.
            added.retain(|item| !turn.parts.iter().any(|saved| saved.id == item.id));
            if !added.is_empty() {
                let parts = parts.to_mut();
                parts.extend(added);
                parts.sort_by_key(|item| item.at);
            }
        }
        for item in parts.iter() {
            while let Some(ready) = later.pop_front_if(|late| late.at <= item.at) {
                add(&mut items, ready);
            }
            add(&mut items, item.clone());
        }
        if let Some(ending) = &turn.ending {
            add(&mut items, ending.clone());
        }
        if !turn.later.is_empty() {
            later.extend(turn.later.iter().cloned());
            later.make_contiguous().sort_by_key(|item| item.at);
        }
    }
    for item in later {
        add(&mut items, item);
    }
    items
}

/// Read one item again for a picture in it.
pub async fn image(server: &Server, thread: &str, id: &str, index: usize) -> Result<Vec<u8>> {
    use base64::Engine;
    let gone = || Error::not_found("This image is no longer available.");
    let (turn, item) = translate::split_id(id).ok_or_else(gone)?;
    let params = json!({ "threadId": thread, "turnId": turn, "itemIds": [item] });
    let lease = server.lease().await?;
    let page: Items = lease.call("thread/items/read", params).await?;
    let raw = page.data.into_iter().next().ok_or_else(gone)?.item;
    let decode = tokio::task::spawn_blocking(move || {
        let item: ThreadItem = lenient(&raw)?;
        let picture = translate::pictures(&item).into_iter().nth(index)?;
        let translate::Picture::Data { base64, .. } = picture else { return None };
        // JSON may write a slash as `\/`.
        let plain = base64.replace('\\', "");
        base64::engine::general_purpose::STANDARD.decode(plain).ok()
    });
    decode.await.context(Kind::Internal, "Reading an image failed.")?.ok_or_else(gone)
}
#[derive(serde::Deserialize)]
struct Items {
    data: Vec<Entry>,
}

/// A page of a subagent's transcript.
pub async fn agent(
    server: &Server,
    live: Option<Arc<Live>>,
    root: &str,
    agent: &str,
    before: Option<String>,
) -> Result<AgentPage> {
    let lease = server.lease().await?;
    let child = thread(&lease, agent).await?;
    if !belongs(&lease, root, child.parent_thread_id.clone()).await? {
        return Err(Error::not_found("This conversation did not start that agent."));
    }
    let params = json!({ "threadId": agent, "limit": AGENT_PAGE, "cursor": before,
        "sortDirection": "desc" });
    let page: Page<Entry> = lease.call("thread/items/list", params).await?;
    let last = json!({ "threadId": agent, "limit": 1, "sortDirection": "desc",
        "itemsView": "notLoaded" });
    let last: Page<Turn> = lease.call("thread/turns/list", last).await?;
    let last = last.data.into_iter().next();

    let mut turns: Vec<Turn> = Vec::new();
    for entry in page.data.into_iter().rev() {
        match turns.last_mut().filter(|turn| turn.id == entry.turn_id) {
            Some(turn) => turn.items.push(entry.item),
            None => turns.push(Turn {
                id: entry.turn_id,
                items: vec![entry.item],
                status: "inProgress".into(),
                error: None,
                started_at: child.created_at,
                completed_at: None,
            }),
        }
    }
    // Only the newest page shows how the agent's work ended.
    if let (None, Some(last)) = (&before, &last)
        && let Some(turn) = turns.last_mut().filter(|turn| turn.id == last.id)
    {
        turn.status.clone_from(&last.status);
        turn.started_at = last.started_at;
        turn.completed_at = last.completed_at;
        turn.error = last.error.as_ref().map(|error| crate::wire::TurnError {
            message: error.message.clone(),
            additional_details: error.additional_details.clone(),
        });
    }
    let parts: Vec<_> = turns.iter().map(|turn| Arc::new(part(turn))).collect();
    let items = merge(&parts, &Memory::default(), None);

    let status = match (child.status.name.as_str(), &last) {
        ("active", _) if !child.status.active_flags.is_empty() => WorkStatus::Waiting,
        ("active", _) => WorkStatus::Running,
        ("systemError", _) => WorkStatus::Error,
        // It was working when Codex went away.
        (_, Some(turn)) if turn.status == "inProgress" => WorkStatus::Interrupted,
        (_, Some(turn)) => crate::crew::finished(&turn.status),
        ("notLoaded", None) => WorkStatus::Unavailable,
        (_, None) => WorkStatus::Pending,
    };
    let path = spawned_as(child.source.as_deref());
    let task = child.preview.lines().find(|line| !line.trim().is_empty());
    let title = translate::agent_title(path.as_deref())
        .or_else(|| task.map(|task| base::clip(task, 120).text.to_owned()))
        .or_else(|| child.agent_nickname.clone())
        .unwrap_or_else(|| "Agent".into());
    let context = live.and_then(|live| live.crew.lock().agent(agent)?.context());
    Ok(AgentPage {
        agent_id: agent.into(),
        title,
        name: child.agent_nickname,
        role: child.agent_role,
        status,
        // A sealed assignment leaves the preview empty.
        prompt: child.preview,
        model: child.model,
        context,
        starting: items.is_empty() && matches!(status, WorkStatus::Running | WorkStatus::Pending),
        partial: items.is_empty() && status == WorkStatus::Unavailable,
        items,
        before: page.next_cursor,
        reported: None,
    })
}

/// Whether a chain of parents leads to this conversation, or to one it was
/// forked from: a fork still shows the agents its original started.
async fn belongs(lease: &Lease, root: &str, parent: Option<String>) -> Result<bool> {
    let mut parents = Vec::new();
    let mut next = parent;
    while let Some(id) = next.take().filter(|id| !parents.contains(id) && parents.len() < 16) {
        if id == root {
            return Ok(true);
        }
        next = thread(lease, &id).await.ok().and_then(|thread| thread.parent_thread_id);
        parents.push(id);
    }
    let mut seen = Vec::new();
    let mut origin = thread(lease, root).await?.forked_from_id;
    while let Some(id) = origin.take().filter(|id| !seen.contains(id) && seen.len() < 64) {
        if parents.contains(&id) {
            return Ok(true);
        }
        origin = thread(lease, &id).await.ok().and_then(|thread| thread.forked_from_id);
        seen.push(id);
    }
    Ok(false)
}

fn spawned_as(source: Option<&serde_json::value::RawValue>) -> Option<String> {
    let source: Value = serde_json::from_str(source?.get()).ok()?;
    source["subAgent"]["thread_spawn"]["agent_path"].as_str().map(str::to_owned)
}
