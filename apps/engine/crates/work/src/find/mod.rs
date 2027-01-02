//! The repositories of this machine, found instead of asked for.
//!
//! Three sources, from quick to slow: those linked to projects, the folders in
//! which agents worked before, and a walk through the home folder. Whoever asks
//! is answered with what is known at that moment. Asking is also what starts a
//! search, so nothing looks around while nobody wants to know.

mod history;
mod home;
mod mention;
mod place;
mod walk;

pub use history::History;
pub use home::{Home, Wanted};

use crate::Work;
use base::{Millis, ProjectId, RepoId, Result};
use parking_lot::Mutex;
use place::{GUARDED, is_guarded, repository_of, touched};
use rustc_hash::FxHashMap;
use serde::{Serialize, Serializer};
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use store::{Connection, Outcome};
use tokio::sync::watch;
use walk::Walk;

/// Where to look. Given once, to [`Work::look_in`].
pub struct Places {
    /// New repositories go into `code` in here.
    pub home: PathBuf,
    pub histories: Vec<History>,
    /// Whether a path is on another computer, where looking can take half a
    /// minute to fail.
    pub is_remote: fn(&Path) -> bool,
}

/// `FoundRepository` in `packages/shared`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundRepository {
    pub path: String,
    pub name: String,
    /// Those of the project that used it last, if it is in one.
    pub repo_id: Option<RepoId>,
    pub project_id: Option<ProjectId>,
    /// When an agent or a person last worked in it.
    #[serde(serialize_with = "number")]
    pub used_at: Option<Millis>,
    /// The shared Git directory.
    #[serde(skip)]
    pub(crate) common_dir: String,
}

fn number<S: Serializer>(at: &Option<Millis>, ser: S) -> Result<S::Ok, S::Error> {
    at.map(|at| at.0).serialize(ser)
}

#[derive(Clone, Debug)]
pub struct Repositories {
    /// At most 200, last used first.
    pub repositories: Vec<FoundRepository>,
    /// The search goes on, and may find more.
    pub searching: bool,
}

const MOST: usize = 200;
/// All of a search. Who waits for it waits no longer.
const SEARCH: Duration = Duration::from_secs(10);
/// What was found this recently is not looked for again.
const FRESH: Duration = Duration::from_secs(120);

/// A repository on disk, by its top folder.
#[derive(Clone, Debug)]
struct Found {
    top: PathBuf,
    used: Option<i64>,
}

#[derive(Default)]
pub(crate) struct Finder {
    places: OnceLock<Arc<Places>>,
    state: Mutex<State>,
    ended: watch::Sender<u64>,
    making: home::Making,
}

#[derive(Default)]
struct State {
    searching: bool,
    /// When the last search ended.
    at: Option<Instant>,
    found: Arc<Vec<Found>>,
    /// Alive while a thread still looks, which can be long after everybody
    /// stopped waiting: a disk that does not answer holds it.
    looking: std::sync::Weak<()>,
}

impl Work {
    /// Say where repositories can be. Until then only linked ones are known.
    pub fn look_in(&self, places: Places) {
        let _ = self.0.finder.places.set(Arc::new(places));
    }

    /// Every repository that is known, and whether more may follow. Waits up to
    /// `patience` for a search that goes on. Concurrent callers share one.
    pub async fn repositories(&self, patience: Duration) -> Result<Repositories> {
        self.search();
        if !patience.is_zero() {
            self.searched(patience).await;
        }
        let linked = self.0.store.read(|db| linked(db, None)).await?;
        let (found, searching) = {
            let state = self.0.finder.state.lock();
            (state.found.clone(), state.searching)
        };
        Ok(Repositories { repositories: merge(linked, &found), searching })
    }

    /// Wait until no search goes on.
    async fn searched(&self, patience: Duration) {
        let finder = &self.0.finder;
        let mut ended = finder.ended.subscribe();
        let over = ended.wait_for(|_| !finder.state.lock().searching);
        let _ = tokio::time::timeout(patience.min(SEARCH), over).await;
    }

    /// Begin a search, unless one goes on or has just ended.
    fn search(&self) {
        let finder = &self.0.finder;
        let Some(places) = finder.places.get().cloned() else { return };
        let alive = Arc::new(());
        {
            let mut state = finder.state.lock();
            let fresh = state.at.is_some_and(|at| at.elapsed() < FRESH);
            if fresh || state.searching || state.looking.strong_count() > 0 {
                return;
            }
            state.searching = true;
            state.looking = Arc::downgrade(&alive);
        }
        // Ends the search however this task ends.
        let end = End(self.clone());
        let work = self.clone();
        self.0.life.spawn(async move {
            let _end = end;
            let left = Left(Arc::new(AtomicBool::new(false)));
            let over = left.0.clone();
            let look = tokio::task::spawn_blocking(move || {
                let _alive = alive;
                work.look(&places, &|| over.load(Ordering::Relaxed));
            });
            if tokio::time::timeout(SEARCH, look).await.is_err() {
                tracing::info!("the search for repositories took too long");
            }
        });
    }

