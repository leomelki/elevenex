//! What the task bar shows of a checkout.

use crate::{
    Changed, Checkout, CheckoutWatcher, Later, Moved, Phase, Watched, Work, checkout::pool,
    task::Row,
};
use base::{Error, Result, TaskId, Topic};
use git::{Fingerprint, Oid, Status, Upstream, Worktree};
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
use tokio::sync::oneshot;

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
    /// How many changes of the checkout were reported. Refs are read separately.
    changes: Arc<AtomicU64>,
    kept: Mutex<Option<Scanned>>,
    /// Concurrent windows share the completed scan, then check for changes
    /// that arrived while they waited.
    reading: tokio::sync::Mutex<()>,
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
    head: Option<Oid>,
    upstream: Option<Upstream>,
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
            _ => {
                let print = worktree.fingerprint(&[]).await?;
                self.scan(id, &worktree, checkout.start_commit, print, 0).await?.summary
            }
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
        let checkout = self.checkout(id).await?;
        self.watched_state(&followed, &checkout.path, refs).await
    }

    /// The caller already opened this checkout for the current request.
    pub async fn state_of(&self, checkout: &Checkout, refs: &[&str]) -> Result<Option<String>> {
        let Some(followed) = self.0.follows.find(checkout.task) else { return Ok(None) };
        self.watched_state(&followed, &checkout.path, refs).await
    }

    async fn watched_state(
        &self,
        followed: &Followed,
        path: &Path,
        refs: &[&str],
    ) -> Result<Option<String>> {
        if !followed.watching.load(Ordering::Acquire) {
            return Ok(None);
        }
        let period = followed.period.load(Ordering::Acquire);
        let changes = followed.changes.load(Ordering::Acquire);
        let print = self.0.git.worktree(path).await?.fingerprint(refs).await?;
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
        let period = followed.period.load(Ordering::Acquire);
        let _reading = followed.reading.lock().await;
        // A fetch changes the counts, never the files. Sample local state
        // before scanning so edits during the scan invalidate the next read.
        let changes = followed.changes.load(Ordering::Acquire);
        let print = worktree.fingerprint(&[]).await?;
        let kept = followed.kept.lock().clone();
        let scanned = match kept.filter(|kept| kept.changes == changes && kept.print == print) {
            Some(mut kept) => {
                let Some(upstream) = &mut kept.upstream else { return Ok(kept.summary) };
                worktree.refresh_upstream(upstream, kept.head).await?;
                kept.summary.ahead =
                    commits_ahead(worktree, kept.head, Some(upstream), start).await?;
                kept.summary.behind = upstream.divergence.map_or(0, |apart| apart.behind);
                kept
            }
            None => self.scan(id, worktree, start, print, changes).await?,
        };
        let current = || {
            followed.watching.load(Ordering::Acquire)
                && followed.period.load(Ordering::Acquire) == period
        };
        let mut refs = followed.refs.lock().await;
        if !current() {
            return Ok(scanned.summary);
        }
        if let Some(full) = scanned.upstream.as_ref().and_then(|up| up.full.as_deref()) {
            self.watch_upstream(id, &mut refs, worktree, full).await;
        } else if scanned.upstream.is_none() {
            *refs = None;
        }
        drop(refs);
        let summary = scanned.summary.clone();
        let mut kept = followed.kept.lock();
        if current() {
            *kept = Some(scanned);
        }
        Ok(summary)
    }

    /// Notice when the upstream moves. Its folder appears with the first push of
    /// a branch and disappears when Git packs refs, so this is asked after every
    /// scan.
    async fn watch_upstream(
        &self,
        id: TaskId,
        refs: &mut Option<UpstreamWatch>,
        worktree: &Worktree,
        upstream: &str,
    ) {
        let Some(watcher) = self.watcher() else { return };
        let common = worktree.repository().common_dir();
        let active = refs.as_ref().filter(|watch| !watch.over.load(Ordering::Acquire));
        if let Some(watch) = active
            && (common.join(upstream).parent() == Some(&watch.folder)
                || watch.folder == common.join("reftable"))
        {
            return;
        }
        let Ok(Some(folder)) = worktree.repository().ref_folder(upstream).await else { return };
        if active.is_some_and(|watch| watch.folder == folder) {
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
                // Publishing here would make each failed watch trigger another.
                return;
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
        print: Fingerprint,
        changes: u64,
    ) -> Result<Scanned> {
        let (status, lines, revision) = Box::pin(worktree.summary_with_revision(&print)).await?;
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
        Ok(Scanned {
            changes,
            print,
            head: status.head.commit,
            upstream: upstream.cloned(),
            summary,
        })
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
    ///
    /// A large checkout may not be watched yet when this returns. Once it is,
    /// that is published like a change, because nobody saw the ones before.
    pub async fn follow(&self, id: TaskId) -> Follow {
        let followed = self.0.follows.get_or_insert(id);
        self.start_watch(id, followed.clone()).await;
        Follow { _followed: followed }
    }

    /// Something else is in place now.
    pub(crate) async fn refollow(&self, id: TaskId) {
        if let Some(followed) = self.0.follows.find(id) {
            self.start_watch(id, followed).await;
        }
    }

    /// Boxed because looking for the checkout can lead back here.
    fn start_watch(&self, id: TaskId, followed: Arc<Followed>) -> Later<'_, ()> {
        let (begun, begins) = oneshot::channel();
        let work = self.clone();
        self.0.life.spawn(async move {
            work.watch(id, &followed).await;
            let watching = followed.watching.load(Ordering::Acquire);
            // The caller decides when the watch ends.
            drop(followed);
            if begun.send(()).is_err() && watching {
                work.0.bus.publish(Topic::Git(id));
            }
        });
        let patience = self.0.limits.watch;
        Box::pin(async move { drop(tokio::time::timeout(patience, begins).await) })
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
            reading: tokio::sync::Mutex::default(),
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
    commits_ahead(worktree, status.head.commit, status.upstream.as_ref(), start).await
}

async fn commits_ahead(
    worktree: &Worktree,
    head: Option<Oid>,
    upstream: Option<&Upstream>,
    start: Option<Oid>,
) -> Result<usize> {
    if let Some(apart) = upstream.and_then(|upstream| upstream.divergence) {
        return Ok(apart.ahead);
    }
    match (head, start) {
        (Some(head), Some(start)) => Ok(worktree.repository().divergence(head, start).await?.ahead),
        _ => Ok(0),
    }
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
