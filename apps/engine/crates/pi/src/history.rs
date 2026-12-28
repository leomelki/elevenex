//! Saved conversations: reading them, following their growth, copying them.

use base::{Context, Error, Kind, Millis, Result, uuid};
use base64::{Engine, prelude::BASE64_STANDARD};
use harness::{Cut, Fork, Item, Json, Saved, Timeline};
use memchr::memmem;
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};

use crate::{
    file::{self, Lines},
    project::{Message, Projector, Row},
};

/// Where Pi keeps this conversation. It is told to us when one starts.
pub fn path(saved: &Saved) -> Result<PathBuf> {
    let state = saved.state.as_ref().map(Json::value).unwrap_or_default();
    let path = state["file"].as_str().map(PathBuf::from).filter(|path| path.is_absolute());
    path.ok_or_else(|| Error::not_found("Pi's saved conversation is unknown.").code("no-history"))
}
pub fn state(path: &Path) -> Json {
    Json::from_value(&json!({ "file": path }))
}

struct Bookmark {
    path: PathBuf,
    modified: Option<SystemTime>,
    offset: u64,
    /// The last bytes before `offset`. If they changed, the file was rewritten.
    seam: Vec<u8>,
    leaf: Option<String>,
    projector: Projector,
}

const SEAM: usize = 64;

pub fn read(path: PathBuf, previous: Option<Arc<Timeline>>) -> Result<Arc<Timeline>> {
    let metadata = match std::fs::metadata(&path) {
        Ok(metadata) => metadata,
        // Pi creates the file with its first reply. Until then there is nothing.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(match previous {
                Some(gone) if !gone.items.is_empty() => Arc::new(Timeline {
                    items: vec![],
                    epoch: gone.epoch + 1,
                    revision: gone.revision + 1,
                    bookmark: Box::new(()),
                }),
                Some(empty) => empty,
                None => Timeline::empty(),
            });
        }
        Err(error) => return Err(file::explain(error)),
    };
    let modified = metadata.modified().ok();
    let mark = previous.as_ref().and_then(|timeline| timeline.bookmark.downcast_ref::<Bookmark>());
    if let (Some(previous), Some(mark)) = (&previous, mark.filter(|mark| mark.path == path)) {
        if mark.offset == metadata.len() && mark.modified == modified {
            return Ok(previous.clone());
        }
        if metadata.len() >= mark.offset
            && seam(&path, mark.offset)? == mark.seam
            && let Some(timeline) = extend(previous, mark, modified)?
        {
            return Ok(timeline);
        }
    }
    let mut projector = Projector::new(false);
    let mut items = Vec::new();
    let walked = file::walk(&path, |entry| apply(&mut items, entry.rows(&mut projector)))?;
    if walked.branch != 0 {
        items.clear();
        projector = Projector::new(false);
        file::read_at(&path, &walked.entries, |_, line| {
            if let Some(entry) = file::parse(line) {
                apply(&mut items, entry.rows(&mut projector));
            }
        })?;
    }
    // Not reached when lines were merely added, so a reader must start over.
    let epoch = previous.filter(|old| old.epoch >= walked.branch).map(|old| old.epoch + 1);
    let bookmark = Bookmark {
        seam: seam(&path, walked.end)?,
        path,
        modified,
        offset: walked.end,
        leaf: walked.leaf,
        projector,
    };
    Ok(Arc::new(Timeline {
        items,
        epoch: epoch.unwrap_or(walked.branch),
        revision: walked.end,
        bookmark: Box::new(bookmark),
    }))
}

/// Add what was appended. `None` if the conversation took another branch.
fn extend(
    previous: &Arc<Timeline>,
    mark: &Bookmark,
    modified: Option<SystemTime>,
) -> Result<Option<Arc<Timeline>>> {
    let mut lines = Lines::open(&mark.path, mark.offset)?;
    let mut projector = mark.projector.clone();
    let mut leaf = mark.leaf.clone();
    let mut items = previous.items.clone();
    while let Some((_, line)) = lines.next()? {
        let Some(entry) = file::parse(line) else { continue };
        if let Some(parent) = &entry.parent_id
            && parent.as_deref() != leaf.as_deref()
        {
            return Ok(None);
        }
        apply(&mut items, entry.rows(&mut projector));
        leaf = entry.id.map(|id| id.into_owned());
    }
    let offset = lines.offset;
    let bookmark = Bookmark {
        path: mark.path.clone(),
        modified,
        offset,
        seam: seam(&mark.path, offset)?,
        leaf,
        projector,
    };
    Ok(Some(Arc::new(Timeline {
        items,
        epoch: previous.epoch,
        // The file only grows within an epoch, and each change grows it.
        revision: offset,
        bookmark: Box::new(bookmark),
    })))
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
    let length = SEAM.min(usize::try_from(offset).unwrap_or(SEAM));
    let mut file = File::open(path).map_err(file::explain)?;
    file.seek(SeekFrom::Start(offset - length as u64))?;
    let mut bytes = vec![0; length];
    file.read_exact(&mut bytes)?;
    Ok(bytes)
}

