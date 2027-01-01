//! Every Git operation of the engine. Nothing else in it runs `git`.
//!
//! [`Git`] opens repositories. A [`Repository`] is what all worktrees share:
//! commits, branches, remotes and the turn for changes. A [`Worktree`] is one
//! checkout.
//!
//! Three rules hold everywhere:
//!
//! - **Reads never lock.** Not in the repository, not for each other. What can
//!   be read from a documented file is; a process costs 25 to 40 ms on Windows.
//! - **A change needs an [`Exclusive`] turn**, runs to its end even when its
//!   caller goes away, and says what is true afterwards. Only creating something
//!   (a clone, a worktree) or fetching stops with its caller, and cleans up.
//! - **Nobody is asked anything.** What would prompt fails with a code instead.
//!
//! The user's configuration is respected and never written, except where a
//! person asked for exactly that: a pushed branch follows its remote branch.

mod blobs;
mod branches;
mod call;
mod checkouts;
mod commit;
mod comparison;
mod create;
mod diff;
mod discover;
mod exclusive;
mod failure;
mod fetch;
mod folders;
mod graph;
mod graph_file;
mod head;
mod history;
mod inventory;
mod latest;
mod limit;
mod listing;
mod names;
mod oid;
mod overlay;
mod path;
mod push;
mod reflog;
mod refs;
mod repository;
mod rescan;
mod scan;
mod snapshot;
mod status;
mod summary;
mod sync;
mod toolchain;

pub use blobs::Object;
pub use branches::{Branch, BranchPage, BranchQuery, Where};
pub use call::Progress;
pub use checkouts::{Safety, Target};
pub use commit::{Committed, NewCommit, Pick};
pub use comparison::{Comparison, FileChange, FileDiff, FileMeasure};
pub use diff::{Edit, Hunk, Lines, Text, TextDiff};
pub use exclusive::Exclusive;
pub use fetch::{Fetched, Saved};
pub use head::{Fingerprint, Head, Operation};
pub use history::{Commit, Divergence};
pub use inventory::Which;
pub use limit::Priority;
pub use listing::Registered;
pub use names::{branch_slug, check_branch_name};
pub use oid::Oid;
pub use path::{RepoPath, canonical};
pub use push::Pushed;
pub use reflog::HeadMove;
pub use repository::{Git, Opened, Repository, Worktree};
pub use snapshot::{PendingSnapshot, Snapshot};
pub use status::{Change, ChangeKind, Entry, Status, Upstream};
pub use summary::LineTotals;
pub use sync::{Combine, Outcome, Synced};
