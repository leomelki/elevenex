//! What this crate needs from the ones beside it.

use crate::wire::{ChangeSource, ChangeSummary};
use base::{Result, SessionId};
use bytes::Bytes;
use harness::{Body, Item, ItemId, Later, ToolCall, ToolResult};
use serde::Serialize;
use std::{path::Path, path::PathBuf, sync::Arc};

/// What agents did to files. Implemented over `review`.
pub trait Changes: Send + Sync + 'static {
    /// What is on record of every finished turn, by the transcript item the turn
    /// began with (`session::TurnEnd::item`).
    ///
    /// Announce a new one as `Topic::Changes` of the conversation, and it is
    /// asked for again.
    fn turns(&self, session: SessionId) -> Later<'_, Result<Vec<(ItemId, TurnChange)>>>;

    /// A page of the files an exchange changed. Has to agree with the summary
    /// this crate shows, see [`TurnChange`].
    fn page(
        &self,
        session: SessionId,
        exchange: Exchange,
        read: ChangesRead,
    ) -> Later<'_, Result<ChangesPage>>;

    /// What these calls say they changed together, in their order. `None` if
    /// none of them edits files. `root` is the directory the agent works in, or
    /// empty if that is not known: paths in it are shown relative to it.
    ///
    /// Called while rows are drawn: it has to be quick and must not block.
    fn reported(&self, calls: &[(&ToolCall, &ToolResult)], root: &Path) -> Option<ChangeSummary>;
}

/// What comparing the checkout before and after a turn showed. Files outside
/// the checkout, which it cannot see, are added from what the agent reported.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TurnChange {
    /// The checkout could not be compared, for the reason in the notice. What
    /// the agent reported is shown instead.
    pub unknown: bool,
    pub summary: ChangeSummary,
}

/// A prompt with everything that was done for it, as far as files go.
#[derive(Clone, Debug, Default)]
pub struct Exchange {
    /// What the desktop calls it. Names it in the revision of a page.
    pub turn: String,
    /// The items its recorded turns began with: usually one, more where the
    /// agent went on by itself, none if nothing is on record.
    pub runs: Vec<ItemId>,
    pub edits: Vec<Edit>,
    /// As in [`Changes::reported`].
    pub root: PathBuf,
}
/// A call that edits files and succeeded, with its result.
#[derive(Clone, Debug)]
pub struct Edit {
    pub(crate) call: Arc<Item>,
    pub(crate) result: Arc<Item>,
}
impl Edit {
    pub fn parts(&self) -> Option<(&ToolCall, &ToolResult)> {
        match (&self.call.body, &self.result.body) {
            (Body::Call(call), Body::Result(result)) => Some((call, result)),
            _ => None,
        }
    }
}

/// The part of a review to read.
#[derive(Clone, Debug, Default)]
pub struct ChangesRead {
    pub offset: usize,
    /// Only files whose path contains this.
    pub query: Option<String>,
    /// Also the lines of this file, from `line_offset` on.
    pub path: Option<String>,
    pub line_offset: usize,
    /// Refuse with a conflict if the changes are not these any more.
    pub revision: Option<String>,
    /// `None` compares the checkout before and after.
    pub source: Option<ChangeSource>,
}

/// `SessionChatChangesPage`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangesPage {
    /// 64 lowercase hex digits that change with the content.
    pub revision: String,
    pub offset: usize,
    pub next_offset: Option<usize>,
    /// At most 100 files. `total` counts those that match the query.
    #[serde(flatten)]
    pub files: ChangeSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<ChangeSource>,
    pub content: Option<FileLines>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileLines {
    pub path: String,
    /// At most 400.
    pub lines: Vec<Line>,
    pub next_offset: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Line {
    pub id: String,
    pub kind: LineKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_number: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_number: Option<u32>,
    /// At most 4,000 UTF-16 units.
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence: Option<String>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum LineKind {
    #[serde(rename = "context")]
    Context,
    #[serde(rename = "add")]
    Added,
    #[serde(rename = "del")]
    Deleted,
}

/// Opens what a conversation mentions. Implemented over `files::MediaSources`,
/// which decides what may be shown.
pub trait MediaFiles: Send + Sync + 'static {
    /// A picture or video, at most 20 MB.
    fn open(&self, session: SessionId, reference: String) -> Later<'_, Result<MediaFile>>;
}
pub struct MediaFile {
    pub content_type: &'static str,
    pub bytes: Bytes,
}
