//! What has changed in a checkout, as `git status` sees it.

use crate::{
    Divergence, Head, Oid, Operation, RepoPath, Worktree,
    call::Call,
    refs::{HEADS, REMOTES},
    repository::blocking,
    scan::whole_folders,
};
use base::{Error, Result};
use serde::Serialize;
use std::sync::Arc;

/// A consistent picture of one checkout.
#[derive(Clone, Debug)]
pub struct Status {
    pub head: Head,
    pub upstream: Option<Upstream>,
    pub operation: Option<Operation>,
    /// Sorted as Git reports them: tracked files by path, then new files. At
    /// most [`Status::MOST_CHANGES`]; [`Status::total`] counts all of them.
    pub changes: Vec<Change>,
    pub total: usize,
    /// How many of all changes are unresolved conflicts.
    pub conflicts: usize,
}

/// The branch this one follows.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Upstream {
    /// As a person writes it, such as `origin/main`.
    pub name: String,
    /// `refs/remotes/…`, or `None` when it no longer exists.
    pub full: Option<String>,
    /// `None` without a commit on either side.
    pub divergence: Option<Divergence>,
}

/// What a file is, as recorded in a tree or the index.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Entry {
    pub mode: u32,
    pub id: Oid,
}

impl Entry {
    pub const SUBMODULE: u32 = 0o160_000;
    pub const SYMLINK: u32 = 0o120_000;

