//! What the task bar shows of a checkout.

use crate::{Changed, CheckoutWatcher, Moved, Phase, Watched, Work, checkout::pool, task::Row};
use base::{Error, Result, TaskId, Topic, digest_hex};
use git::{Fingerprint, Oid, Status, Worktree};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

/// `WorkspaceGitSummary` in `packages/shared`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitSummary {
    pub task_id: TaskId,
    /// Empty when detached.
    pub branch: String,
    /// As a person writes it, such as `origin/main`.
    pub upstream: Option<String>,
    /// Commits the upstream lacks, or without one, commits since the task began.
    pub ahead: usize,
    pub behind: usize,
    pub files: usize,
    pub additions: usize,
    pub deletions: usize,
    pub conflicted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_phase: Option<Phase>,
    /// Differs whenever HEAD, the index or a changed file does.
    pub changes_revision: String,
}

/// As long as one is held, changes in the task's checkout are published as
/// [`Topic::Git`], and summaries of an unchanged checkout cost nothing. Hold
/// one for every task somebody is looking at.
pub struct Follow {
    _followed: Arc<Followed>,
}

#[derive(Default)]
pub(crate) struct Follows {
    tasks: Mutex<FxHashMap<TaskId, Weak<Followed>>>,
    /// Counts the watches that were begun.
    watches: AtomicU64,
}

struct Followed {
    /// How many changes of the checkout were reported. Those of refs are found
    /// by the fingerprint.
    changes: Arc<AtomicU64>,
    kept: Mutex<Option<Scanned>>,
    /// Which watch this is. Nobody knows what happened between two of them.
    period: AtomicU64,
    /// `None` while there is no checkout to watch.
    watch: tokio::sync::Mutex<Option<Box<dyn Send + Sync>>>,
    watching: AtomicBool,
    /// Where a push or fetch from any checkout moves the upstream.
    refs: tokio::sync::Mutex<Option<UpstreamWatch>>,
}

struct UpstreamWatch {
    folder: PathBuf,
    over: Arc<AtomicBool>,
    _watch: Box<dyn Send + Sync>,
}

#[derive(Clone)]
struct Scanned {
    changes: u64,
    print: Fingerprint,
    /// The ref the fingerprint covers besides the checkout's own.
    upstream: Option<String>,
    summary: GitSummary,
}

impl Work {
    /// Where a checkout is relative to its last commit and its upstream.
    pub async fn git_summary(&self, id: TaskId) -> Result<GitSummary> {
        let checkout = self.checkout(id).await?;
        let worktree = self.0.git.worktree(&checkout.path).await?;
        let followed = self.0.follows.find(id);
        let mut summary = match &followed {
            Some(followed) if followed.watching.load(Ordering::Acquire) => {
                self.follow_up(followed, id, &worktree, checkout.start_commit).await?
            }
            _ => self.scan(id, &worktree, checkout.start_commit).await?.0,
        };
        if checkout.branch.as_deref().unwrap_or_default() != summary.branch {
            self.note_branch(id, &worktree).await?;
        }
        summary.commit_phase = self.0.phases.of(id);
        Ok(summary)
    }

    /// A name for the state that the checkout is in now. As long as it is the
    /// same, so are HEAD, the index, every file and these refs, given in full.
    /// `None` if nobody follows the checkout.
    pub async fn checkout_state(&self, id: TaskId, refs: &[&str]) -> Result<Option<String>> {
        let Some(followed) = self.0.follows.find(id) else { return Ok(None) };
        if !followed.watching.load(Ordering::Acquire) {
            return Ok(None);
        }
        let period = followed.period.load(Ordering::Acquire);
        let changes = followed.changes.load(Ordering::Acquire);
        let checkout = self.checkout(id).await?;
        let print = self.0.git.worktree(&checkout.path).await?.fingerprint(refs).await?;
        Ok(Some(format!("{period}.{changes}.{print}")))
    }

    /// The last summary if nothing has happened since, or a new one.
    async fn follow_up(
        &self,
        followed: &Followed,
        id: TaskId,
        worktree: &Worktree,
        start: Option<Oid>,
    ) -> Result<GitSummary> {
        let changes = followed.changes.load(Ordering::Acquire);
        let kept = followed.kept.lock().clone();
        let guess = kept.as_ref().and_then(|kept| kept.upstream.clone());
        let refs: Vec<&str> = guess.iter().map(String::as_str).collect();
        // Before the scan, so that a change during it is not missed.
        let print = worktree.fingerprint(&refs).await?;
        if let Some(kept) = kept.filter(|kept| kept.changes == changes && kept.print == print) {
            return Ok(kept.summary);
        }
        let (summary, upstream) = self.scan(id, worktree, start).await?;
        // The first time the upstream is not known yet, and the fingerprint
        // does not cover it. Then this counts as changed the next time.
        let print = if upstream == guess { print } else { worktree.fingerprint(&[]).await? };
        if let Some(upstream) = &upstream {
            self.watch_upstream(id, followed, worktree, upstream).await;
        }
        let scanned = Scanned { changes, print, upstream, summary: summary.clone() };
        *followed.kept.lock() = Some(scanned);
        Ok(summary)
    }

