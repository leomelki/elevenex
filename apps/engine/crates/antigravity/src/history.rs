//! Saved conversations, read from the CLI's own step logs.
//!
//! A copied conversation logs only the steps it adds, starting with the number
//! it was cut at. What came before is in the log of the one it was copied
//! from, so the copy's saved state says which logs to read and up to where:
//! `{"inherited": [{"id": "…", "before": 6}]}`, oldest first. Nothing else is
//! kept, and a log that was deleted shows up as a gap, not as an error.

use base::{Error, Millis, Result};
use harness::{
    AgentPage, Body, Cut, Fork, Item, Json, Notice, NoticeKind, Saved, Timeline, Tone, WorkStatus,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};

use crate::transcript::{Projector, Row, Step, step_of};

const IMAGE_LIMIT: u64 = 32 * 1024 * 1024;
const PAGE: usize = 100;

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct Part {
    pub id: String,
    /// The first step that is no longer shared.
    pub before: u64,
}

#[derive(Default, Deserialize, Serialize)]
struct State {
    #[serde(default)]
    inherited: Vec<Part>,
}

fn lineage(saved: &Saved) -> Vec<Part> {
    saved.state.as_ref().and_then(Json::read::<State>).unwrap_or_default().inherited
}
pub fn state(inherited: Vec<Part>) -> Option<Json> {
    (!inherited.is_empty()).then(|| Json::from_value(&json!(State { inherited })))
}

/// The folder of one conversation. Ids come from saved state and from agents,
/// so they must not be able to name anything else.
fn folder(brain: &Path, id: &str) -> Result<PathBuf> {
    let plain = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'-';
    if id.is_empty() || id.len() > 80 || !id.bytes().all(plain) {
        return Err(Error::invalid("That is not an Antigravity conversation."));
    }
    Ok(brain.join(id))
}
pub fn log(brain: &Path, id: &str) -> Result<PathBuf> {
    Ok(folder(brain, id)?.join(".system_generated").join("logs").join("transcript_full.jsonl"))
}

/// Reads whole lines. One still being written has no newline yet and is left.
pub struct Lines {
    file: BufReader<File>,
    pub offset: u64,
    line: Vec<u8>,
}

impl Lines {
    /// `None` if there is no log. The CLI creates it with the first step.
    pub fn open(path: &Path, offset: u64) -> Result<Option<Self>> {
        let mut file = match File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                let text = "Antigravity's saved conversation could not be read.";
                return Err(Error::internal(text).source_error(error));
            }
        };
        file.seek(SeekFrom::Start(offset))?;
        let file = BufReader::with_capacity(128 * 1024, file);
        Ok(Some(Self { file, offset, line: Vec::new() }))
    }
    pub fn next(&mut self) -> Result<Option<&[u8]>> {
        self.line.clear();
        self.file.read_until(b'\n', &mut self.line)?;
        if self.line.last() != Some(&b'\n') {
            return Ok(None);
        }
        self.offset += self.line.len() as u64;
        Ok(Some(&self.line))
    }
}

pub fn parse(line: &[u8]) -> Option<Step<'_>> {
    // One damaged line must not hide the rest of a conversation.
    let step = serde_json::from_slice(line);
    step.inspect_err(|error| tracing::warn!(%error, "skipped a damaged Antigravity step")).ok()
}

struct Bookmark {
    path: PathBuf,
    modified: Option<SystemTime>,
    offset: u64,
    /// The last bytes before `offset`. If they changed, the log was rewritten.
    seam: Vec<u8>,
    projector: Projector,
}

pub fn read(brain: &Path, saved: &Saved, previous: Option<Arc<Timeline>>) -> Result<Arc<Timeline>> {
    let path = log(brain, &saved.native_id)?;
    let metadata = std::fs::metadata(&path).ok();
    let modified = metadata.as_ref().and_then(|metadata| metadata.modified().ok());
    let length = metadata.map_or(0, |metadata| metadata.len());
    let mark = previous.as_ref().and_then(|timeline| timeline.bookmark.downcast_ref::<Bookmark>());
    let mark = mark.filter(|mark| mark.path == path);
    if let (Some(previous), Some(mark)) = (&previous, mark) {
        if (mark.offset, mark.modified) == (length, modified) {
            return Ok(previous.clone());
        }
        if length >= mark.offset && seam(&path, mark.offset)? == mark.seam {
            let (items, projector) = (previous.items.clone(), mark.projector.clone());
            return follow(path, modified, mark.offset, items, projector, previous.epoch);
        }
    }
    let mut items = Vec::new();
    let mut projector = Projector::default();
    for part in lineage(saved) {
        let mut lines = Lines::open(&log(brain, &part.id)?, 0)?;
        if lines.is_none() {
            items.push(Arc::new(missing(&part)));
        }
        while let Some(line) = lines.as_mut().map(Lines::next).transpose()?.flatten() {
            let Some(step) = parse(line) else { continue };
            if step.step_index >= part.before {
                break;
            }
            apply(&mut items, projector.step(&step));
        }
    }
    let epoch = mark.and(previous.as_ref()).map_or(0, |previous| previous.epoch + 1);
    follow(path, modified, 0, items, projector, epoch)
}