    /// Blocking. Both sources are read at the same time, and what the quick one
    /// has is there for others at once.
    fn look(&self, places: &Places, over: &(dyn Fn() -> bool + Sync)) {
        let began = Instant::now();
        // A moment less than who waits for it, so that the end is a proper one.
        let until = began + SEARCH.saturating_sub(Duration::from_millis(500));
        let tell = |found: &FxHashMap<PathBuf, Option<i64>>| {
            let found = found.iter().map(|(top, used)| Found { top: top.clone(), used: *used });
            self.0.finder.state.lock().found = Arc::new(found.collect());
        };
        let own = [git::canonical(&self.0.data).unwrap_or_else(|_| self.0.data.clone())];
        let home = git::canonical(&places.home).unwrap_or_else(|_| places.home.clone());
        let walk = Walk { home: &home, guarded: GUARDED, own: &own, until, over };
        let (mut found, walked) = std::thread::scope(|scope| {
            let walked = (!(places.is_remote)(&home)).then(|| scope.spawn(|| walk.run()));
            let found = worked_in(places, &home, until, over);
            // Those from before are still there until this knows better.
            if self.0.finder.state.lock().at.is_none() {
                tell(&found);
            }
            (found, walked.and_then(|walked| walked.join().ok()).unwrap_or_default())
        });
        for top in walked.repositories {
            found.entry(top).or_default();
        }
        for (top, used) in &mut found {
            if !is_guarded(&home, top) {
                *used = (*used).max(touched(top));
            }
        }
        tracing::debug!(
            folders = walked.folders,
            cut = walked.cut,
            found = found.len(),
            took = ?began.elapsed(),
            "looked for repositories"
        );
        if !over() {
            tell(&found);
        }
    }
}

/// Repositories in which agents worked, and when they last did.
fn worked_in(
    places: &Places,
    home: &Path,
    until: Instant,
    over: &(dyn Fn() -> bool + Sync),
) -> FxHashMap<PathBuf, Option<i64>> {
    let mut found: FxHashMap<PathBuf, Option<i64>> = FxHashMap::default();
    // What agents try out there is nobody's project.
    let temporary = std::env::temp_dir();
    let tries = !home.starts_with(&temporary);
    for seen in history::read(&places.histories, over) {
        if over() || Instant::now() >= until {
            break;
        }
        if (places.is_remote)(&seen.path) || (tries && seen.path.starts_with(&temporary)) {
            continue;
        }
        let top = if is_guarded(home, &seen.path) {
            // The word of the agent has to do: looking would ask the person.
            seen.in_git.then(|| seen.path.clone())
        } else {
            repository_of(&seen.path)
        };
        if let Some(top) = top.filter(|top| *top != home && !is_put_away(home, top)) {
            let known = found.entry(top).or_default();
            *known = (*known).max(seen.at);
        }
    }
    found
}

/// In a folder that a walk would not open. Copies that tools and agents make
/// for themselves are in such places.
fn is_put_away(home: &Path, top: &Path) -> bool {
    let (inside, folders) = match top.strip_prefix(home) {
        Ok(rest) => (true, rest),
        Err(_) => (false, top),
    };
    folders.components().filter_map(|part| part.as_os_str().to_str()).any(|name| {
        let known = || walk::SKIPPED.iter().any(|other| name.eq_ignore_ascii_case(other));
        name.len() > 2 && name.starts_with('.') || inside && known()
    })
}

/// Tells the thread that nobody waits for it any more.
struct Left(Arc<AtomicBool>);
impl Drop for Left {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

struct End(Work);
impl Drop for End {
    fn drop(&mut self) {
        let finder = &self.0.0.finder;
        {
            let mut state = finder.state.lock();
            (state.searching, state.at) = (false, Some(Instant::now()));
        }
        finder.ended.send_modify(|count| *count += 1);
    }
}

/// Repositories of projects that are not archived, the last used first. One that
/// is in several projects is listed for each.
fn linked(db: &Connection, project: Option<ProjectId>) -> Outcome<Vec<FoundRepository>> {
    let mut select = db.prepare_cached(
        "SELECT r.id, r.project_id, r.name, r.path, r.common_dir, max(r.created_at,
           coalesce((SELECT max(t.updated_at) FROM task t WHERE t.repo_id = r.id), 0),
           coalesce((SELECT max(s.updated_at) FROM task t CROSS JOIN session s ON s.task_id = t.id
                     WHERE t.repo_id = r.id), 0)) AS used
         FROM repo r JOIN project p ON p.id = r.project_id
         WHERE p.archived_at IS NULL AND (?1 IS NULL OR p.id = ?1) ORDER BY used DESC, r.id DESC",
    )?;
    let rows = select.query_map([project.map(ProjectId::get)], |row| {
        Ok(FoundRepository {
            repo_id: Some(RepoId::from_row(row.get(0)?)),
            project_id: Some(ProjectId::from_row(row.get(1)?)),
            name: row.get(2)?,
            path: row.get(3)?,
            common_dir: row.get(4)?,
            used_at: Some(Millis(row.get(5)?)),
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Each repository once, the last used first.
fn merge(linked: Vec<FoundRepository>, found: &[Found]) -> Vec<FoundRepository> {
    let found = found.iter().filter_map(|found| {
        let path = found.top.to_str()?.to_owned();
        let common_dir = found.top.join(".git").to_str()?.to_owned();
        let name = found.top.file_name()?.to_str()?.to_owned();
        let used_at = found.used.map(Millis);
        Some(FoundRepository { path, name, repo_id: None, project_id: None, used_at, common_dir })
    });
    let mut all: FxHashMap<String, FoundRepository> = FxHashMap::default();
    for one in linked.into_iter().chain(found) {
        let used = one.used_at;
        let known = all.entry(one.common_dir.clone()).or_insert(one);
        known.used_at = known.used_at.max(used);
    }
    let mut all: Vec<_> = all.into_values().collect();
    all.sort_by(|a, b| {
        b.used_at
            .cmp(&a.used_at)
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.path.cmp(&b.path))
    });
    all.truncate(MOST);
    all
}
