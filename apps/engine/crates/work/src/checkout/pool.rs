//! The rows behind the pool: which checkouts are ours, and who has what.

use crate::{Work, task::State};
use base::{Error, Millis, RepoId, Result, TaskId, WorktreeId};
use git::Oid;
use rustc_hash::FxHashMap;
use serde::Serialize;
use std::{path::PathBuf, time::Duration};
use store::{Connection, OptionalExtension, Outcome, Transaction, params};

/// One checkout the engine created.
#[derive(Clone, Debug)]
pub(crate) struct Slot {
    pub id: WorktreeId,
    pub path: PathBuf,
    pub building: bool,
    /// Where its last task left it.
    pub rest: Option<Oid>,
    /// When a task last got it or gave it back.
    pub used_at: Millis,
}

/// The task that has something another one wants.
#[derive(Clone, Debug)]
pub(crate) struct Holder {
    pub id: TaskId,
    pub name: String,
    pub finished: bool,
}

const SLOT: &str = "w.id, w.path, w.building, w.rest_commit, w.used_at";

fn read_slot(row: &store::Row<'_>) -> store::rusqlite::Result<Slot> {
    Ok(Slot {
        id: WorktreeId::from_row(row.get(0)?),
        path: PathBuf::from(row.get::<_, String>(1)?),
        building: row.get(2)?,
        rest: row.get::<_, Option<String>>(3)?.and_then(|id| id.parse().ok()),
        used_at: Millis(row.get(4)?),
    })
}

pub(crate) fn slot(db: &Connection, id: WorktreeId) -> Outcome<Slot> {
    let sql = format!("SELECT {SLOT} FROM worktree w WHERE w.id = ?1");
    Ok(db.prepare_cached(&sql)?.query_row([id.get()], read_slot)?)
}

pub(crate) fn slot_at(db: &Connection, path: &str) -> Outcome<Option<Slot>> {
    let sql = format!("SELECT {SLOT} FROM worktree w WHERE w.path = ?1");
    Ok(db.prepare_cached(&sql)?.query_row([path], read_slot).optional()?)
}

/// Checkouts no task has, the last used first.
pub(super) fn unowned(db: &Connection, common_dir: &str) -> Outcome<Vec<Slot>> {
    let mut select = db.prepare_cached(&format!(
        "SELECT {SLOT} FROM worktree w WHERE w.common_dir = ?1
           AND NOT EXISTS (SELECT 1 FROM task t WHERE t.worktree_id = w.id)
         ORDER BY w.used_at DESC, w.id"
    ))?;
    Ok(select.query_map([common_dir], read_slot)?.collect::<Result<_, _>>()?)
}

pub(crate) fn count(db: &Connection, common_dir: &str) -> Outcome<usize> {
    let sql = "SELECT count(*) FROM worktree WHERE common_dir = ?1";
    let count: u32 = db.prepare_cached(sql)?.query_row([common_dir], |row| row.get(0))?;
    Ok(count as usize)
}

/// Whether anything of ours is or will be at a path.
pub(super) fn is_known(db: &Connection, path: &str) -> Outcome<bool> {
    let sql = "SELECT EXISTS (SELECT 1 FROM worktree WHERE path = ?1)
                   OR EXISTS (SELECT 1 FROM task WHERE external = 1 AND path = ?1)";
    Ok(db.prepare_cached(sql)?.query_row([path], |row| row.get(0))?)
}

/// The task whose checkout is at a path, also a closed one that kept it.
pub(crate) fn owner(db: &Connection, path: &str) -> Outcome<Option<Holder>> {
    let found = db
        .prepare_cached(
            "SELECT t.id, t.name, t.finished_at IS NOT NULL FROM task t
             LEFT JOIN worktree w ON w.id = t.worktree_id
             WHERE w.path = ?1 OR (t.external = 1 AND t.path = ?1)",
        )?
        .query_row([path], read_holder)
        .optional()?;
    Ok(found)
}

