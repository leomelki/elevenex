//! What the changes view asks for and gets: `packages/shared/src/task-review.ts`.

use super::Letter;
use crate::{
    changes::LineTotals,
    shown::{Edge, Gap, Line},
};
use base::TaskId;
use git::Oid;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Comparison {
    /// The checkout with the last commit.
    Uncommitted,
    /// The last commit with the one before.
    LastCommit,
    /// The checkout with the point where the branch left its base.
    Branch,
}

/// `TaskReviewRead`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesRead {
    pub task_id: TaskId,
    pub comparison: Comparison,
    #[serde(default)]
    pub offset: usize,
    /// The list being continued. Without one, the checkout as it is now.
    #[serde(default)]
    pub revision: Option<String>,
    /// Only files with this in their name.
    #[serde(default)]
    pub query: Option<String>,
    /// Wait for what a page may leave open: the exact list where a quick one
    /// was given, which then has a revision of its own, and all line counts.
    #[serde(default)]
    pub exact: bool,
}

/// `TaskReviewPage`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesPage {
    pub task_id: TaskId,
    pub comparison: Comparison,
    /// Empty when detached.
    pub branch: String,
    /// A branch name, or the full id of the commit the task began with.
    pub base: Option<String>,
    pub head: Option<Oid>,
    pub revision: String,
    pub files: Vec<ReviewFile>,
    /// Files that match, also those on other pages.
    pub total: usize,
    pub line_totals: LineTotals,
    /// Files whose lines are not in `line_totals`. Ask with
    /// [`FilesRead::exact`] to have all of them.
    #[serde(skip_serializing_if = "is_zero")]
    pub uncounted: usize,
    /// So much has changed that Git is still reading it. The files are all here,
    /// a renamed one under both names. Ask with [`FilesRead::exact`] for more.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub settling: bool,
    pub offset: usize,
    pub next_offset: Option<usize>,
    /// How many files changed, if that is more than anybody would read. None of
    /// them is listed then.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub too_many: Option<usize>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFile {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub status: Letter,
    pub add: usize,
    pub del: usize,
    /// Counting its lines takes longer than a page waits.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub uncounted: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub binary: bool,
    /// Its lines are shown only when asked for, see [`FileRead::force`].
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub large: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub conflicted: bool,
}

/// `TaskReviewFileRead`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRead {
    pub task_id: TaskId,
    pub comparison: Comparison,
    pub revision: String,
    pub path: String,
    #[serde(default)]
    pub offset: usize,
    #[serde(default, rename = "forceFileLoad")]
    pub force: bool,
    #[serde(default)]
    pub file_revision: Option<String>,
    /// Unfold unchanged lines of the gap at `offset` instead.
    #[serde(default)]
    pub context: Option<Unfold>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct Unfold {
    pub edge: Edge,
    /// Lines shown already from that end.
    pub skip: usize,
    pub count: usize,
}

/// `TaskReviewFilePage`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePage {
    pub task_id: TaskId,
    pub comparison: Comparison,
    pub revision: String,
    pub path: String,
    pub file_revision: String,
    pub offset: usize,
    pub lines: Vec<Line>,
    pub next_offset: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub gaps: Vec<Gap>,
}

impl Comparison {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Uncommitted => "uncommitted",
            Self::LastCommit => "last-commit",
            Self::Branch => "branch",
        }
    }
}

pub(super) fn is_zero(count: &usize) -> bool {
    *count == 0
}
