use super::{
    glob::Filter,
    pattern::Pattern,
    source::{Files, threads},
};
use crate::{
    Document, Root, TreePath,
    path::{is_within, join, on_disk},
    root::open_unlinked,
};
use base::{Result, utf16_len};
use serde::{Deserialize, Serialize};
use std::{
    borrow::Cow,
    io::Read,
    path::Path,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    task::{self, Poll},
};
use tokio::sync::{OwnedSemaphorePermit, mpsc};

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextQuery {
    pub text: String,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub word: bool,
    /// Search below this folder only.
    #[serde(default)]
    pub folder: TreePath,
    #[serde(default)]
    pub include: Vec<String>,
    #[serde(default)]
    pub exclude: Vec<String>,
    /// Also search what Git ignores.
    #[serde(default)]
    pub ignored: bool,
    /// Stop after this many matches.
    pub limit: usize,
}

/// The matches in one file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHits {
    pub path: TreePath,
    pub hits: Vec<Hit>,
}

/// Positions count from zero, columns in UTF-16 units, as editors do.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub line: usize,
    pub start: usize,
    pub end: usize,
    /// The line, or the part of a long one around the match.
    pub preview: String,
    /// The column at which `preview` begins.
    pub preview_start: usize,
}

/// What a finished search did not show.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Omitted {
    /// The limit was reached, so there may be more matches.
    pub matches: bool,
    /// Files too large to search.
    pub large_files: usize,
}

/// Matches as they are found, file by file in no particular order. Dropping it
/// stops the search.
pub struct Hits {
    found: mpsc::Receiver<FileHits>,
    work: Arc<Work>,
}

impl Hits {
    /// Final once the stream has ended.
    pub fn omitted(&self) -> Omitted {
        Omitted {
            matches: self.work.full.load(Ordering::Relaxed),
            large_files: self.work.large.load(Ordering::Relaxed),
        }
    }
}
impl futures_util::Stream for Hits {
    type Item = FileHits;
    fn poll_next(mut self: Pin<&mut Self>, cx: &mut task::Context<'_>) -> Poll<Option<FileHits>> {
        self.found.poll_recv(cx)
    }
}
impl Drop for Hits {
    fn drop(&mut self) {
        self.work.stop.store(true, Ordering::Relaxed);
    }
}

struct Work {
    root: Root,
    pattern: Pattern,
    filter: Filter,
    folder: TreePath,
    files: Files,
    /// How many more matches may be reported.
    left: AtomicUsize,
    full: AtomicBool,
    large: AtomicUsize,
    stop: AtomicBool,
    _turn: OwnedSemaphorePermit,
}

pub fn start(
    root: &Root,
    query: TextQuery,
    files: Files,
    turn: OwnedSemaphorePermit,
) -> Result<Hits> {
    let work = Arc::new(Work {
        root: root.clone(),
        pattern: Pattern::new(&query.text, query.regex, query.case_sensitive, query.word)?,
        filter: Filter::new(&query.include, &query.exclude)?,
        folder: query.folder,
        files,
        left: AtomicUsize::new(query.limit.clamp(1, 10_000)),
        full: AtomicBool::new(false),
        large: AtomicUsize::new(0),
        stop: AtomicBool::new(false),
        _turn: turn,
    });
    let (sender, found) = mpsc::channel(32);
    for _ in 0..threads() {
        let (work, sender) = (work.clone(), sender.clone());
        tokio::task::spawn_blocking(move || work.run(&sender));
    }
    Ok(Hits { found, work })
}

impl Work {
    fn run(&self, sender: &mpsc::Sender<FileHits>) {
        let mut buffer = Vec::new();
        self.files.visit(|folder, names| {
            if !is_within(folder, self.folder.as_str()) {
                return !self.stop.load(Ordering::Relaxed);
            }
            let at = on_disk(self.root.real(), folder);
            for name in names {
                if self.stop.load(Ordering::Relaxed) {
                    return false;
                }
                let path = join(folder, name);
                if self.filter.allows(&path)
                    && self.may_match(&at.join(name), &mut buffer)
                    && !self.report(&path, sender)
                {
                    self.stop.store(true, Ordering::Relaxed);
                    return false;
                }
            }
            true
        });
    }