fn read_holder(row: &store::Row<'_>) -> store::rusqlite::Result<Holder> {
    Ok(Holder { id: TaskId::from_row(row.get(0)?), name: row.get(1)?, finished: row.get(2)? })
}

/// Every branch open tasks have or are about to have. The index is named so that
/// thousands of closed tasks do not count.
pub(crate) fn claimed(db: &Connection, common_dir: &str) -> Outcome<Vec<String>> {
    let mut select = db.prepare_cached(
        "SELECT t.branch FROM repo r JOIN task t INDEXED BY task_branch ON t.repo_id = r.id
         WHERE r.common_dir = ?1 AND t.finished_at IS NULL AND t.branch <> ''",
    )?;
    Ok(select.query_map([common_dir], |row| row.get(0))?.collect::<Result<_, _>>()?)
}

/// The open task that says it has a branch. Repositories linked to several
/// projects share their branches, so the row's own index does not cover this.
pub(crate) fn claimant(
    db: &Connection,
    common_dir: &str,
    branch: &str,
    besides: Option<TaskId>,
) -> Outcome<Option<Holder>> {
    let found = db
        .prepare_cached(
            "SELECT t.id, t.name, 0 FROM repo r JOIN task t INDEXED BY task_branch ON t.repo_id = r.id
             WHERE r.common_dir = ?1 AND t.branch = ?2 AND t.branch <> '' AND t.finished_at IS NULL
               AND t.id IS NOT ?3",
        )?
        .query_row(params![common_dir, branch, besides.map(TaskId::get)], read_holder)
        .optional()?;
    Ok(found)
}

/// Give a branch to a task unless another one really has it. `real` tells what
/// is checked out where: a task keeps its folder, not its branch, so one that
/// has moved on to another branch gives up the old one here.
pub(crate) fn claim(
    db: &Transaction<'_>,
    id: TaskId,
    common_dir: &str,
    branch: &str,
    real: &FxHashMap<String, Option<String>>,
) -> Outcome<Option<Holder>> {
    if let Some(holder) = claimant(db, common_dir, branch, Some(id))? {
        let place: Option<String> = db.query_row(
            "SELECT path FROM task WHERE id = ?1 AND (worktree_id IS NOT NULL OR external = 1)
             UNION ALL SELECT NULL",
            [holder.id.get()],
            |row| row.get(0),
        )?;
        let now = place.and_then(|path| real.get(&path));
        match now {
            Some(now) if now.as_deref() != Some(branch) => {
                let now = now.as_deref().unwrap_or_default();
                let free = claimant(db, common_dir, now, Some(holder.id))?.is_none();
                set_branch(db, holder.id, if free { now } else { "" })?;
            }
            _ => return Ok(Some(holder)),
        }
    }
    set_branch(db, id, branch)?;
    Ok(None)
}

/// A checkout was seen on a branch. Git lets only one have it, so any other
/// task that claims it has not got it.
pub(crate) fn note_branch(
    db: &Transaction<'_>,
    id: TaskId,
    common_dir: &str,
    branch: Option<&str>,
) -> Outcome<()> {
    if let Some(branch) = branch {
        while let Some(other) = claimant(db, common_dir, branch, Some(id))? {
            set_branch(db, other.id, "")?;
        }
    }
    set_branch(db, id, branch.unwrap_or_default())
}

fn set_branch(db: &Transaction<'_>, id: TaskId, branch: &str) -> Outcome<()> {
    db.prepare_cached("UPDATE task SET branch = ?2 WHERE id = ?1")?
        .execute(params![id.get(), branch])?;
    Ok(())
}