    /// Notice when the upstream moves. Its folder appears with the first push of
    /// a branch and disappears when Git packs refs, so this is asked after every
    /// scan.
    async fn watch_upstream(
        &self,
        id: TaskId,
        followed: &Followed,
        worktree: &Worktree,
        upstream: &str,
    ) {
        let Some(watcher) = self.watcher() else { return };
        let common = worktree.repository().common_dir();
        let folders = Path::new(upstream).ancestors().skip(1).map(|above| common.join(above));
        let Some(folder) = folders.into_iter().find(|folder| folder.is_dir()) else { return };
        let mut refs = followed.refs.lock().await;
        let current =
            |watch: &UpstreamWatch| watch.folder == folder && !watch.over.load(Ordering::Acquire);
        if refs.as_ref().is_some_and(current) {
            return;
        }
        let over = Arc::new(AtomicBool::new(false));
        let (bus, ended) = (self.0.bus.clone(), over.clone());
        let changed: Changed = Arc::new(move |moved| {
            ended.store(moved == Moved::Gone, Ordering::Release);
            bus.publish(Topic::Git(id));
        });
        *refs = None;
        *refs = match watcher.watch(Watched::Refs(folder.clone()), changed).await {
            Ok(watch) => Some(UpstreamWatch { folder, over, _watch: watch }),
            Err(error) => {
                tracing::warn!(?error, task = %id, "the upstream of a task is not watched");
                None
            }
        };
        // It may have moved between the scan and now.
        self.0.bus.publish(Topic::Git(id));
    }

    fn watcher(&self) -> Option<&Arc<dyn CheckoutWatcher>> {
        self.0.hooks().and_then(|hooks| hooks.watcher.as_ref())
    }

    async fn scan(
        &self,
        id: TaskId,
        worktree: &Worktree,
        start: Option<Oid>,
    ) -> Result<(GitSummary, Option<String>)> {
        let print = worktree.fingerprint(&[]).await?;
        let (status, lines) = Box::pin(worktree.summary()).await?;
        let revision = revision(worktree.root(), &print, status.clone()).await?;
        let upstream = status.upstream.as_ref();
        let summary = GitSummary {
            task_id: id,
            branch: status.head.branch.clone().unwrap_or_default(),
            upstream: upstream.map(|upstream| upstream.name.clone()),
            ahead: ahead(worktree, &status, start).await?,
            behind: upstream.and_then(|up| up.divergence).map_or(0, |apart| apart.behind),
            files: status.total,
            additions: lines.added,
            deletions: lines.removed,
            conflicted: status.conflicts > 0,
            commit_phase: None,
            changes_revision: revision,
        };
        Ok((summary, upstream.and_then(|upstream| upstream.full.clone())))
    }

    /// People and agents switch branches as they like. The task follows, so
    /// that lists are right and its old branch is free for others.
    async fn note_branch(&self, id: TaskId, worktree: &Worktree) -> Result<()> {
        // Detached in the middle of a rebase says nothing about the branch.
        if worktree.operation().await?.is_some() {
            return Ok(());
        }
        let branch = worktree.head().await?.branch;
        let root = worktree.root().to_path_buf();
        let write = self.0.store.write(move |db| {
            let row = Row::load(db, id)?;
            if row.branch == branch || row.checkout() != Some(&root) || row.finished_at.is_some() {
                return Ok(false);
            }
            pool::note_branch(db, id, &row.common_dir, branch.as_deref())?;
            Ok(true)
        });
        if write.await? {
            self.0.announce(id);
        }
        Ok(())
    }

    /// Watch a task's checkout for as long as the returned value lives. A task
    /// that has none yet is watched once it is ready.
    pub async fn follow(&self, id: TaskId) -> Follow {
        let followed = self.0.follows.get_or_insert(id);
        self.watch(id, &followed).await;
        Follow { _followed: followed }
    }

    /// Something else is in place now.
    pub(crate) async fn refollow(&self, id: TaskId) {
        if let Some(followed) = self.0.follows.find(id) {
            self.watch(id, &followed).await;
        }
    }

    /// Let go of the folder: on Windows a watch keeps it from being moved.
    pub(crate) async fn unfollow(&self, id: TaskId) {
        if let Some(followed) = self.0.follows.find(id) {
            let mut watch = followed.watch.lock().await;
            followed.watching.store(false, Ordering::Release);
            *followed.kept.lock() = None;
            *watch = None;
            *followed.refs.lock().await = None;
        }
    }