/// Copy the conversation up to the cut into a file of its own.
pub fn fork(fork: &Fork) -> Result<Saved> {
    let source = path(&fork.from)?;
    let walked = file::walk(&source, |_| {})?;
    let kept = match &fork.cut {
        Cut::End => walked.entries.len(),
        Cut::Before(item) | Cut::After(item) => {
            let mut found = None;
            let mut end = None;
            let mut projector = Projector::new(false);
            file::read_at(&source, &walked.entries, |index, line| {
                let Some(entry) = file::parse(line) else { return };
                let rows = entry.rows(&mut projector);
                if found.is_none() {
                    found = rows.iter().any(|row| row.item.id == *item).then_some(index);
                } else if end.is_none() && rows.iter().any(|row| row.item.starts_turn()) {
                    end = Some(index);
                }
            })?;
            let missing = || Error::not_found("That message is no longer in the conversation.");
            let found = found.ok_or_else(|| missing().code("no-message"))?;
            match fork.cut {
                Cut::Before(_) => found,
                _ => end.unwrap_or(walked.entries.len()),
            }
        }
    };

    let id = uuid();
    let now = Millis::now().iso();
    let folder = folder_for(&source, &fork.cwd);
    std::fs::create_dir_all(&folder)?;
    let target = folder.join(format!("{}_{id}.jsonl", now.replace([':', '.'], "-")));
    let mut copy = Copy { path: target.clone(), done: false };
    let failed = "The conversation could not be copied.";
    let file = File::create_new(&target).context(Kind::Internal, failed)?;
    let mut out = BufWriter::new(file);
    let header = json!({
        "type": "session", "version": 3, "id": id, "timestamp": now,
        "cwd": fork.cwd, "parentSession": source,
    });
    writeln!(out, "{header}").context(Kind::Internal, failed)?;
    let mut wrote = Ok(());
    file::read_at(&source, &walked.entries[..kept], |_, line| {
        if wrote.is_ok() {
            wrote = out.write_all(line);
        }
    })?;
    wrote.and_then(|()| out.flush()).context(Kind::Internal, failed)?;
    copy.done = true;
    Ok(Saved { native_id: id, state: Some(state(&target)), cwd: fork.cwd.clone() })
}

/// Removes a copy that was not finished.
struct Copy {
    path: PathBuf,
    done: bool,
}
impl Drop for Copy {
    fn drop(&mut self) {
        if !self.done {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Pi files conversations by directory, which is how `pi --resume` finds them.
fn folder_for(source: &Path, cwd: &Path) -> PathBuf {
    let folder = source.parent().unwrap_or(source);
    let filed = |name: &str| name.starts_with("--") && name.ends_with("--");
    match (folder.file_name().and_then(|name| name.to_str()), folder.parent()) {
        (Some(name), Some(root)) if filed(name) => {
            let cwd = cwd.to_string_lossy();
            let cwd = cwd.strip_prefix(['/', '\\']).unwrap_or(&cwd);
            root.join(format!("--{}--", cwd.replace(['/', '\\', ':'], "-")))
        }
        // The person chose another place for all of them.
        _ => folder.to_owned(),
    }
}

/// The bytes of one image. Scans for the message instead of parsing them all.
pub fn image(path: &Path, item: &str, index: usize) -> Result<Vec<u8>> {
    let missing = || Error::not_found("That image is no longer available.").code("no-image");
    let mut parts = item.split(':');
    let message = parts.next().unwrap_or_default();
    let (time, nth) = match message.get(1..).unwrap_or_default().split_once('-') {
        Some((time, nth)) => (time, nth.parse().map_err(|_| missing())?),
        None => (message.get(1..).unwrap_or_default(), 1usize),
    };
    if time.is_empty() || !time.bytes().all(|b| b.is_ascii_digit()) {
        return Err(missing());
    }
    let block = match (parts.next(), parts.next()) {
        (None, _) => None,
        (Some(block), Some("result")) => Some(block.parse::<usize>().map_err(|_| missing())?),
        _ => return Err(missing()),
    };
    let role = if message.starts_with('u') { "user" } else { "assistant" };
    let mut wanted = time.to_owned();
    let mut call: Option<String> = None;
    let mut left = nth;
    let mut lines = Lines::open(path, 0)?;
    while let Some((_, line)) = lines.next()? {
        if memmem::find(line, wanted.as_bytes()).is_none() {
            continue;
        }
        let Some(entry) = file::parse(line) else { continue };
        let Some(Ok(message)) = entry.message.map(|m| serde_json::from_str::<Message>(m.get()))
        else {
            continue;
        };
        let found = match &call {
            Some(id) => message.role == "toolResult" && message.tool_call_id.as_deref() == Some(id),
            None => {
                let same =
                    message.role == role && message.at().is_some_and(|at| at.0.to_string() == time);
                left -= usize::from(same);
                same && left == 0
            }
        };
        if !found {
            continue;
        }
        if let (None, Some(block)) = (&call, block) {
            // An image a tool returned: go on to the result of this call.
            let id = message.content.0.get(block).and_then(|block| block.id.clone());
            // The raw line spells the id as JSON, so search for that.
            wanted = Value::from(id.clone().ok_or_else(missing)?).to_string();
            call = id;
            continue;
        }
        let image = message.content.images().nth(index).ok_or_else(missing)?;
        return BASE64_STANDARD
            .decode(image.data.as_bytes())
            .context(Kind::Internal, "The saved image is damaged.");
    }
    Err(missing())
}