/// The checkouts of one repository, for a person deciding what to keep.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pooled {
    pub limit: Option<usize>,
    pub entries: Vec<PoolEntry>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolEntry {
    pub id: WorktreeId,
    pub path: PathBuf,
    pub state: PoolState,
    /// The task that has it, also a closed one that kept its files.
    pub task_id: Option<TaskId>,
    pub task_name: Option<String>,
    pub used_at: Millis,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PoolState {
    /// The next task may get it, unless it turns out to have been edited.
    Free,
    InUse,
    /// A closed task's files are still in it.
    Kept,
    /// No task has it, but it is not as the last one left it.
    Used,
    Missing,
}

impl Work {
    /// A repository's checkouts. Reads no files in them.
    pub async fn pool(&self, repo: RepoId) -> Result<Pooled> {
        let repository = self.repository_of(repo).await?;
        let common = crate::task::path_text(repository.common_dir())?;
        let read = self.0.store.read(move |db| {
            let mut select = db.prepare_cached(&format!(
                "SELECT {SLOT}, t.id, t.name, t.state FROM worktree w
                 LEFT JOIN task t ON t.worktree_id = w.id WHERE w.common_dir = ?1 ORDER BY w.id"
            ))?;
            let rows = select.query_map([common], |row| {
                let task: Option<i64> = row.get(5)?;
                let state: Option<String> = row.get(7)?;
                let entry = PoolEntry {
                    id: WorktreeId::from_row(row.get(0)?),
                    path: PathBuf::from(row.get::<_, String>(1)?),
                    state: match state.as_deref().and_then(State::parse) {
                        None => PoolState::Free,
                        Some(State::Finished) => PoolState::Kept,
                        Some(_) => PoolState::InUse,
                    },
                    task_id: task.map(TaskId::from_row),
                    task_name: row.get(6)?,
                    used_at: Millis(row.get(4)?),
                };
                Ok((entry, read_slot(row)?.rest))
            })?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        });
        let (rows, listed) = (read.await?, repository.worktrees().await?);
        let registered: FxHashMap<_, _> = listed.iter().map(|entry| (&entry.root, entry)).collect();
        let entries = rows.into_iter().map(|(mut entry, rest)| {
            let real = registered.get(&entry.path).copied();
            let at_rest = |real: &&git::Registered| {
                real.head.branch.is_none() && real.head.commit == rest && real.locked.is_none()
            };
            entry.state = match real {
                Some(real) if real.missing => PoolState::Missing,
                None => PoolState::Missing,
                Some(_) if entry.state != PoolState::Free => entry.state,
                real => match real.filter(at_rest) {
                    Some(_) => PoolState::Free,
                    None => PoolState::Used,
                },
            };
            entry
        });
        Ok(Pooled { limit: self.0.limits.checkouts, entries: entries.collect() })
    }

    /// Delete a checkout no task has, to get its disk space back. Refuses if
    /// there is anything in it that was not committed.
    pub async fn remove_checkout(&self, repo: RepoId, id: WorktreeId) -> Result<()> {
        let work = self.clone();
        self.detached(async move {
            let repository = work.repository_of(repo).await?;
            let turn =
                repository.exclusive("removing a workspace", Duration::from_secs(30)).await?;
            let common = crate::task::path_text(repository.common_dir())?;
            let of = common.clone();
            let free = work.0.store.read(move |db| unowned(db, &of)).await?;
            let slot = free.into_iter().find(|slot| slot.id == id).ok_or_else(|| {
                Error::conflict("A task is using that workspace, or it is already gone.")
                    .code("workspace-in-use")
            })?;
            match work.find_checkout(&slot.path, &common).await {
                super::Found::Ours(worktree) => {
                    // Commits somebody made there without a branch stay findable.
                    let head = worktree.head().await?;
                    if let (None, Some(commit)) = (head.branch, head.commit)
                        && Some(commit) != slot.rest
                    {
                        repository.pin(&format!("workspaces/{id}"), commit).await?;
                    }
                    repository.remove_worktree(&turn, &worktree, false).await?;
                }
                super::Found::Missing => {
                    repository.forget_missing(&turn, &slot.path).await?;
                }
                super::Found::Changed => {}
                super::Found::Unclear(error) => return Err(error),
            }
            work.drop_slot(slot.id).await
        })
        .await
    }
}
