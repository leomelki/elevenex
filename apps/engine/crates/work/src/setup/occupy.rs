//! Finding a checkout for a task and putting it on the right thing.

use super::{
    Halt, Plan, Start,
    plan::{How, diverged},
    start::HEADS,
};
use crate::{
    Work,
    checkout::{
        Found,
        pool::{self, Holder, Slot},
    },
    task::{Issue, Row, path_text},
};
use base::{Error, Millis, Result};
use git::{Combine, Exclusive, Registered, Repository, Target};
use std::path::{Path, PathBuf};
use store::params;

/// How many free checkouts to try before making a new one.
const TRIES: usize = 4;

/// One go at putting a task into a checkout, while it has the repository's
/// turn. The row says what is about to happen before it does.
pub(super) struct Attempt<'a> {
    work: &'a Work,
    row: Row,
    plan: Plan,
    repository: &'a Repository,
    turn: Exclusive,
    listed: Vec<Registered>,
}

impl<'a> Attempt<'a> {
    pub async fn new(
        work: &'a Work,
        row: Row,
        plan: Plan,
        repository: &'a Repository,
        turn: Exclusive,
    ) -> Result<Self> {
        let listed = repository.worktrees().await?;
        Ok(Self { work, row, plan, repository, turn, listed })
    }

    pub async fn run(mut self) -> Result<(), Halt> {
        if let Some(path) = self.finish_earlier().await? {
            return self.arrive(&path, false).await;
        }
        if !matches!(self.plan.how, How::New | How::Detached)
            && let Some(path) = self.use_holder().await?
        {
            return self.arrive(&path, true).await;
        }
        self.claim().await?;
        // A pooled checkout can still hold ignored files, such as credentials
        // or a previous owner's local settings. Never inherit these in Inbox.
        let reused = if self.row.setup.managed { None } else { self.reuse().await? };
        let path = match reused {
            Some(path) => path,
            None => self.build().await?,
        };
        self.arrive(&path, false).await
    }

    fn registered(&self, path: &Path) -> Option<&Registered> {
        self.listed.iter().find(|entry| entry.root == path)
    }

    /// What an interrupted attempt left: the finished checkout, or a mess that
    /// is cleaned up or left alone, whichever cannot lose anything.
    async fn finish_earlier(&mut self) -> Result<Option<PathBuf>, Halt> {
        let Some(id) = self.row.worktree else { return Ok(None) };
        let store = &self.work.0.store;
        let slot = store.read(move |db| pool::slot(db, id)).await?;
        let arrived = self.registered(&slot.path).is_some_and(|entry| {
            let on_branch = entry.head.branch == self.plan.branch;
            let on_commit =
                self.plan.branch.is_some() || entry.head.commit == Some(self.plan.commit);
            on_branch && on_commit && !entry.missing && entry.locked.is_none()
        });
        if self.row.setup.managed {
            // A crash mid-checkout leaves an uncertain writer. Do not repair
            // it with a pooled switch, or run status in another repository.
            if arrived
                && let Some(entry) = self.registered(&slot.path)
                && entry.head.commit == Some(self.plan.commit)
                && let Found::Ours(_) =
                    self.work.find_checkout(&slot.path, &self.row.common_dir).await
                && self.repository.at(entry).managed_snapshot().await?.status.is_clean()
            {
                return Ok(Some(slot.path));
            }
            return Err(Issue::Interrupted {
                path: path_text(&slot.path)?,
                commit: self.plan.commit.to_string(),
            }
            .into());
        }
        if arrived
            && let Found::Ours(worktree) =
                self.work.find_checkout(&slot.path, &self.row.common_dir).await
        {
            let status = worktree.status_including_submodules().await?;
            if status.is_clean() {
                return Ok(Some(slot.path));
            }
            // After a restart no timestamp distinguishes a restored file from
            // one Git failed to replace. Leave both the files and branch alone.
            return Err(Issue::Interrupted {
                path: path_text(&slot.path)?,
                commit: status.head.commit.unwrap_or(self.plan.commit).to_string(),
            }
            .into());
        } else {
            self.work.give_up(&slot, self.repository, &self.turn).await?;
        }
        self.listed = self.repository.worktrees().await?;
        Ok(None)
    }

