//! A saved conversation, read incrementally.
//!
//! The file is a log: Claude Code appends every event, and messages link to
//! their parent. The links alone are not a safe guide to what was said, since
//! parallel tools and retries fork them without anything having been taken
//! back. So messages are shown in the order they were written, and what a
//! rewind took back is removed again:
//!
//! - current versions write a mark that names the first message removed;
//! - before that, a prompt whose parent already had another prompt replaced it
//!   if the first was never answered, or if it was typed in a terminal, where
//!   rewinding was the only way to get there.

use crate::{
    locate::missing,
    reader::{self, Images, Reader},
    record::Record,
};
use base::{Error, Result};
use harness::{Body, Item, ItemId, Timeline};
use memchr::{memchr, memmem};
use parking_lot::Mutex;
use rustc_hash::{FxHashMap, FxHashSet, FxHasher};
use std::{
    fs::File,
    hash::Hasher,
    io::{self, Read, Seek, SeekFrom},
    ops::Range,
    path::{Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};

/// A saved message can hold several images. Nothing legitimate is larger.
const LINE_LIMIT: usize = 256 << 20;
const CHUNK: usize = 1 << 20;
/// Enough to notice that a file was rewritten rather than appended to.
const ANCHOR: usize = 256;

/// Shared by all timelines read from it, so that reading on costs only what
/// was added.
pub type Shared = Arc<Mutex<Transcript>>;

pub struct Transcript {
    path: PathBuf,
    /// Read this subagent's messages instead of the main conversation.
    agent: Option<Arc<str>>,
    stamp: Option<(u64, SystemTime)>,
    /// Bytes read, always up to the end of a line.
    read: u64,
    anchor: Vec<u8>,
    reader: Reader,
    items: Vec<Arc<Item>>,
    places: FxHashMap<ItemId, usize>,
    /// Parts of a transcript are sometimes written twice.
    seen: FxHashSet<u64>,
    turns: Vec<Turn>,
    /// Bytes holding messages that were taken back.
    cuts: Vec<Range<u64>>,
    first: u64,
    rewrites: u64,
    revision: u64,
}

/// A message that started a turn, where the conversation can be cut.
struct Turn {
    /// The prompt, unless Claude Code started the turn by itself.
    prompt: Option<ItemId>,
    parent: Option<u64>,
    offset: u64,
    item: usize,
    answered: bool,
}

impl Turn {
    fn is(&self, prompt: &str) -> bool {
        self.prompt.as_deref() == Some(prompt)
    }
}

impl Transcript {
    pub fn new(path: PathBuf, agent: Option<Arc<str>>) -> Self {
        Self {
            path,
            agent,
            stamp: None,
            read: 0,
            anchor: Vec::new(),
            reader: Reader::new(Images::Saved),
            items: Vec::new(),
            places: FxHashMap::default(),
            seen: FxHashSet::default(),
            turns: Vec::new(),
            cuts: Vec::new(),
            first: 0,
            rewrites: 0,
            revision: 0,
        }
    }
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn items(&self) -> &[Arc<Item>] {
        &self.items
    }
    /// Identifies the current content of `items`. The same file always gives
    /// the same values, also after a restart.
    pub fn version(&self) -> (u64, u64) {
        let changes = self.cuts.len() as u64 + self.rewrites;
        // Within what JavaScript represents exactly.
        (((self.first & 0xff_ffff_ffff) << 12) | (changes & 0xfff), self.revision)
    }

    /// Read what was added. Blocking.
    pub fn refresh(&mut self) -> io::Result<()> {
        // Opening a file that changed can make Windows scan all of it.
        let metadata = std::fs::metadata(&self.path)?;
        let stamp = (metadata.len(), metadata.modified()?);
        if self.stamp == Some(stamp) {
            return Ok(());
        }
        let mut file = File::open(&self.path)?;
        if !self.continues(&mut file, stamp.0)? {
            let rewrites = self.rewrites + 1;
            *self = Self::new(std::mem::take(&mut self.path), self.agent.take());
            self.rewrites = rewrites;
        }
        file.seek(SeekFrom::Start(self.read))?;
        self.append(file)?;
        // Taken before reading: a write since then is looked at next time.
        self.stamp = Some(stamp);
        Ok(())
    }

    fn continues(&self, file: &mut File, length: u64) -> io::Result<bool> {
        if self.read == 0 {
            return Ok(true);
        }
        if length < self.read {
            return Ok(false);
        }
        let mut found = vec![0; self.anchor.len()];
        file.seek(SeekFrom::Start(self.read - found.len() as u64))?;
        file.read_exact(&mut found)?;
        Ok(found == self.anchor)
    }

    fn append(&mut self, mut file: File) -> io::Result<()> {
        let mut buffer = Vec::with_capacity(CHUNK + CHUNK / 4);
        // How much of `buffer` has no line ending in it.
        let mut searched = 0;
        loop {
            if (&mut file).take(CHUNK as u64).read_to_end(&mut buffer)? == 0 {
                // What is left is a line still being written.
                return Ok(());
            }
            let mut start = 0;
            while let Some(found) = memchr(b'\n', &buffer[searched..]) {
                let end = searched + found + 1;
                self.line(&buffer[start..end - 1]);
                self.read += (end - start) as u64;
                (start, searched) = (end, end);
            }
            if start > 0 {
                self.anchor = buffer[start.saturating_sub(ANCHOR)..start].to_vec();
                buffer.drain(..start);
            }
            searched = buffer.len();
            if searched > LINE_LIMIT {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "endless line"));
            }
        }
    }

    /// `self.read` is where the line starts.
    fn line(&mut self, line: &[u8]) {
        // Requests are logged beside the conversation and can be most of the
        // file. They say what they are first.
        let kind =
            line.strip_prefix(b"{\"type\":\"").and_then(|rest| rest.get(..memchr(b'"', rest)?));
        match kind {
            Some(b"last-prompt") if memmem::find(line, b"\"rewound\":true").is_none() => return,
            None | Some(b"user" | b"assistant" | b"system" | b"attachment" | b"last-prompt") => {}
            Some(_) => return,
        }
        let Some(record) = Record::read(line) else { return };
        if let Some(removed) = record.rewound_to() {
            if let Some(index) = self.turns.iter().position(|turn| turn.is(removed)) {
                self.take_back(index);
            }
            return;
        }
        let wanted = match &self.agent {
            Some(agent) => record.is_sidechain() && record.agent == Some(agent),
            None => !record.is_sidechain(),
        };
        let Some(uuid) = record.uuid.filter(|_| wanted) else { return };
        if !self.seen.insert(key(uuid)) {
            return;
        }
        if self.first == 0 {
            self.first = key(uuid);
        }
        let mut items = Vec::new();
        self.reader.read(&record, line, &mut items);
        let parent = record.parent.map(key);
        let prompted = record.kind == "user"
            && items.iter().any(|item| *item.id == *uuid && item.starts_turn());
        if prompted {
            self.replace_earlier(&record, parent);
        }
        if prompted || record.starts_turn() {
            self.turns.push(Turn {
                prompt: prompted.then(|| uuid.into()),
                parent,
                offset: self.read,
                item: self.items.len(),
                answered: false,
            });
        } else if record.kind == "assistant"
            && record.message.as_ref().is_some_and(reader::is_reply)
            && let Some(turn) = self.turns.last_mut()
        {
            turn.answered = true;
        }
        for item in items {
            self.place(item, line.len());
        }
    }

    fn place(&mut self, item: Item, length: usize) {
        self.revision = self.read + length as u64;
        let item = Arc::new(item);
        match self.places.get(&item.id) {
            Some(&at) => self.items[at] = item,
            None => {
                self.places.insert(item.id.clone(), self.items.len());
                self.items.push(item);
            }
        }
    }

    /// Whether this prompt takes the place of an earlier one.
    fn replace_earlier(&mut self, record: &Record<'_>, parent: Option<u64>) {
        let same_place = |turn: &Turn| turn.prompt.is_some() && turn.parent == parent;
        let Some(index) = self.turns.iter().position(same_place) else { return };
        let answered = self.turns[index..].iter().any(|turn| turn.answered);
        // Driven by another program there is no rewinding without a mark, but
        // older versions could lose track of the last message.
        let driven = record.entrypoint.is_none_or(|program| program.starts_with("sdk"));
        if !(answered && driven) {
            self.take_back(index);
        }
    }

    fn take_back(&mut self, index: usize) {
        let kept = self.turns[index].item;
        self.cuts.push(self.turns[index].offset..self.read);
        self.turns.truncate(index);
        self.items.truncate(kept);
        self.places.retain(|_, place| *place < kept);
        self.revision = self.read;
    }

    /// Where to cut so that this prompt and everything after it is dropped.
    pub fn before(&self, prompt: &str) -> Option<u64> {
        self.turns.iter().find(|turn| turn.is(prompt)).map(|turn| turn.offset)
    }
    /// Where the turn after the one with this item starts, or the end.
    pub fn after(&self, item: &str) -> Option<u64> {
        let place = *self.places.get(item)?;
        let next = self.turns.iter().find(|turn| turn.item > place);
        Some(next.map_or(self.read, |turn| turn.offset))
    }
    /// Items from before one of these places.
    pub fn items_until(&self, offset: u64) -> &[Arc<Item>] {
        let next = self.turns.iter().find(|turn| turn.offset >= offset);
        &self.items[..next.map_or(self.items.len(), |turn| turn.item)]
    }
    pub fn end(&self) -> u64 {
        self.read
    }
    pub fn cuts(&self) -> &[Range<u64>] {
        &self.cuts
    }

    /// What a subagent was asked to do. Its transcript starts with it.
    pub fn assignment(&self) -> Option<&str> {
        match &self.items.first()?.body {
            Body::User(message) => Some(&message.text),
            _ => None,
        }
    }
}