    /// A quick look, without proof that the file is really inside. Nothing from
    /// it leaves this function but whether a proper look is worth it.
    fn may_match(&self, path: &Path, buffer: &mut Vec<u8>) -> bool {
        // Also fails for a link, which the search does not follow.
        let Ok((file, metadata)) = open_unlinked(path) else { return false };
        if !metadata.is_file() {
            return false;
        }
        if metadata.len() > Document::LIMIT {
            self.large.fetch_add(1, Ordering::Relaxed);
            return false;
        }
        buffer.clear();
        // One spare byte lets the read notice the end without growing the buffer.
        buffer.reserve(metadata.len() as usize + 1);
        if file.take(Document::LIMIT).read_to_end(buffer).is_err() {
            return false;
        }
        let found = as_text(buffer).is_some_and(|text| self.pattern.find(&text, 0).is_some());
        if buffer.capacity() > 1024 * 1024 {
            *buffer = Vec::new();
        }
        found
    }

    /// Open the file through its root and report every match. False to stop.
    fn report(&self, path: &str, sender: &mpsc::Sender<FileHits>) -> bool {
        let Ok(path) = TreePath::parse(path) else { return true };
        let Ok(document) = self.root.read_now(&path, Document::LIMIT) else { return true };
        let Some(text) = as_text(&document.bytes) else { return true };
        let hits = self.hits(&String::from_utf8_lossy(&text));
        let full = self.full.load(Ordering::Relaxed);
        // Fails once nobody listens any more.
        (hits.is_empty() || sender.blocking_send(FileHits { path, hits }).is_ok()) && !full
    }

    fn hits(&self, text: &str) -> Vec<Hit> {
        let bytes = text.as_bytes();
        let mut hits = Vec::new();
        let (mut line, mut line_start, mut from) = (0, 0, 0);
        // The column at `from`, carried along: one line can hold megabytes and
        // thousands of matches.
        let mut column = 0;
        while let Some(found) = self.pattern.find(bytes, from) {
            let one = |left: usize| left.checked_sub(1);
            if self.left.try_update(Ordering::Relaxed, Ordering::Relaxed, one).is_err() {
                self.full.store(true, Ordering::Relaxed);
                break;
            }
            let newlines = memchr::memchr_iter(b'\n', &bytes[from..found.start]);
            if let Some((more, last)) = newlines.enumerate().last() {
                line += more + 1;
                line_start = from + last + 1;
                (from, column) = (line_start, 0);
            }
            let start = column + utf16_len(&text[from..found.start]);
            let end = start + utf16_len(&text[found.clone()]);
            let line_end = memchr::memchr(b'\n', &bytes[found.end..])
                .map_or(bytes.len(), |length| found.end + length);
            let show = line_start.max(text.floor_char_boundary(found.start.saturating_sub(100)));
            let most = (show + 512).max((found.end + 100).min(show + 2048)).min(line_end);
            let preview = &text[show..text.floor_char_boundary(most)];
            hits.push(Hit {
                line,
                start,
                end,
                preview: preview.trim_end_matches('\r').to_owned(),
                preview_start: start - utf16_len(&text[show..found.start]),
            });
            (from, column) = (found.end, end);
        }
        hits
    }
}

/// The contents if they are text. UTF-16 is recognized by its first bytes,
/// anything else with a NUL near the start is binary, as Git sees it.
fn as_text(bytes: &[u8]) -> Option<Cow<'_, [u8]>> {
    let unit: fn([u8; 2]) -> u16 = match bytes {
        [0xff, 0xfe, ..] => u16::from_le_bytes,
        [0xfe, 0xff, ..] => u16::from_be_bytes,
        _ => {
            let start = &bytes[..bytes.len().min(8000)];
            return memchr::memchr(0, start).is_none().then_some(Cow::Borrowed(bytes));
        }
    };
    let units = bytes[2..].as_chunks::<2>().0.iter().map(|pair| unit(*pair));
    let text: String = char::decode_utf16(units).map(|c| c.unwrap_or('\u{fffd}')).collect();
    Some(Cow::Owned(text.into_bytes()))
}