    /// The branch exists, and something may have it checked out already.
    async fn use_holder(&mut self) -> Result<Option<PathBuf>, Halt> {
        let Some(branch) = self.plan.branch.clone() else { return Ok(None) };
        let held = self.listed.iter().find(|entry| entry.holds.as_ref() == Some(&branch));
        let Some(entry) = held.cloned() else { return Ok(None) };
        let path = path_text(&entry.root)?;
        let (id, at) = (self.row.id, path.clone());
        let read = self.work.0.store.read(move |db| {
            Ok((pool::owner(db, &at)?.filter(|owner| owner.id != id), pool::slot_at(db, &at)?))
        });
        let (owner, slot) = read.await?;
        if let Some(owner) = owner {
            return Err(in_use(branch, owner).into());
        }
        let unreachable =
            || Issue::Unreachable { branch: branch.clone(), path: path.clone(), commit: None };
        if entry.missing {
            // Ours can be forgotten. Anything else may be on a disk that is
            // not connected right now.
            let Some(slot) = slot.filter(|_| entry.locked.is_none()) else {
                return Err(unreachable().into());
            };
            self.work.give_up(&slot, self.repository, &self.turn).await?;
            self.listed = self.repository.worktrees().await?;
            return Ok(None);
        }
        let Found::Ours(worktree) =
            self.work.find_checkout(&entry.root, &self.row.common_dir).await
        else {
            return Err(unreachable().into());
        };
        // During a rebase HEAD is detached, but the branch is still in use here.
        let head = worktree.head().await?;
        if head.branch.as_ref() != Some(&branch) && worktree.operation().await?.is_none() {
            return Err(unreachable().into());
        }
        if self.row.setup.consent.external_path.as_ref() != Some(&path) {
            return Err(Issue::External { branch, path }.into());
        }
        self.claim().await?;
        Ok(Some(entry.root))
    }

    /// Make the branch this task's, so that no other task can take it before
    /// Git knows about it.
    async fn claim(&mut self) -> Result<(), Halt> {
        // Somebody may keep taking the names we make up, but not forever.
        for _ in 0..50 {
            let Some(branch) = self.plan.branch.clone() else {
                return Ok(());
            };
            if self.plan.how == How::New && !self.is_free(&branch).await? {
                self.other_name(&branch).await?;
                continue;
            }
            let (id, common) = (self.row.id, self.row.common_dir.clone());
            // What tasks have checked out now may not be what they claimed.
            let real = self
                .listed
                .iter()
                .filter_map(|entry| Some((path_text(&entry.root).ok()?, entry.holds.clone())));
            let real = real.collect();
            let wanted = branch.clone();
            let write =
                self.work.0.store.write(move |db| pool::claim(db, id, &common, &wanted, &real));
            match write.await? {
                None => return Ok(()),
                Some(_) if self.may_rename() => self.other_name(&branch).await?,
                Some(holder) => return Err(in_use(branch, holder).into()),
            }
        }
        Err(Error::conflict("No free branch name was found.").into())
    }

    async fn is_free(&self, branch: &str) -> Result<bool> {
        match self.repository.check_new_branch(branch).await {
            Ok(()) => Ok(true),
            Err(error) if error.has_code("branch-exists") => {
                // Made by an earlier attempt that did not get to use it.
                let tip = self.repository.find_ref(&format!("{HEADS}{branch}")).await?;
                Ok(tip.is_some_and(|tip| self.row.setup.has_made(tip)))
            }
            Err(error) => Err(error),
        }
    }

    fn may_rename(&self) -> bool {
        matches!(self.row.setup.start, Start::New { named: false, .. })
    }