    async fn watch(&self, id: TaskId, followed: &Followed) {
        let Some(watcher) = self.watcher() else { return };
        let Ok(checkout) = self.checkout(id).await else { return };
        let mut watch = followed.watch.lock().await;
        if watch.is_some() {
            return;
        }
        let (bus, changes) = (self.0.bus.clone(), followed.changes.clone());
        let changed: Changed = Arc::new(move |moved| {
            if moved != Moved::Refs {
                changes.fetch_add(1, Ordering::AcqRel);
            }
            bus.publish(Topic::Git(id));
        });
        let place = async {
            let root = checkout.path.clone();
            let git_dir = git_dir(&root).await?;
            let worktree = self.0.git.worktree(&root).await?;
            let common_dir = worktree.repository().common_dir().to_owned();
            watcher.watch(Watched::Checkout { root, git_dir, common_dir }, changed).await
        };
        match place.await {
            Ok(watched) => *watch = Some(watched),
            // Every summary scans then, which is slower but as true.
            Err(error) => {
                tracing::warn!(?error, task = %id, "a checkout is not watched");
                return;
            }
        }
        let period = self.0.follows.watches.fetch_add(1, Ordering::AcqRel);
        followed.period.store(period, Ordering::Release);
        followed.watching.store(true, Ordering::Release);
        drop(watch);
        // It may have been closed or moved while the watch began.
        if self.checkout(id).await.map(|now| now.path).ok() != Some(checkout.path) {
            self.unfollow(id).await;
        }
    }
}

impl Follows {
    fn find(&self, id: TaskId) -> Option<Arc<Followed>> {
        self.tasks.lock().get(&id).and_then(Weak::upgrade)
    }
    fn get_or_insert(&self, id: TaskId) -> Arc<Followed> {
        let mut follows = self.tasks.lock();
        if let Some(followed) = follows.get(&id).and_then(Weak::upgrade) {
            return followed;
        }
        follows.retain(|_, followed| followed.strong_count() > 0);
        let followed = Arc::new(Followed {
            changes: Arc::default(),
            kept: Mutex::default(),
            period: AtomicU64::default(),
            watch: tokio::sync::Mutex::default(),
            watching: AtomicBool::new(false),
            refs: tokio::sync::Mutex::default(),
        });
        follows.insert(id, Arc::downgrade(&followed));
        followed
    }
}

/// Commits that exist only here, as far as a person cares.
pub(crate) async fn ahead(
    worktree: &Worktree,
    status: &Status,
    start: Option<Oid>,
) -> Result<usize> {
    if let Some(apart) = status.upstream.as_ref().and_then(|upstream| upstream.divergence) {
        return Ok(apart.ahead);
    }
    match (status.head.commit, start) {
        (Some(head), Some(start)) => Ok(worktree.repository().divergence(head, start).await?.ahead),
        _ => Ok(0),
    }
}

/// How many changed files are looked at to tell two states apart. Beyond that
/// only their names and kinds count, and nobody reviews that many anyway.
const LOOKED_AT: usize = 3000;

async fn revision(root: &Path, print: &Fingerprint, status: Arc<Status>) -> Result<String> {
    let (root, print) = (root.to_path_buf(), print.to_string());
    let work = tokio::task::spawn_blocking(move || {
        let mut parts = vec![print.into_bytes(), status.total.to_le_bytes().to_vec()];
        for (at, change) in status.changes.iter().enumerate() {
            parts.push(change.path.bytes().to_vec());
            parts.push(format!("{:?}{:?}", change.staged, change.unstaged).into_bytes());
            let file = change.path.within(&root).filter(|_| at < LOOKED_AT);
            if let Some(found) = file.and_then(|file| std::fs::symlink_metadata(file).ok()) {
                let time = found.modified().ok();
                parts.push(format!("{} {time:?}", found.len()).into_bytes());
            }
        }
        digest_hex(parts.iter().map(Vec::as_slice))
    });
    work.await.map_err(|error| Error::internal("The changes were not read.").source_error(error))
}

/// Where a checkout keeps HEAD and index: `.git`, or what that file names.
async fn git_dir(root: &Path) -> Result<PathBuf> {
    let marker = root.join(".git");
    if tokio::fs::metadata(&marker).await?.is_dir() {
        return Ok(marker);
    }
    let text = tokio::fs::read_to_string(&marker).await?;
    let named =
        text.trim_end_matches(['\r', '\n']).strip_prefix("gitdir: ").map(|to| root.join(to));
    let broken = || Error::not_found("The workspace lost its repository.").code("folder-missing");
    Ok(git::canonical(&named.ok_or_else(broken)?)?)
}