/// The current content as a timeline. Returns `previous` if nothing changed.
pub fn timeline(shared: &Shared, previous: Option<&Arc<Timeline>>) -> io::Result<Arc<Timeline>> {
    let mut transcript = shared.lock();
    transcript.refresh()?;
    let (epoch, revision) = transcript.version();
    if let Some(previous) = previous
        && (previous.epoch, previous.revision) == (epoch, revision)
    {
        return Ok(previous.clone());
    }
    Ok(Arc::new(Timeline {
        items: transcript.items.clone(),
        epoch,
        revision,
        bookmark: Box::new(shared.clone()),
    }))
}

/// The bytes of an image in a saved message. Blocking.
///
/// The message is found by searching for its id, which is quick even in a very
/// large file and needs no index.
pub fn image(path: &Path, item: &str, index: usize) -> Result<Vec<u8>> {
    let not_found = || Error::not_found("This image is no longer available.");
    let needle = match item.strip_suffix(":result") {
        Some(call) => format!("\"tool_use_id\":\"{call}\""),
        None => format!("\"{item}\""),
    };
    let finder = memmem::Finder::new(needle.as_bytes());
    let mut file = File::open(path).map_err(|error| not_found().source_error(error))?;
    let mut buffer = Vec::new();
    loop {
        let more = (&mut file).take(CHUNK as u64).read_to_end(&mut buffer)? > 0;
        let whole = match memchr::memrchr(b'\n', &buffer) {
            Some(end) if more => end + 1,
            _ if more && buffer.len() <= LINE_LIMIT => continue,
            _ => buffer.len(),
        };
        let mut from = 0;
        while let Some(found) = finder.find(&buffer[from..whole]) {
            let at = from + found;
            let start = memchr::memrchr(b'\n', &buffer[..at]).map_or(0, |end| end + 1);
            let end = memchr(b'\n', &buffer[at..whole]).map_or(whole, |length| at + length);
            let data = Record::read(&buffer[start..end])
                .and_then(|record| reader::saved_image(&record, item, index));
            if let Some(data) = data {
                use base64::Engine;
                return base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .map_err(|error| not_found().source_error(error));
            }
            from = end;
        }
        if !more {
            return Err(not_found());
        }
        buffer.drain(..whole);
    }
}

/// A file that vanished is a conversation that is gone; the rest is a fault.
pub fn read_error(error: io::Error) -> Error {
    match error.kind() {
        io::ErrorKind::NotFound => missing().source_error(error),
        _ => Error::internal("This conversation's saved history could not be read.")
            .source_error(error),
    }
}

/// Ids are random, so a short hash of one is as good as the id.
fn key(uuid: &str) -> u64 {
    let mut hasher = FxHasher::default();
    hasher.write(uuid.as_bytes());
    hasher.finish()
}