    pub(crate) fn parse(mode: &[u8], id: &[u8]) -> Option<Self> {
        let mode = u32::from_str_radix(std::str::from_utf8(mode).ok()?, 8).ok()?;
        Oid::from_hex(id).filter(|id| mode != 0 && !id.is_zero()).map(|id| Self { mode, id })
    }
    pub fn is_submodule(&self) -> bool {
        self.mode == Self::SUBMODULE
    }
    pub fn is_symlink(&self) -> bool {
        self.mode == Self::SYMLINK
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
    /// For example a file that became a symbolic link.
    TypeChanged,
}

impl ChangeKind {
    pub(crate) fn from_letter(letter: u8) -> Option<Self> {
        Some(match letter {
            b'A' => Self::Added,
            b'M' => Self::Modified,
            b'D' => Self::Deleted,
            b'R' => Self::Renamed,
            b'C' => Self::Copied,
            b'T' => Self::TypeChanged,
            _ => return None,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Change {
    pub path: RepoPath,
    /// Where a renamed or copied file came from.
    pub from: Option<RepoPath>,
    /// Difference between the last commit and the index.
    pub staged: Option<ChangeKind>,
    /// Difference between the index and the file. A new file is `Added`.
    pub unstaged: Option<ChangeKind>,
    pub conflict: bool,
    /// The file in the last commit; our side in a conflict.
    pub committed: Option<Entry>,
    /// The file in the index. `None` in a conflict.
    pub indexed: Option<Entry>,
}

impl Change {
    pub(crate) fn new_file(path: RepoPath) -> Self {
        Self {
            path,
            from: None,
            staged: None,
            unstaged: Some(ChangeKind::Added),
            conflict: false,
            committed: None,
            indexed: None,
        }
    }
    /// A file Git does not track yet.
    pub fn is_new(&self) -> bool {
        self.unstaged == Some(ChangeKind::Added) && self.indexed.is_none()
    }
    /// Another repository inside the checkout, whose files are its own.
    pub(crate) fn is_nested_repository(&self) -> bool {
        self.path.bytes().ends_with(b"/")
    }
}

impl Status {
    pub const MOST_CHANGES: usize = 20_000;

    pub fn is_clean(&self) -> bool {
        self.total == 0
    }
}

impl Worktree {
    /// Scan the checkout. The answer reflects every change made before the
    /// call; callers at the same time share a scan where that allows it.
    ///
    /// Ignored files are never listed. A submodule counts as changed when it
    /// is on another commit, not when files inside it are edited.
    pub async fn status(&self) -> Result<Arc<Status>> {
        let mut status = self.local_status().await?;
        self.add_tracking(&mut status).await?;
        Ok(status)
    }

    /// Share the expensive filesystem scan independently of any history
    /// walk. A review only needs the checkout, even on a long-lived branch.
    pub(crate) async fn local_status(&self) -> Result<Arc<Status>> {
        let worktree = self.clone();
        let read = self.own.statuses.read(move || async move {
            let _reading = worktree.own.in_use.read().await;
            worktree.scan_changes(false).await.map(Arc::new)
        });
        // The scan is large enough to matter on the caller's stack.
        Box::pin(read).await
    }

    pub(crate) async fn add_tracking(&self, status: &mut Arc<Status>) -> Result<()> {
        if let Some(mut upstream) = status.upstream.clone() {
            self.refresh_upstream(&mut upstream, status.head.commit).await?;
            Arc::make_mut(status).upstream = Some(upstream);
        }
        Ok(())
    }

    /// Before releasing or reusing the checkout, edits in a submodule matter
    /// just as much as edits to the files tracked by the parent repository.
    pub async fn status_including_submodules(&self) -> Result<Status> {
        let _reading = self.own.in_use.read().await;
        let mut status = self.scan_changes(true).await?;
        if let Some(upstream) = &mut status.upstream {
            self.refresh_upstream(upstream, status.head.commit).await?;
        }
        Ok(status)
    }

    /// Everything, from the start.
    pub(crate) async fn read_status(&self, submodule_edits: bool) -> Result<Status> {
        let args = status_args("--untracked-files=all", ignored_submodules(submodule_edits));
        // The private index is owned by the coalesced UI scans. A safety
        // check can run alongside one and must use the real index.
        let (call, copied) = if submodule_edits {
            (self.without_new_monitor(whole_folders(self.read(args.clone()))).await?, false)
        } else {
            self.scan(args.clone()).await?
        };
        self.parse_status(args, call, copied).await
    }

    /// Without new files. `slow` lets Git remember what it learns about outdated files.
    pub(crate) async fn tracked_status(&self, slow: bool, submodule_edits: bool) -> Result<Status> {
        let args = status_args("--untracked-files=no", ignored_submodules(submodule_edits));
        let (call, copied) = if slow && !submodule_edits {
            self.scan(args.clone()).await?
        } else {
            // A monitor that already runs knows which files to check.
            (self.without_new_monitor(self.read(args.clone())).await?, false)
        };
        self.parse_status(args, call, copied).await
    }

    async fn parse_status(
        &self,
        args: Vec<&'static str>,
        call: Call,
        copied: bool,
    ) -> Result<Status> {
        let lead = "The changes in this worktree could not be read.";
        let mut parser = Parser::default();
        if let Err(error) = call.records(lead, |record| parser.record(record)).await {
            if copied {
                self.abandon_copy();
            }
            // A timeout already consumed the scan budget. Retrying the same
            // walk would run straight into the request deadline.
            if !copied || error.has_code("git-timeout") {
                return Err(error);
            }
            parser = Parser::default();
            let call = whole_folders(self.read(args)).config("core.fsmonitor=false");
            call.records(lead, |record| parser.record(record)).await?;
        }
        let mut status = parser.finish()?;
        let git_dir = self.git_dir.clone();
        status.operation = blocking(move || Ok(Operation::of(&git_dir))).await?;
        Ok(status)
    }

    /// Refresh just the tracking ref and its counts while the checkout and
    /// tracking configuration are known to be unchanged.
    pub async fn refresh_upstream(&self, upstream: &mut Upstream, ours: Option<Oid>) -> Result<()> {
        let refs = self.repository().refs().await?;
        let name = upstream.name.clone();
        let known = upstream.full.clone();
        let found = blocking(move || {
            if let Some(full) = known {
                return Ok(refs.find(&full)?.map(|id| (full, id)));
            }
            // Git leaves out as much of the full name as is unambiguous.
            for prefix in [REMOTES, HEADS, "refs/"] {
                let full = format!("{prefix}{name}");
                if let Some(id) = refs.find(&full)? {
                    return Ok(Some((full, id)));
                }
            }
            Ok(None)
        })
        .await?;
        let divergence = match (ours, &found) {
            (Some(ours), Some((full, theirs))) => {
                Some(self.repository().upstream_divergence(ours, full, *theirs).await?)
            }
            _ => None,
        };
        upstream.full = found.map(|(full, _)| full);
        upstream.divergence = divergence;
        Ok(())
    }

    /// Let Git save what a scan learns in the checkout's own index, so that
    /// later scans are fast. This takes the index lock: only for a checkout
    /// nobody is working in.
    /// Returns whether the checkout is clean, including files Git failed to unlink.
    pub(crate) async fn warm_index(&self) -> Result<bool> {
        // Where we find new files ourselves, Git needs not look for them as well.
        let ourselves = self.has_many_files().await? && self.trusts_folder_times().await?;
        let untracked = if ourselves { "--untracked-files=no" } else { "--untracked-files=normal" };
        let args =
            ["status", "--porcelain", untracked, "--ignore-submodules=none", "--no-ahead-behind"];
        let changes = whole_folders(self.read(args))
            .config("core.fsmonitor=false")
            .env("GIT_OPTIONAL_LOCKS", "1")
            .bytes("The worktree could not be prepared.")
            .await?;
        if !ourselves || !changes.is_empty() {
            return Ok(changes.is_empty());
        }
        Ok(self.scan_changes(true).await?.is_clean())
    }
}

fn ignored_submodules(edits_count: bool) -> &'static str {
    if edits_count { "--ignore-submodules=none" } else { "--ignore-submodules=dirty" }
}

fn status_args(untracked: &'static str, submodules: &'static str) -> Vec<&'static str> {
    vec![
        "status",
        "--porcelain=v2",
        "--branch",
        "-z",
        untracked,
        submodules,
        "--find-renames",
        // Counting walks history. We do it once per pair of commits.
        "--no-ahead-behind",
    ]
}

/// Reads porcelain v2 records.
#[derive(Default)]
struct Parser {
    commit: Option<Oid>,
    branch: Option<String>,
    named: bool,
    upstream: Option<Upstream>,
    changes: Vec<Change>,
    total: usize,
    conflicts: usize,
    /// The next record is where the last change was renamed from.
    source: Expected,
}

#[derive(Default, PartialEq)]
enum Expected {
    #[default]
    Change,
    Source,
    /// Of a change that was counted but not kept.
    SkippedSource,
}

impl Parser {
    fn record(&mut self, record: &[u8]) -> Result<()> {
        match std::mem::take(&mut self.source) {
            Expected::Source => {
                if let Some(last) = self.changes.last_mut() {
                    last.from = Some(RepoPath::new(record));
                }
                return Ok(());
            }
            Expected::SkippedSource => return Ok(()),
            Expected::Change => {}
        }
        if let Some(header) = record.strip_prefix(b"# ") {
            self.header(&String::from_utf8_lossy(header));
            return Ok(());
        }
        let change = parse_change(record).ok_or_else(|| {
            Error::internal("Git described a change in an unexpected way.")
                .source_error(String::from_utf8_lossy(record).into_owned())
        })?;
        self.total += 1;
        self.conflicts += usize::from(change.conflict);
        let keep = self.changes.len() < Status::MOST_CHANGES;
        if record.starts_with(b"2 ") {
            self.source = if keep { Expected::Source } else { Expected::SkippedSource };
        }
        if keep {
            self.changes.push(change);
        }
        Ok(())
    }

    fn header(&mut self, header: &str) {
        let Some((key, value)) = header.split_once(' ') else { return };
        match key {
            "branch.oid" => self.commit = Oid::from_hex(value.as_bytes()),
            "branch.head" => {
                self.named = true;
                self.branch = Some(value.to_owned()).filter(|name| name != "(detached)");
            }
            "branch.upstream" => {
                self.upstream =
                    Some(Upstream { name: value.to_owned(), full: None, divergence: None });
            }
            _ => {}
        }
    }

    fn finish(self) -> Result<Status> {
        if !self.named || self.source != Expected::Change {
            return Err(Error::internal("Git returned an incomplete status."));
        }
        Ok(Status {
            head: Head { branch: self.branch, commit: self.commit },
            upstream: self.upstream,
            operation: None,
            changes: self.changes,
            total: self.total,
            conflicts: self.conflicts,
        })
    }
}

fn parse_change(record: &[u8]) -> Option<Change> {
    let (kind, rest) = (record.first()?, record.get(2..)?);
    if *kind == b'?' {
        return Some(Change::new_file(RepoPath::new(rest)));
    }
    // The path is last and may contain spaces, so the number of fields matters.
    let fields = match kind {
        b'1' => 7,
        b'2' => 8,
        b'u' => 9,
        _ => return None,
    };
    let mut parts = rest.splitn(fields + 1, |byte| *byte == b' ');
    let mut take = || parts.next();
    let (states, _submodule) = (take()?, take()?);
    let change = if *kind == b'u' {
        let (_, ours_mode, _, _) = (take()?, take()?, take()?, take()?);
        let (_, ours, _) = (take()?, take()?, take()?);
        Change {
            path: RepoPath::new(take()?),
            from: None,
            staged: None,
            unstaged: Some(ChangeKind::Modified),
            conflict: true,
            committed: Entry::parse(ours_mode, ours),
            indexed: None,
        }
    } else {
        let (head_mode, index_mode, _) = (take()?, take()?, take()?);
        let (head, index) = (take()?, take()?);
        if *kind == b'2' {
            take()?;
        }
        Change {
            path: RepoPath::new(take()?),
            from: None,
            staged: ChangeKind::from_letter(*states.first()?),
            unstaged: ChangeKind::from_letter(*states.get(1)?),
            conflict: false,
            committed: Entry::parse(head_mode, head),
            indexed: Entry::parse(index_mode, index),
        }
    };
    Some(change)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ONE: &str = "1111111111111111111111111111111111111111";
    const TWO: &str = "2222222222222222222222222222222222222222";
    const NONE: &str = "0000000000000000000000000000000000000000";

    fn parse(records: &[String]) -> Result<Status> {
        let mut parser = Parser::default();
        records.iter().try_for_each(|record| parser.record(record.as_bytes()))?;
        parser.finish()
    }

    #[test]
    fn reads_every_kind_of_record() {
        let status = parse(&[
            format!("# branch.oid {ONE}"),
            "# branch.head a branch".into(),
            "# branch.upstream origin/x".into(),
            "# branch.ab +? -?".into(),
            format!("1 .M N... 100644 100644 100644 {ONE} {ONE} with  spaces \n.txt"),
            format!("1 A. N... 000000 100755 100755 {NONE} {TWO} new"),
            format!("2 R. N... 100644 100644 100644 {ONE} {ONE} R100 to here"),
            "from there".into(),
            format!("u UU N... 100644 100644 100644 100644 {ONE} {TWO} {ONE} both"),
            "? un tracked".into(),
        ])
        .unwrap();
        assert_eq!(status.head.branch.as_deref(), Some("a branch"));
        assert_eq!(status.upstream.unwrap().name, "origin/x");
        assert_eq!((status.total, status.conflicts), (5, 1));
        let [edited, added, renamed, conflict, new] = &status.changes[..] else { panic!() };
        assert_eq!(edited.path, "with  spaces \n.txt");
        assert_eq!((edited.staged, edited.unstaged), (None, Some(ChangeKind::Modified)));
        assert_eq!((added.committed, added.indexed.unwrap().mode), (None, 0o100_755));
        assert_eq!(renamed.from.as_ref().unwrap(), &"from there");
        assert_eq!(conflict.committed.unwrap().id.to_string(), TWO);
        assert!(new.is_new() && !added.is_new());
    }

    #[test]
    fn refuses_what_it_does_not_understand() {
        let head = "# branch.head main".to_owned();
        assert!(parse(&[head.clone(), "9 what".into()]).is_err());
        assert!(parse(&[head.clone(), "1 .M".into()]).is_err());
        assert!(parse(&[head, format!("2 R. N... 1 1 1 {ONE} {ONE} R100 x")]).is_err());
        assert!(parse(&[]).is_err(), "cut off before the branch");
    }

    #[test]
    fn counts_what_it_does_not_keep() {
        let mut records = vec!["# branch.head main".to_owned()];
        for n in 0..Status::MOST_CHANGES + 5 {
            records.push(format!("2 R. N... 100644 100644 100644 {ONE} {ONE} R100 {n}"));
            records.push(format!("old {n}"));
        }
        let status = parse(&records).unwrap();
        assert_eq!(status.total, Status::MOST_CHANGES + 5);
        assert_eq!(status.changes.len(), Status::MOST_CHANGES);
        assert_eq!(status.changes.last().unwrap().from.as_ref().unwrap(), &"old 19999");
    }
}
