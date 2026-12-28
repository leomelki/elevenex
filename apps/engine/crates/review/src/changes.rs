//! What a turn or a tool call did to files, as the conversation shows it.

use crate::{Line, patch, turns::PatchAt};
use base::{Error, Result, clip_utf16, digest_hex};
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// Files listed with a turn in the conversation.
const LISTED: usize = 100;
const PAGE_FILES: usize = 100;
const PAGE_LINES: usize = 400;
const PAGE_BYTES: usize = 256 * 1024;
const LONGEST_PATH: usize = 1000;

/// Where the knowledge comes from.
///
/// There is no source for “what this command changed”. Only a scan before and
/// after every command could tell, which would cost more than most commands,
/// and it would still count what an editor, a background process or another
/// conversation wrote meanwhile. The net change has all of it already.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// The checkout after the turn, compared with before.
    #[default]
    Net,
    /// What the agent's own file tools say they did.
    Provider,
}

/// The conversation has no renames: the old name is gone and the new one is
/// added, with only the lines that differ.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum FileStatus {
    #[serde(rename = "A")]
    Added,
    #[serde(rename = "M")]
    Modified,
    #[serde(rename = "D")]
    Deleted,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    pub path: String,
    pub status: FileStatus,
    pub add: usize,
    pub del: usize,
    /// Where a renamed file was before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct LineTotals {
    pub add: usize,
    pub del: usize,
}

/// `SessionChatChangeSummary`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub files: Vec<ChangedFile>,
    pub total: usize,
    /// Over all files, when `files` is only a part of them.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_totals: Option<LineTotals>,
    /// Another conversation worked in the same checkout meanwhile, so some of
    /// this may be its work.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub shared: bool,
    /// What else there is to look at.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<Source>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

/// `SessionChatChangesRead`, without the addresses.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChangesRead {
    pub offset: usize,
    pub source: Source,
    /// Also the differences of this file, from `line_offset`.
    pub path: Option<String>,
    pub line_offset: usize,
    pub revision: Option<String>,
    pub query: Option<String>,
}

