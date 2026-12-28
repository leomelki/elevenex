//! Telling what a turn wrote from what its Git commands brought in.
//!
//! An agent that rebases, merges, pulls or switches branches ends up with
//! files somebody else changed. Comparing the checkout before and after the
//! turn would show all of that as the agent's work. So the state before the
//! turn is carried through each such step: what the turn then differs from is
//! the checkout as it would be if the agent had only moved it.
//!
//! The steps are in the worktree's reflog. Commits, amends, cherry-picks and
//! reverts are the agent's own work and move nothing.

use crate::tree::{Difference, differences, entries, of_commit};
use base::Result;
use git::{Entry, HeadMove, Oid, RepoPath, Repository};
use rustc_hash::FxHashMap;

/// Files that would be different had the agent changed nothing, and how.
pub type Moved = FxHashMap<RepoPath, Option<Entry>>;

pub struct Carry<'a> {
    repository: &'a Repository,
    /// Tree of the checkout before the turn.
    before: Oid,
    /// Tree of the checkout after it.
    after: Oid,
    /// The commit that stands for the branch without the turn's own commits.
    own: Oid,
    moved: Moved,
    /// The state at every commit HEAD was on, for coming back to it.
    seen: FxHashMap<Oid, (Oid, Moved)>,
    /// A merge that began before the turn. Its files are in `before`.
    merging: bool,
    /// Files changed both here and by what came in. What of them is whose
    /// cannot be told.
    mixed: bool,
}

/// How many commits of a branch are matched with their rebased versions.
const REPLAYED: usize = 500;

/// A rebase that has started and not ended.
struct Rebase {
    onto: Oid,
    /// Commits made in it, with their subjects.
    picks: Vec<(Oid, String)>,
}

impl<'a> Carry<'a> {
    pub fn new(
        repository: &'a Repository,
        (before, after): (Oid, Oid),
        head: Oid,
        merging: bool,
    ) -> Self {
        let seen = FxHashMap::from_iter([(head, (head, Moved::default()))]);
        let moved = Moved::default();
        Self { repository, before, after, own: head, moved, seen, merging, mixed: false }
    }

    pub fn finish(self) -> (Moved, bool) {
        (self.moved, self.mixed)
    }

    pub async fn follow(&mut self, moves: &[HeadMove]) -> Result<()> {
        let mut rebase: Option<Rebase> = None;
        for step in moves {
            let Some(from) = step.from else { continue };
            let to = step.to;
            // `rebase (pick): subject`, `pull --rebase origin main (start): …`
            let what = step.action.split(": ").next().unwrap_or_default();
            let stage = what.rsplit_once('(').and_then(|(_, stage)| stage.strip_suffix(')'));
            let rebasing = what.starts_with("rebase") || what.starts_with("pull");
            match stage.filter(|_| rebasing) {
                Some("start") => rebase = Some(Rebase { onto: to, picks: Vec::new() }),
                Some("finish") => {
                    if let Some(done) = rebase.take() {
                        self.rebased(&done).await?;
                    }
                }
                Some("abort") => {
                    rebase = None;
                    self.come_back(to);
                }
                stage => match &mut rebase {
                    // A pick, or a commit made by hand while it was stopped.
                    Some(rebase) => {
                        let commit = self.repository.commit(to).await?;
                        rebase.picks.extend(commit.map(|commit| (to, commit.subject)));
                    }
                    None if from == to => {}
                    // Of a rebase that began before the turn: Git replays what
                    // was committed long ago. A conflict that was resolved
                    // comes as `continue`, and is the turn's own work.
                    None if stage.is_some() => {
                        if stage != Some("continue") {
                            self.merged(from, to, Some(to)).await?;
                        }
                    }
                    None => self.step(what, from, to).await?,
                },
            }
            if rebase.is_none() {
                self.seen.insert(to, (self.own, self.moved.clone()));
            }
        }
        match rebase {
            Some(rebase) => self.stopped(&rebase).await,
            None => Ok(()),
        }
    }

    async fn step(&mut self, what: &str, from: Oid, to: Oid) -> Result<()> {
        if what.starts_with("checkout") {
            if !self.come_back(to) {
                self.switched(from, to).await?;
            }
            return Ok(());
        }
        let commit = self.repository.commit(to).await?;
        let parents = commit.map(|commit| commit.parents).unwrap_or_default();
        let by_hand = what.starts_with("commit");
        if parents.len() > 1 && parents[0] == from {
            if by_hand && std::mem::take(&mut self.merging) {
                self.own = to;
                return Ok(());
            }
            for theirs in &parents[1..] {
                self.merged(from, *theirs, (!by_hand).then_some(to)).await?;
            }
            self.own = to;
            return Ok(());
        }
        if what.starts_with("merge") || what.starts_with("pull") {
            self.merged(from, to, Some(to)).await?;
            self.own = to;
            return Ok(());
        }
        // One commit further, or the same one written anew.
        let own_work = ["commit", "cherry-pick", "revert", "am"];
        if parents.first() == Some(&from) || own_work.iter().any(|name| what.starts_with(name)) {
            return Ok(());
        }
        // A reset, or a move Git has no name for.
        if self.come_back(to) || self.repository.merge_base(from, to).await? == Some(to) {
            return Ok(());
        }
        self.reset(from, to).await
    }