fn follow(
    path: PathBuf,
    modified: Option<SystemTime>,
    offset: u64,
    mut items: Vec<Arc<Item>>,
    mut projector: Projector,
    epoch: u64,
) -> Result<Arc<Timeline>> {
    let mut end = offset;
    if let Some(mut lines) = Lines::open(&path, offset)? {
        while let Some(line) = lines.next()? {
            if let Some(step) = parse(line) {
                apply(&mut items, projector.step(&step));
            }
        }
        end = lines.offset;
    }
    let seam = seam(&path, end)?;
    let bookmark = Bookmark { path, modified, offset: end, seam, projector };
    // A log only grows within an epoch, and each change grows it.
    let bookmark = Box::new(bookmark);
    Ok(Arc::new(Timeline { items, epoch, revision: end, bookmark }))
}

fn apply(items: &mut Vec<Arc<Item>>, rows: Vec<Row>) {
    for row in rows {
        let earlier = row.replaces.then(|| items.iter().rposition(|item| item.id == row.item.id));
        match earlier.flatten() {
            Some(position) => items[position] = Arc::new(row.item),
            None => items.push(Arc::new(row.item)),
        }
    }
}

fn seam(path: &Path, offset: u64) -> Result<Vec<u8>> {
    let length = usize::try_from(offset).unwrap_or(64).min(64);
    let mut bytes = vec![0; length];
    if length > 0 {
        let mut file = File::open(path)?;
        file.seek(SeekFrom::Start(offset - length as u64))?;
        file.read_exact(&mut bytes)?;
    }
    Ok(bytes)
}

fn missing(part: &Part) -> Item {
    let title = "Earlier messages are no longer on this machine".to_owned();
    let (kind, tone) = (NoticeKind::Notification, Tone::Warning);
    let body = Body::Notice(Notice { kind, tone, title, detail: String::new(), inbound: None });
    Item { id: format!("missing:{}", part.id).into(), at: Millis(0), body }
}

/// What to ask of the CLI for a copy, and what the copy will inherit.
#[derive(Debug, PartialEq)]
pub enum Copy {
    /// Nothing is kept, so there is nothing to copy.
    Empty,
    /// The CLI cuts after the turn that contains this step, or not at all.
    At(Option<u64>, Vec<Part>),
}

pub fn plan(brain: &Path, fork: &Fork) -> Result<Copy> {
    let unknown =
        || Error::not_found("That message is no longer in the conversation.").code("no-message");
    let mut parts = lineage(&fork.from);
    let start = parts.last().map_or(0, |part| part.before);
    parts.push(Part { id: fork.from.native_id.clone(), before: u64::MAX });
    // Prompts are the only places the CLI can cut, and the only ones asked for.
    let (mut prompts, mut last) = (Vec::new(), None);
    for part in &parts {
        let mut lines = Lines::open(&log(brain, &part.id)?, 0)?;
        while let Some(line) = lines.as_mut().map(Lines::next).transpose()?.flatten() {
            let Some(step) = parse(line).filter(|step| step.step_index < part.before) else {
                continue;
            };
            last = Some(step.step_index);
            if step.is_prompt() {
                prompts.push(step.step_index);
            }
        }
    }
    let cut = match &fork.cut {
        Cut::End => None,
        Cut::Before(item) => {
            let step = step_of(item).filter(|step| prompts.contains(step));
            Some(step.ok_or_else(unknown)?)
        }
        Cut::After(item) => {
            let step = step_of(item).filter(|step| last.is_some_and(|last| *step <= last));
            let step = step.ok_or_else(unknown)?;
            prompts.iter().copied().find(|prompt| *prompt > step)
        }
    };
    let end = cut.unwrap_or_else(|| last.map_or(start, |last| last + 1));
    if end == 0 {
        return Ok(Copy::Empty);
    }
    let mut from = 0;
    parts.retain_mut(|part| {
        let used = from < end;
        from = part.before;
        part.before = part.before.min(end);
        used
    });
    Ok(Copy::At(cut.map(|cut| cut - 1), parts))
}

