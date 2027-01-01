use crate::{
    blobs::Objects,
    call::Call,
    comparison::Comparisons,
    discover::{Layout, discover},
    exclusive::{Exclusive, Turn},
    fetch::Fetches,
    graph::Graph,
    head::TableHead,
    history::History,
    latest::Latest,
    limit::{Limiter, Priority},
    refs::PackedCache,
    rescan::Known,
    scan::{Copied, Plan},
    snapshot::{Shelf, Store},
    status::Status,
    summary::Memory,
    toolchain::Toolchain,
};
use base::{Error, Life, Result, Weighted};
use parking_lot::Mutex;
use proc::Environments;
use rustc_hash::FxHashMap;
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::sync::{OnceCell, RwLock, Semaphore};
use tokio_util::sync::CancellationToken;

/// The engine's Git: the installed program, its limits and the repositories in
/// use. One per engine; clones share it.
#[derive(Clone)]
pub struct Git(Arc<Engine>);

struct Engine {
    environments: Environments,
    host: Arc<Host>,
    toolchain: OnceCell<Arc<Toolchain>>,
    /// Every repository somebody holds, so that all of them share one lock.
    known: Mutex<FxHashMap<PathBuf, Weak<Repo>>>,
    /// Keeps the caches of recently used repositories between requests.
    recent: Mutex<Weighted<PathBuf, Arc<Repo>>>,
}

/// What every repository needs from the engine around it.
pub(crate) struct Host {
    pub life: Life,
    pub limiter: Arc<Limiter>,
    pub network: Semaphore,
    /// Tells our private files from those of another engine on the same
    /// repository.
    pub instance: String,
}

/// Connections at once. SSH servers refuse many at the same time.
const CONNECTIONS: usize = 4;
const RECENT_REPOSITORIES: usize = 24;
const WALKED: usize = 8;

/// What [`Git::open`] found at a path.
#[derive(Clone, Debug)]
pub struct Opened {
    pub repository: Repository,
    /// The checkout the path is in. `None` for a bare repository.
    pub worktree: Option<Worktree>,
}

/// One repository with everything its worktrees share: history, branches,
/// remotes and the lock for changes.
#[derive(Clone)]
pub struct Repository {
    pub(crate) repo: Arc<Repo>,
    pub(crate) priority: Priority,
}

/// One checkout of a repository. A handle, not a promise: the folder can be
/// deleted at any time, and calls then fail with `missing-directory`.
#[derive(Clone)]
pub struct Worktree {
    repository: Repository,
    pub(crate) root: PathBuf,
    pub(crate) git_dir: PathBuf,
    pub(crate) own: Arc<Own>,
}

pub(crate) struct Repo {
    pub host: Arc<Host>,
    pub common: PathBuf,
    /// Top of the repository's own checkout, unless it is bare.
    pub main: Option<PathBuf>,
    pub bare: bool,
    pub sha256: bool,
    pub toolchain: Arc<Toolchain>,
    pub turn: Turn,
    pub packed: PackedCache,
    pub objects: Objects,
    pub history: History,
    pub graph: Graph,
    pub comparisons: Comparisons,
    pub fetches: Fetches,
    pub store: Store,
    worktrees: Mutex<FxHashMap<PathBuf, Arc<Own>>>,
    /// Whose folders are known, the last one scanned at the end.
    walked: Mutex<Vec<Weak<Own>>>,
}

/// State that belongs to one worktree and is shared by all handles to it.
#[derive(Default)]
pub(crate) struct Own {
    /// Held shared while Git reads the checkout and alone while it is removed:
    /// Windows cannot delete a folder a process is working in.
    pub in_use: RwLock<()>,
    pub statuses: Latest<Arc<Status>>,
    pub table_head: Mutex<Option<TableHead>>,
    pub plan: OnceCell<Plan>,
    pub copied: Copied,
    /// Where our private files for this worktree go.
    pub folder: OnceCell<PathBuf>,
    pub shelf: tokio::sync::Mutex<Shelf>,
    pub lines: Mutex<Memory>,
    /// The last scan of a large checkout, for the next one to go on from.
    pub known: tokio::sync::Mutex<Option<Known>>,
}

impl Git {
    /// `life` bounds every process and task started here.
    pub fn new(environments: Environments, life: Life) -> Self {
        Self(Arc::new(Engine {
            environments,
            host: Arc::new(Host {
                life,
                limiter: Arc::new(Limiter::new()),
                network: Semaphore::new(CONNECTIONS),
                instance: base::hex_token(4),
            }),
            toolchain: OnceCell::new(),
            known: Mutex::default(),
            recent: Mutex::new(Weighted::new(RECENT_REPOSITORIES)),
        }))
    }