    async fn other_name(&mut self, taken: &str) -> Result<(), Halt> {
        if !self.may_rename() {
            return Err(Issue::BranchExists { branch: taken.to_owned() }.into());
        }
        let common = self.row.common_dir.clone();
        let mut claimed = self.work.0.store.read(move |db| pool::claimed(db, &common)).await?;
        claimed.push(taken.to_owned());
        let name = self.repository.unique_branch(&self.row.name, &claimed).await?;
        if let Start::New { branch, .. } = &mut self.row.setup.start {
            branch.clone_from(&name);
        }
        self.plan.branch = Some(name);
        self.row.setup.made = None;
        Ok(())
    }

    async fn target(&self) -> Result<Target> {
        let Some(name) = self.plan.branch.clone() else {
            return Ok(Target::Commit(self.plan.commit));
        };
        // Never adopt a branch created between the reservation and checkout.
        if self.row.setup.managed && self.plan.how == How::New {
            return Ok(Target::NewBranch { name, start: self.plan.commit });
        }
        let exists = self.repository.find_ref(&format!("{HEADS}{name}")).await?.is_some();
        Ok(match &self.plan.how {
            _ if exists => Target::Branch(name),
            How::New => Target::NewBranch { name, start: self.plan.commit },
            How::Follow(remote) => Target::Tracking { name, remote: remote.clone() },
            _ => Target::Branch(name),
        })
    }

    /// Take a free checkout, first the one with the fewest files to rewrite.
    async fn reuse(&mut self) -> Result<Option<PathBuf>, Halt> {
        let free = self.work.free_slots(&self.row, self.repository, &self.turn, &self.listed);
        let free = free.await?;
        let free = nearest_first(self.repository, self.plan.commit, free).await;
        for mut slot in free.into_iter().take(TRIES) {
            let Found::Ours(worktree) =
                self.work.find_checkout(&slot.path, &self.row.common_dir).await
            else {
                continue;
            };
            if !self.reserve(&mut slot).await? {
                continue;
            }
            self.work.0.reach("reserved").await;
            let switched = worktree.switch(&self.turn, self.target().await?).await;
            self.work.0.reach("switched").await;
            match switched {
                Ok(_) => return Ok(Some(slot.path)),
                Err(error) => {
                    // Somebody edited it, or a program has a file open. Another
                    // one will do.
                    tracing::info!(?error, path = ?slot.path, "a free checkout was not usable");
                    self.work.give_up(&slot, self.repository, &self.turn).await?;
                }
            }
        }
        Ok(None)
    }

    /// Make a new checkout.
    async fn build(&mut self) -> Result<PathBuf, Halt> {
        let common = self.row.common_dir.clone();
        let count = self.work.0.store.read(move |db| pool::count(db, &common)).await?;
        let limit = self.work.0.limits.checkouts;
        if count >= limit && !self.row.setup.consent.over_limit {
            return Err(Issue::Limit { limit }.into());
        }
        self.listed = self.repository.worktrees().await?;
        let mut slot = self.work.new_slot(&self.row, self.repository, &self.listed).await?;
        if !self.reserve(&mut slot).await? {
            return Err(Halt::Over);
        }
        self.work.0.reach("reserved").await;
        let built = self.repository.add_worktree(&self.turn, &slot.path, self.target().await?);
        let built = Box::pin(built).await;
        self.work.0.reach("built").await;
        match built {
            Ok(_) => Ok(slot.path),
            Err(error) => {
                // Git has removed whatever it created.
                self.work.drop_slot(slot.id).await?;
                Err(error.into())
            }
        }
    }

    /// Record that this checkout is about to be changed for this task. False if
    /// another task got it first.
    async fn reserve(&mut self, slot: &mut Slot) -> Result<bool, Halt> {
        slot.used_at = Millis::now();
        if self.plan.how == How::New {
            self.row.setup.made = Some(self.plan.commit.to_string());
        }
        self.row.setup.plan = Some(self.plan.clone());
        let setup = serde_json::to_string(&self.row.setup).map_err(Error::from)?;
        let (id, slot, now) = (self.row.id, slot.id, slot.used_at.0);
        let write = self.work.0.store.write(move |db| {
            db.execute("UPDATE worktree SET used_at = ?2 WHERE id = ?1", params![slot.get(), now])?;
            Ok(db.execute(
                "UPDATE task SET worktree_id = ?2, path = NULL, setup = ?3
                 WHERE id = ?1 AND state = 'preparing'",
                params![id.get(), slot.get(), setup],
            )?)
        });
        match write.await {
            Ok(0) => Err(Halt::Over),
            Ok(_) => Ok(true),
            Err(error) if error.has_code("duplicate") => Ok(false),
            Err(error) => Err(error.into()),
        }
    }