/// The bytes of an image attached to a step.
pub fn image(brain: &Path, saved: &Saved, item: &str, index: usize) -> Result<Vec<u8>> {
    let gone = || Error::not_found("That image is no longer available.").code("no-image");
    let mut wanted = step_of(item).ok_or_else(gone)?;
    if let Some(call) = item.strip_suffix(":result").and_then(|call| call.split(':').nth(1)) {
        // Results follow their reply in the order of its calls.
        wanted += 1 + call.parse::<u64>().map_err(|_| gone())?;
    }
    let own = Part { id: saved.native_id.clone(), before: u64::MAX };
    let parts = lineage(saved).into_iter().chain([own]);
    let part = parts.into_iter().find(|part| wanted < part.before).ok_or_else(gone)?;
    let mut lines = Lines::open(&log(brain, &part.id)?, 0)?.ok_or_else(gone)?;
    while let Some(line) = lines.next()? {
        let Some(step) = parse(line).filter(|step| step.step_index == wanted) else { continue };
        let media = step.media.get(index).ok_or_else(gone)?;
        // The log names a path. Only files the CLI filed with this
        // conversation are its attachments.
        let own = folder(brain, &part.id)?.canonicalize().map_err(|_| gone())?;
        let path = Path::new(&media.uri).canonicalize().map_err(|_| gone())?;
        if !path.starts_with(own) || std::fs::metadata(&path)?.len() > IMAGE_LIMIT {
            return Err(gone());
        }
        return Ok(std::fs::read(path)?);
    }
    Err(gone())
}

/// A page of a subagent's own log. `running` says whether its parent is live.
pub fn agent(
    brain: &Path,
    saved: &Saved,
    id: &str,
    before: Option<&str>,
    running: bool,
) -> Result<AgentPage> {
    let refused = || Error::not_found("This conversation has no such agent.").code("no-agent");
    let own = saved.native_id.clone();
    let parents = lineage(saved).into_iter().map(|part| part.id).chain([own]);
    let record = parents.into_iter().find_map(|parent| record(brain, &parent, id, 0));
    let record = record.ok_or_else(refused)?;
    let mut projector = Projector::default();
    let (mut items, mut prompt, mut ended, mut failed) = (Vec::new(), None, false, false);
    let mut lines = Lines::open(&log(brain, id)?, 0)?;
    while let Some(line) = lines.as_mut().map(Lines::next).transpose()?.flatten() {
        let Some(step) = parse(line) else { continue };
        ended = step.is_last();
        failed = ended && step.is_failed();
        let rows = projector.step(&step);
        // Its assignment arrives as the first message.
        if prompt.is_none() {
            prompt = rows.first().map(|row| match &row.item.body {
                Body::Notice(notice) => notice.detail.clone(),
                Body::User(message) => message.text.clone(),
                _ => String::new(),
            });
            continue;
        }
        apply(&mut items, rows);
    }
    let end = match before {
        Some(cursor) => cursor.parse().map_err(|_| Error::invalid("Invalid cursor."))?,
        None => items.len(),
    };
    let end = items.len().min(end);
    let start = end.saturating_sub(PAGE);
    let killed = record["state"] == "SUBAGENT_STATE_KILLED";
    let role = record["subagentDescriptor"]["role"].as_str().map(str::to_owned);
    Ok(AgentPage {
        agent_id: id.into(),
        title: role.clone().unwrap_or_else(|| "Subagent".into()),
        name: role,
        role: record["subagentDescriptor"]["typeName"].as_str().map(str::to_owned),
        status: match () {
            () if killed => WorkStatus::Stopped,
            () if failed => WorkStatus::Error,
            () if ended => WorkStatus::Completed,
            () if running => WorkStatus::Running,
            () => WorkStatus::Unavailable,
        },
        starting: prompt.is_none() && running,
        prompt: prompt.unwrap_or_default(),
        model: None,
        context: None,
        before: (start > 0).then(|| start.to_string()),
        items: items[start..end].to_vec(),
        partial: false,
        reported: None,
    })
}

/// The CLI files a record of each subagent with the agent that started it.
/// Subagents can start their own, five levels deep.
fn record(brain: &Path, parent: &str, id: &str, depth: u8) -> Option<Value> {
    folder(brain, id).ok()?;
    let records = folder(brain, parent).ok()?.join(".system_generated").join("subagents");
    if let Ok(text) = std::fs::read(records.join(format!("{id}.json"))) {
        return serde_json::from_slice(&text).ok();
    }
    if depth == 5 {
        return None;
    }
    std::fs::read_dir(records).ok()?.flatten().take(256).find_map(|entry| {
        let name = entry.file_name();
        record(brain, name.to_str()?.strip_suffix(".json")?, id, depth + 1)
    })
}