/// `SessionChatChangesPage`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangesPage {
    pub turn_id: String,
    pub revision: String,
    pub offset: usize,
    pub next_offset: Option<usize>,
    pub source: Source,
    #[serde(flatten)]
    pub summary: Summary,
    pub content: Option<Content>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Content {
    pub path: String,
    pub lines: Vec<Line>,
    pub next_offset: Option<usize>,
    /// Why there are no lines.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// What the lines do not show.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

/// Changes of several files.
#[derive(Clone, Debug, Default)]
pub(crate) struct Changes {
    /// Each path once.
    pub files: Vec<(ChangedFile, Details)>,
    pub shared: bool,
    pub notice: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct Details {
    /// One for each time the file was changed.
    pub patches: Vec<Patch>,
    /// Why there is no patch, or what it does not show.
    pub note: Option<Arc<str>>,
}

#[derive(Clone, Debug)]
pub(crate) enum Patch {
    Kept(PatchAt),
    Text(Arc<str>),
}

impl Changes {
    /// Add what happened afterwards. Files changed twice appear once, with
    /// both changes below each other. The counts are then those of both
    /// changes, because only the contents could tell what cancels out.
    pub fn then(mut self, later: Self) -> Self {
        let index = |changes: &Self| -> FxHashMap<String, usize> {
            changes
                .files
                .iter()
                .enumerate()
                .map(|(at, (file, _))| (file.path.clone(), at))
                .collect()
        };
        let mut known = index(&self);
        let mut undone = Vec::new();
        for (file, details) in later.files {
            let Some(at) = known.get(&file.path) else {
                known.insert(file.path.clone(), self.files.len());
                self.files.push((file, details));
                continue;
            };
            let (before, kept) = &mut self.files[*at];
            use FileStatus as S;
            before.status = match (before.status, file.status) {
                (S::Added, S::Deleted) => {
                    undone.push(*at);
                    continue;
                }
                (S::Added, _) => S::Added,
                (S::Deleted, S::Added | S::Modified) => S::Modified,
                (_, status) => status,
            };
            before.add += file.add;
            before.del += file.del;
            before.old_path = before.old_path.take().or(file.old_path);
            kept.patches.extend(details.patches);
            kept.note = details.note.or(kept.note.take());
        }
        undone.sort_unstable();
        for at in undone.into_iter().rev() {
            self.files.remove(at);
        }
        self.shared |= later.shared;
        self.notice = join(self.notice, later.notice);
        self
    }

    pub fn totals(&self) -> LineTotals {
        totals(self.files.iter().map(|(file, _)| file))
    }

    pub fn summary(&self) -> Summary {
        let files: Vec<_> = self.files.iter().take(LISTED).map(|(file, _)| shown(file)).collect();
        Summary {
            line_totals: (files.len() < self.files.len()).then(|| self.totals()),
            files,
            total: self.files.len(),
            shared: self.shared,
            sources: Vec::new(),
            notice: self.notice.clone(),
        }
    }

    /// The page with the wanted files, and which file's patch it needs.
    pub fn page(&self, turn: &str, revision: String, read: &ChangesRead) -> Result<PagePlan> {
        if read.revision.as_ref().is_some_and(|expected| *expected != revision) {
            return Err(Error::conflict("These changes were updated. Open them again.")
                .code("changes-moved"));
        }
        let wanted = read.query.as_deref().unwrap_or_default().trim().to_lowercase();
        let matches: Vec<_> = self
            .files
            .iter()
            .filter(|(file, _)| wanted.is_empty() || file.path.to_lowercase().contains(&wanted))
            .collect();
        let mut offset = read.offset;
        let mut chosen = None;
        if let Some(path) = &read.path {
            let at = matches.iter().position(|(file, _)| shown(file).path == *path);
            let at =
                at.ok_or_else(|| Error::not_found("This file is not part of these changes."))?;
            offset = at / PAGE_FILES * PAGE_FILES;
            chosen = Some((path.clone(), matches[at].1.clone()));
        }
        if offset > matches.len() {
            return Err(Error::invalid("There are not that many changed files."));
        }
        let end = matches.len().min(offset + PAGE_FILES);
        let files: Vec<_> = matches[offset..end].iter().map(|(file, _)| shown(file)).collect();
        let part = files.len() < matches.len();
        let page = ChangesPage {
            turn_id: turn.to_owned(),
            revision,
            offset,
            next_offset: (end < matches.len()).then_some(end),
            source: read.source,
            summary: Summary {
                line_totals: part.then(|| totals(matches.iter().map(|(file, _)| file))),
                files,
                total: matches.len(),
                shared: self.shared,
                sources: Vec::new(),
                notice: self.notice.clone(),
            },
            content: None,
        };
        Ok(PagePlan { page, chosen })
    }
}

pub(crate) struct PagePlan {
    pub page: ChangesPage,
    pub chosen: Option<(String, Details)>,
}

/// One window of a file's changes. Blocking for a long patch.
pub(crate) fn content(path: String, patches: &str, note: Option<&str>, offset: usize) -> Content {
    let mut lines = Vec::new();
    let (mut bytes, mut next) = (0, None);
    for (at, line) in patch::lines(patches).enumerate().skip(offset) {
        if lines.len() == PAGE_LINES || bytes > PAGE_BYTES {
            next = Some(at);
            break;
        }
        bytes += line.text.len() + 100;
        lines.push(line);
    }
    let nothing = "There is no text to show for this change.";
    let empty = lines.is_empty();
    let error = empty.then(|| note.unwrap_or(nothing).to_owned());
    let notice = note.filter(|_| !empty).map(str::to_owned);
    Content { path, lines, next_offset: next, error, notice }
}

/// `prefix` keeps the revisions of different things apart.
pub(crate) fn revision<'a>(prefix: &'a str, parts: impl IntoIterator<Item = &'a [u8]>) -> String {
    digest_hex(std::iter::once(prefix.as_bytes()).chain(parts))
}

pub(crate) fn join(first: Option<String>, second: Option<String>) -> Option<String> {
    match (first, second) {
        (Some(first), Some(second)) if first != second => Some(format!("{first} {second}")),
        (first, second) => first.or(second),
    }
}

fn totals<'a>(files: impl Iterator<Item = &'a ChangedFile>) -> LineTotals {
    files.fold(LineTotals::default(), |mut sum, file| {
        sum.add += file.add;
        sum.del += file.del;
        sum
    })
}

/// As sent. A path nobody could read in full is cut.
fn shown(file: &ChangedFile) -> ChangedFile {
    let path = clip_utf16(&file.path, LONGEST_PATH).text.to_owned();
    ChangedFile { path, ..file.clone() }
}