    /// The files are in place. From here on what is in the checkout is the task's.
    async fn arrive(&mut self, path: &Path, external: bool) -> Result<(), Halt> {
        if let How::CatchUp(remote) = self.plan.how.clone()
            && !external
            && let Err(halt) = self.catch_up(path, &remote).await
        {
            if let Some(id) = self.row.worktree {
                let slot = self.work.0.store.read(move |db| pool::slot(db, id)).await?;
                self.work.give_up(&slot, self.repository, &self.turn).await?;
            }
            return Err(halt);
        }
        let (id, text) = (self.row.id, path_text(path)?);
        let branch = self.plan.branch.clone().unwrap_or_default();
        let start = self.plan.commit.to_string();
        let write = self.work.0.store.write(move |db| {
            db.execute(
                "UPDATE worktree SET building = 0, rest_commit = NULL, used_at = ?2
                 WHERE id = (SELECT worktree_id FROM task WHERE id = ?1)",
                params![id.get(), Millis::now().0],
            )?;
            Ok(db.execute(
                "UPDATE task SET path = ?2, branch = ?3, external = ?4, step = 'sessions',
                        start_commit = coalesce(start_commit, ?5), updated_at = ?6
                 WHERE id = ?1 AND state = 'preparing'",
                params![id.get(), text, branch, external, start, Millis::now().0],
            )?)
        });
        match write.await {
            Ok(0) => Err(Halt::Over),
            Ok(_) => {
                self.work.0.announce(id);
                Ok(())
            }
            Err(error) if error.has_code("duplicate") => {
                Err(Error::conflict("Another task is using that folder.").into())
            }
            Err(error) => Err(error.into()),
        }
    }

    /// Bring a local branch without commits of its own to where its remote is.
    async fn catch_up(&self, path: &Path, remote: &str) -> Result<(), Halt> {
        let worktree = self.work.0.git.worktree(path).await?;
        let status = worktree.status().await?;
        let follows = status.upstream.as_ref().and_then(|upstream| upstream.full.as_deref());
        let behind = || diverged(self.plan.branch.as_deref().unwrap_or_default(), remote);
        if follows != Some(remote) {
            return Err(behind().into());
        }
        match worktree.integrate(&self.turn, Combine::Merge).await {
            Ok(_) => Ok(()),
            Err(error) => {
                tracing::warn!(?error, "a branch could not be brought up to date");
                Err(behind().into())
            }
        }
    }
}

fn in_use(branch: String, holder: Holder) -> Issue {
    Issue::BranchInUse { branch, task: holder.name, closed: holder.finished }
}

/// By the number of files a switch would rewrite, and recently used ones first
/// among equals. Comparing trees is cheap next to writing the files.
async fn nearest_first(repository: &Repository, target: git::Oid, free: Vec<Slot>) -> Vec<Slot> {
    let mut commits: Vec<_> = free.iter().filter_map(|slot| slot.rest).collect();
    commits.dedup();
    if commits.len() < 2 || commits.contains(&target) {
        let mut free = free;
        free.sort_by_key(|slot| slot.rest != Some(target));
        return free;
    }
    commits.truncate(6);
    let compared = commits.iter().map(|commit| async {
        let files = repository.compare(*commit, target).await;
        (*commit, files.map_or(usize::MAX, |found| found.total))
    });
    let distances = futures_util::future::join_all(compared).await;
    let distance = |slot: &Slot| {
        let known = distances.iter().find(|(commit, _)| Some(*commit) == slot.rest);
        known.map_or(usize::MAX, |(_, files)| *files)
    };
    let mut free = free;
    free.sort_by_key(distance);
    free
}