    pub(crate) fn host(&self) -> &Arc<Host> {
        &self.0.host
    }
    /// Found when first needed. A failure is not remembered, so installing Git
    /// needs no restart.
    pub(crate) async fn toolchain(&self) -> Result<Arc<Toolchain>> {
        let find = || async { Toolchain::find(&self.0.environments).await.map(Arc::new) };
        self.0.toolchain.get_or_try_init(find).await.cloned()
    }

    /// Open the repository that contains `path`, which may be anywhere inside
    /// a checkout. Costs a few file reads, plus one Git process the first time
    /// a repository is seen, to learn whether Git is willing to use it.
    pub async fn open(&self, path: impl Into<PathBuf>) -> Result<Opened> {
        let path = path.into();
        let layout = blocking(move || discover(&path)).await?;
        let repo = match self.known(&layout.common) {
            Some(repo) => repo,
            None => {
                let toolchain = self.toolchain().await?;
                let inside = layout.root.as_ref().unwrap_or(&layout.git_dir);
                let limiter = self.host().limiter.clone();
                Call::read(toolchain.clone(), limiter, Priority::Interactive, inside)
                    .args(["rev-parse", "--git-dir"])
                    .bytes("The repository could not be opened.")
                    .await?;
                self.remember(&layout, toolchain)
            }
        };
        self.0.recent.lock().insert(layout.common.clone(), repo.clone(), 1);
        let repository = Repository { repo, priority: Priority::Interactive };
        let worktree = layout.root.map(|root| repository.worktree(root, layout.git_dir));
        Ok(Opened { repository, worktree })
    }

    /// Open the checkout that contains `path`.
    pub async fn worktree(&self, path: impl Into<PathBuf>) -> Result<Worktree> {
        self.open(path).await?.worktree.ok_or_else(|| {
            Error::conflict("This is a bare repository without files.").code("bare-repository")
        })
    }

    fn known(&self, common: &Path) -> Option<Arc<Repo>> {
        self.0.known.lock().get(common).and_then(Weak::upgrade)
    }

    fn remember(&self, layout: &Layout, toolchain: Arc<Toolchain>) -> Arc<Repo> {
        let mut known = self.0.known.lock();
        // Somebody else may have opened it while Git was answering.
        if let Some(repo) = known.get(&layout.common).and_then(Weak::upgrade) {
            return repo;
        }
        known.retain(|_, repo| repo.strong_count() > 0);
        let repo = Arc::new(Repo {
            host: self.host().clone(),
            common: layout.common.clone(),
            main: layout.main.clone(),
            bare: layout.bare,
            sha256: layout.sha256,
            toolchain,
            turn: Turn::default(),
            packed: PackedCache::default(),
            objects: Objects::default(),
            history: History::default(),
            graph: Graph::default(),
            comparisons: Comparisons::default(),
            fetches: Fetches::default(),
            store: Store::default(),
            worktrees: Mutex::default(),
            walked: Mutex::default(),
        });
        known.insert(layout.common.clone(), Arc::downgrade(&repo));
        repo
    }
}

impl Host {
    /// Run a change on a task of its own, so that a caller who goes away
    /// cannot leave it half done. It still ends with the engine: `work` gets a
    /// token to watch and time to clean up.
    pub(crate) async fn finish<T, F>(&self, work: impl FnOnce(CancellationToken) -> F) -> Result<T>
    where
        T: Send + 'static,
        F: Future<Output = Result<T>> + Send + 'static,
    {
        let work = work(self.life.token().clone());
        joined(self.life.spawn_graceful(work).await)
    }

    /// Like [`Host::finish`], but a caller who goes away cancels the work.
    pub(crate) async fn attend<T, F>(&self, work: impl FnOnce(CancellationToken) -> F) -> Result<T>
    where
        T: Send + 'static,
        F: Future<Output = Result<T>> + Send + 'static,
    {
        let token = self.life.token().child_token();
        let _gone = token.clone().drop_guard();
        joined(self.life.spawn_graceful(work(token)).await)
    }
}

fn joined<T>(outcome: Result<Result<T>, tokio::task::JoinError>) -> Result<T> {
    outcome.unwrap_or_else(|error| {
        Err(Error::internal("A Git operation stopped unexpectedly.").source_error(error))
    })
}

impl Repository {
    /// The shared Git directory, canonical. Two paths belong to the same
    /// repository exactly when this is equal.
    pub fn common_dir(&self) -> &Path {
        &self.repo.common
    }
    /// Without a checkout of its own. It can still have linked worktrees.
    pub fn is_bare(&self) -> bool {
        self.repo.bare
    }
    /// Top of the repository's own checkout.
    pub fn main_root(&self) -> Option<&Path> {
        self.repo.main.as_deref()
    }
    /// The same repository for work nobody is waiting for.
    pub fn background(&self) -> Self {
        Self { repo: self.repo.clone(), priority: Priority::Background }
    }

    /// Take the repository's turn for changes. `purpose` tells whoever waits
    /// what is going on, for example `Creating “Fix login”`. Reads and fetches
    /// do not wait for it.
    pub async fn exclusive(
        &self,
        purpose: impl Into<String>,
        patience: Duration,
    ) -> Result<Exclusive> {
        self.repo.turn.take(purpose.into(), patience).await
    }