    /// Another branch: its files are there now, except for uncommitted ones,
    /// which Git only carries along where the branches agree.
    async fn switched(&mut self, from: Oid, to: Oid) -> Result<()> {
        for change in self.between(from, to).await? {
            self.moved.insert(change.path, change.new);
        }
        self.own = to;
        Ok(())
    }

    /// The reflog does not say whether the files moved as well (`--hard`). The
    /// files do.
    async fn reset(&mut self, from: Oid, to: Oid) -> Result<()> {
        let changes = self.between(from, to).await?;
        let now = entries(self.repository, self.after, &paths(&changes)).await?;
        for (change, now) in changes.into_iter().zip(now) {
            if now == change.new {
                self.moved.insert(change.path, change.new);
            }
        }
        self.own = to;
        Ok(())
    }

    async fn rebased(&mut self, rebase: &Rebase) -> Result<()> {
        let (own, onto) = (self.own, rebase.onto);
        let base = self.repository.merge_base(own, onto).await?;
        let mut result = Some(onto);
        if base != Some(own) {
            let replayed = self.repository.log(own, REPLAYED).await?;
            let replayed: Vec<_> =
                replayed.into_iter().take_while(|commit| Some(commit.id) != base).collect();
            let mut picks = rebase.picks.iter();
            // Oldest first, as Git replays them. Their messages stay the same.
            for commit in replayed.iter().rev() {
                result = picks.find(|(_, subject)| *subject == commit.subject).map(|pick| pick.0);
                if result.is_none() {
                    // Dropped, squashed or reworded: no commit has all of it.
                    break;
                }
            }
        }
        self.merged(own, onto, result).await?;
        self.own = result.unwrap_or(onto);
        Ok(())
    }

    /// The rebase waits at a conflict. Commits it has not replayed yet are
    /// missing from the files, which nobody removed.
    async fn stopped(&mut self, rebase: &Rebase) -> Result<()> {
        let (own, onto) = (self.own, rebase.onto);
        self.merged(own, onto, None).await?;
        let Some(base) = self.repository.merge_base(own, onto).await? else { return Ok(()) };
        let waiting = paths(&self.between(base, own).await?);
        let onto = of_commit(self.repository, onto).await?;
        let theirs = entries(self.repository, onto, &waiting).await?;
        let now = entries(self.repository, self.after, &waiting).await?;
        let untouched = theirs.into_iter().zip(now).map(|(theirs, now)| (theirs == now, now));
        for (path, (same, now)) in waiting.into_iter().zip(untouched) {
            if same {
                self.moved.insert(path, now);
            }
        }
        Ok(())
    }

    /// `theirs` was combined with `ours`. `result` has both and nothing the
    /// turn wrote; `None` if there is no such commit.
    pub async fn merged(&mut self, ours: Oid, theirs: Oid, result: Option<Oid>) -> Result<()> {
        let base = self.repository.merge_base(ours, theirs).await?;
        let changes = match base {
            Some(base) => self.between(base, theirs).await?,
            None => {
                let theirs = of_commit(self.repository, theirs).await?;
                differences(self.repository, self.repository.empty_tree(), theirs).await?
            }
        };
        let current = self.current(&paths(&changes)).await?;
        let mut both = Vec::new();
        for (change, current) in changes.into_iter().zip(current) {
            if current == change.old {
                self.moved.insert(change.path, change.new);
            } else if current != change.new {
                both.push((change, current));
            }
        }
        if both.is_empty() {
            return Ok(());
        }
        let paths: Vec<RepoPath> = both.iter().map(|(change, _)| change.path.clone()).collect();
        let at = async |tree| entries(self.repository, tree, &paths).await;
        let now = at(self.after).await?;
        let combined = match result {
            Some(result) => {
                let ours = at(of_commit(self.repository, ours).await?).await?;
                let result = at(of_commit(self.repository, result).await?).await?;
                ours.into_iter().zip(result).map(Some).collect()
            }
            None => vec![None; paths.len()],
        };
        for (((change, current), now), combined) in both.into_iter().zip(now).zip(combined) {
            match combined {
                Some((ours, result)) if current == ours => {
                    self.moved.insert(change.path, result);
                }
                // Exactly as it came in, so nothing in it is from the turn.
                _ if now == change.new => {
                    self.moved.insert(change.path, now);
                }
                _ => self.mixed = true,
            }
        }
        Ok(())
    }

    fn come_back(&mut self, to: Oid) -> bool {
        let Some((own, moved)) = self.seen.get(&to).cloned() else { return false };
        (self.own, self.moved) = (own, moved);
        true
    }

    async fn between(&self, from: Oid, to: Oid) -> Result<Vec<Difference>> {
        let from = of_commit(self.repository, from).await?;
        differences(self.repository, from, of_commit(self.repository, to).await?).await
    }

    /// The files as they would be now.
    async fn current(&self, paths: &[RepoPath]) -> Result<Vec<Option<Entry>>> {
        let before = entries(self.repository, self.before, paths).await?;
        let now = |(path, before)| self.moved.get(path).copied().unwrap_or(before);
        Ok(paths.iter().zip(before).map(now).collect())
    }
}

fn paths(changes: &[Difference]) -> Vec<RepoPath> {
    changes.iter().map(|change| change.path.clone()).collect()
}
