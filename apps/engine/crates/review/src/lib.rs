//! What changed: in a task, in a commit about to be made and in each turn.
//!
//! [`Reviews`] compares checkouts and commits for a person to read and choose
//! from. [`Turns`] records what each turn of a conversation changed.
//! [`Reported`] reads the changes out of an agent's own tool calls.
//!
//! Everything shown belongs to a *revision*: a pair of versions that never
//! change. A reader who scrolls stays on the versions they opened while an
//! agent goes on editing, and is told when a version is gone instead of being
//! shown parts of two.

mod changes;
mod file;
mod patch;
mod reported;
mod shown;
mod task;
mod tree;
mod turns;

pub use changes::{
    ChangedFile, ChangesPage, ChangesRead, Content, FileStatus, LineTotals, Source, Summary,
};
pub use reported::Reported;
use shown::Shown;
pub use shown::{Edge, Gap, Line, LineKind, Placement};
pub use task::{
    CommitFile, CommitPreview, CommitRead, Comparison, FilePage, FileRead, FilesPage, FilesRead,
    Letter, Part, Place, ReviewFile, Reviews, Selected, Selection, Unfold,
};
pub use turns::{Captured, Turns};