    pub(crate) fn worktree(&self, root: PathBuf, git_dir: PathBuf) -> Worktree {
        let own = {
            let mut worktrees = self.repo.worktrees.lock();
            if worktrees.len() > 256 {
                worktrees.retain(|_, own| Arc::strong_count(own) > 1);
            }
            worktrees.entry(git_dir.clone()).or_default().clone()
        };
        Worktree { repository: self.clone(), root, git_dir, own }
    }
    /// The folders of a checkout take about 20 MB. Keep those of the last few.
    pub(crate) fn walked(&self, worktree: &Worktree) {
        let mut walked = self.repo.walked.lock();
        let ours = Arc::downgrade(&worktree.own);
        walked.retain(|own| own.strong_count() > 0 && !own.ptr_eq(&ours));
        walked.push(ours);
        if walked.len() > WALKED
            && let Some(oldest) = walked.remove(0).upgrade()
            // Being scanned right now, so not the oldest for long.
            && let Ok(mut known) = oldest.known.try_lock()
        {
            *known = None;
        }
    }
    pub(crate) fn forget_worktree(&self, git_dir: &Path) {
        self.repo.worktrees.lock().remove(git_dir);
    }

    /// A read that needs no checkout.
    pub(crate) fn read<A: Into<OsString>>(&self, args: impl IntoIterator<Item = A>) -> Call {
        let limiter = self.repo.host.limiter.clone();
        let repo = &self.repo;
        Call::read(repo.toolchain.clone(), limiter, self.priority, &repo.common)
            .global(repo.git_dir_option())
            .args(args)
    }
    /// A change that needs no checkout.
    pub(crate) fn change<A: Into<OsString>>(
        &self,
        args: impl IntoIterator<Item = A>,
        deadline: Duration,
    ) -> Call {
        let repo = &self.repo;
        Call::change(repo.toolchain.clone(), &repo.common, deadline)
            .global(repo.git_dir_option())
            .args(args)
    }
}

impl Repo {
    fn git_dir_option(&self) -> OsString {
        let mut option = OsString::from("--git-dir=");
        option.push(&self.common);
        option
    }
}

impl Worktree {
    pub fn repository(&self) -> &Repository {
        &self.repository
    }
    /// Top of the checkout, canonical.
    pub fn root(&self) -> &Path {
        &self.root
    }
    /// Whether this is an additional worktree rather than the repository's own
    /// checkout.
    pub fn is_linked(&self) -> bool {
        self.git_dir != self.repository.repo.common
    }
    /// The same checkout for work nobody is waiting for. Shares everything.
    pub fn background(&self) -> Self {
        Self { repository: self.repository.background(), ..self.clone() }
    }
    pub(crate) fn repo(&self) -> &Arc<Repo> {
        &self.repository.repo
    }

    pub(crate) fn read<A: Into<OsString>>(&self, args: impl IntoIterator<Item = A>) -> Call {
        let repo = self.repo();
        let limiter = repo.host.limiter.clone();
        let call =
            Call::read(repo.toolchain.clone(), limiter, self.repository.priority, &self.root);
        self.contained(call).args(args)
    }
    pub(crate) async fn change<A: Into<OsString>>(
        &self,
        args: impl IntoIterator<Item = A>,
        deadline: Duration,
    ) -> Result<Call> {
        let worktree = self.clone();
        blocking(move || worktree.verify_location()).await?;
        let call = Call::change(self.repo().toolchain.clone(), &self.root, deadline);
        self.without_new_monitor(self.contained(call).args(args)).await
    }

    /// A handle can outlive the checkout. The ceiling alone cannot stop a
    /// replacement repository at the very same path from receiving a write.
    pub(crate) fn verify_location(&self) -> Result<()> {
        let layout = discover(&self.root)?;
        if layout.root.as_ref() != Some(&self.root)
            || layout.git_dir != self.git_dir
            || layout.common != self.repo().common
        {
            return Err(Error::conflict("This folder is no longer the same checkout.")
                .code("broken-worktree"));
        }
        Ok(())
    }
    /// If the checkout lost its `.git`, Git must fail rather than find and
    /// change a repository further up. `--git-dir` would prevent that too, but
    /// hooks would inherit it and act on this repository from anywhere.
    fn contained(&self, call: Call) -> Call {
        match self.root.parent() {
            Some(parent) => call.env("GIT_CEILING_DIRECTORIES", parent),
            None => call,
        }
    }
}

impl std::fmt::Debug for Repository {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Repository({})", self.repo.common.display())
    }
}
impl std::fmt::Debug for Worktree {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Worktree({})", self.root.display())
    }
}

/// Run a sequence of small file reads away from the async threads.
pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    joined(tokio::task::spawn_blocking(work).await)
}
