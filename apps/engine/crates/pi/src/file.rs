//! The session file on disk: a tree of entries, one JSON object per line.
//!
//! Every entry names its parent. The conversation is the path from the last
//! entry back to the root; other entries are branches the person abandoned.
//! Pi only ever appends, except when it upgrades a file from an old version.

use base::{Context, Error, Kind, Millis, Result};
use rustc_hash::FxHashMap;
use serde::{Deserialize, Deserializer};
use std::{
    borrow::Cow,
    fs::File,
    io::{BufRead, BufReader, Seek, SeekFrom},
    path::Path,
};

use crate::project::{self, Message, Projector, Row};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry<'a> {
    #[serde(borrow)]
    pub r#type: Cow<'a, str>,
    #[serde(borrow, default)]
    pub id: Option<Cow<'a, str>>,
    /// Missing altogether in the first version of the format, which was a list.
    #[serde(default, deserialize_with = "present")]
    pub parent_id: Option<Option<String>>,
    #[serde(borrow, default)]
    pub timestamp: Option<Cow<'a, str>>,
    #[serde(borrow, default)]
    pub message: Option<&'a serde_json::value::RawValue>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub tokens_before: Option<u64>,
    #[serde(borrow, default)]
    pub content: Option<&'a serde_json::value::RawValue>,
    #[serde(default)]
    pub display: Option<bool>,
}

/// Tells `null` apart from a field that is not there.
fn present<'de, D: Deserializer<'de>>(de: D) -> Result<Option<Option<String>>, D::Error> {
    Option::deserialize(de).map(Some)
}

impl Entry<'_> {
    /// The items this entry shows.
    pub fn rows(&self, projector: &mut Projector) -> Vec<Row> {
        let at = self.timestamp.as_deref().and_then(Millis::parse).unwrap_or_default();
        let id = self.id.as_deref().unwrap_or_default();
        let summary = self.summary.as_deref().unwrap_or_default();
        let told = |title: &str, detail: &str| {
            use harness::{NoticeKind::Notification, Tone::Info};
            vec![project::notice(format!("x{id}"), at, Notification, Info, title, detail).into()]
        };
        match self.r#type.as_ref() {
            "message" => {
                let message = self.message.map(|raw| serde_json::from_str::<Message>(raw.get()));
                match message {
                    Some(Ok(message)) => projector.message(&message, at),
                    _ => vec![],
                }
            }
            "compaction" => vec![project::compaction(summary, self.tokens_before, at).into()],
            "branch_summary" => told("Summary of an earlier branch", summary),
            "custom_message" if self.display == Some(true) => {
                let blocks = self.content.and_then(|raw| serde_json::from_str(raw.get()).ok());
                let blocks: project::Blocks = blocks.unwrap_or_default();
                told("Message from a Pi extension", &blocks.text())
            }
            _ => vec![],
        }
    }
}

/// Reads whole lines and knows where each began. A line still being written
/// has no newline yet and is left for the next read.
pub struct Lines {
    file: BufReader<File>,
    pub offset: u64,
    line: Vec<u8>,
}

impl Lines {
    pub fn open(path: &Path, offset: u64) -> Result<Self> {
        let mut file = File::open(path).map_err(explain)?;
        file.seek(SeekFrom::Start(offset))?;
        Ok(Self { file: BufReader::with_capacity(256 * 1024, file), offset, line: Vec::new() })
    }
    /// The next complete line and its position.
    pub fn next(&mut self) -> Result<Option<(u64, &[u8])>> {
        self.line.clear();
        self.file.read_until(b'\n', &mut self.line)?;
        if self.line.last() != Some(&b'\n') {
            return Ok(None);
        }
        let start = self.offset;
        self.offset += self.line.len() as u64;
        Ok(Some((start, &self.line)))
    }
}

pub fn explain(error: std::io::Error) -> Error {
    if error.kind() == std::io::ErrorKind::NotFound {
        return Error::not_found("Pi's saved conversation no longer exists.").code("no-history");
    }
    Error::internal("Pi's saved conversation could not be read.").source_error(error)
}

pub fn parse(line: &[u8]) -> Option<Entry<'_>> {
    // One damaged line must not hide the rest of a conversation.
    let entry = serde_json::from_slice(line);
    entry.inspect_err(|error| tracing::warn!(%error, "skipped a damaged Pi entry")).ok()
}

const SAFE: u64 = (1 << 52) - 1;

struct Node {
    parent: Option<u32>,
    at: u64,
}

/// Where every entry of the current conversation begins, oldest first.
pub struct Walk {
    pub entries: Vec<u64>,
    /// Identifies which branches were taken. Zero for a file that has none.
    pub branch: u64,
    /// The id of the last entry in the file, which the next one continues.
    pub leaf: Option<String>,
    /// End of the last complete line.
    pub end: u64,
}

/// Follow the parents from the last entry. `visit` sees each entry in file
/// order until a branch appears, which spares linear files a second read.
pub fn walk(path: &Path, mut visit: impl FnMut(&Entry)) -> Result<Walk> {
    let mut lines = Lines::open(path, 0)?;
    let mut nodes: Vec<Node> = Vec::new();
    let mut ids: FxHashMap<String, u32> = FxHashMap::default();
    let mut branch = 0u64;
    let mut leaf = None;
    while let Some((at, line)) = lines.next()? {
        let Some(entry) = parse(line) else { continue };
        if entry.r#type == "session" {
            continue;
        }
        let previous = nodes.len().checked_sub(1).map(|last| last as u32);
        let parent = match &entry.parent_id {
            None => previous,
            Some(None) => None,
            Some(Some(id)) => ids.get(id).copied(),
        };
        if parent != previous {
            // Any change of course gives a new number, the same on every read.
            // Clients keep it in a JavaScript number.
            branch = (branch.wrapping_mul(0x100_0000_01b3).wrapping_add(at) & SAFE).max(1);
        }
        if branch == 0 {
            visit(&entry);
        }
        leaf = entry.id.map(Cow::into_owned);
        if let Some(id) = &leaf {
            ids.insert(id.clone(), nodes.len() as u32);
        }
        nodes.push(Node { parent, at });
    }
    let mut entries = Vec::new();
    // Parents always come first in the file, so this ends.
    let mut next = nodes.len().checked_sub(1).map(|last| last as u32);
    while let Some(node) = next.map(|index| &nodes[index as usize]) {
        entries.push(node.at);
        next = node.parent;
    }
    entries.reverse();
    Ok(Walk { entries, branch, leaf, end: lines.offset })
}

/// Read the entries at these positions, in order.
pub fn read_at(path: &Path, at: &[u64], mut visit: impl FnMut(usize, &[u8])) -> Result<()> {
    let mut lines = Lines::open(path, 0)?;
    for (index, start) in at.iter().enumerate() {
        if lines.offset != *start {
            let skip = i64::try_from(*start as i128 - i128::from(lines.offset))
                .context(Kind::Internal, "Pi's saved conversation is too large.")?;
            // Relative, to keep what is already buffered.
            lines.file.seek_relative(skip)?;
            lines.offset = *start;
        }
        if let Some((_, line)) = lines.next()? {
            visit(index, line);
        }
    }
    Ok(())
}
