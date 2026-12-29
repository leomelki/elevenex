//! Bringing the followed branch's commits into the current one.

use crate::{Exclusive, Head, Oid, Operation, Status, Worktree, call::Ended};
use base::{Error, Result};
use serde::Serialize;
use std::{sync::Arc, time::Duration};
use tokio_util::sync::CancellationToken;

/// How to combine two histories that both have new commits.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Combine {
    /// As `git pull` would: `branch.<name>.rebase`, `pull.rebase`, `pull.ff`.
    #[default]
    AsConfigured,
    Merge,
    Rebase,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Outcome {
    AlreadyUpToDate,
    FastForwarded,
    Merged,
    Rebased,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Synced {
    pub outcome: Outcome,
    pub before: Oid,
    pub after: Oid,
    /// Git set uncommitted changes aside (`autoStash`) and could not put them
    /// back without a conflict. They are safe in the newest stash.
    pub changes_in_stash: bool,
}

const LONGEST: Duration = Duration::from_secs(30 * 60);

impl Worktree {
    /// Integrate one reviewed, immutable tip into a dedicated task branch.
    /// No implicit fetch, push, autostash, destructive reset or branch deletion.
    pub async fn combine_candidate(
        &self,
        turn: &Exclusive,
        branch: &str,
        expected: Oid,
        candidate: Oid,
    ) -> Result<Oid> {
        self.repo().turn.check(turn)?;
        let status = self.status().await?;
        if !status.is_clean()
            || status.operation.is_some()
            || status.head.branch.as_deref() != Some(branch)
            || status.head.commit != Some(expected)
        {
            return Err(Error::conflict(
                "The lead checkout changed. Review the current branch and changes first.",
            )
            .code("candidate-moved"));
        }
        let name = candidate.to_string();
        let call = self
            .change(["-c", "merge.autoStash=false", "merge", "--no-edit", &name], LONGEST)
            .await?;
        let (tree, turn) = (self.clone(), turn.clone());
        self.repo()
            .host
            .finish(move |cancel: CancellationToken| async move {
                let _turn = turn;
                let (ended, _) = call.settle(&cancel).await?;
                if ended.stopped.is_some() || !ended.exit.success() {
                    return Err(tree.put_back(&ended, &status, &name).await);
                }
                tree.head()
                    .await?
                    .commit
                    .ok_or_else(|| Error::conflict("The merge has no confirmed tip."))
            })
            .await
    }

    /// Combine the current branch with the last fetched state of the branch it
    /// follows. Call [`Worktree::fetch_upstream`] first, before taking the turn.
    ///
    /// After a conflict everything is put back and the error `sync-conflict`
    /// names the files. Only if that fails too, with `sync-unfinished`, is the
    /// checkout left in the middle of a merge or rebase.
    pub async fn integrate(&self, turn: &Exclusive, combine: Combine) -> Result<Synced> {
        self.repo().turn.check(turn)?;
        let status = self.status().await?;
        if let Some(operation) = status.operation {
            return Err(Error::conflict(format!("A {} is still in progress.", operation.name()))
                .code("operation-in-progress"));
        }
        let detached =
            || Error::conflict("The worktree is not on a branch with commits.").code("detached");
        let branch = status.head.branch.clone().ok_or_else(detached)?;
        let before = status.head.commit.ok_or_else(detached)?;
        let upstream = status.upstream.as_ref();
        let (Some(name), Some(divergence)) =
            (upstream.map(|u| u.name.clone()), upstream.and_then(|u| u.divergence))
        else {
            return Err(
                Error::conflict("The branch does not follow a remote branch.").code("no-upstream")
            );
        };
        let (args, outcome) = if divergence.behind == 0 {
            let outcome = Outcome::AlreadyUpToDate;
            return Ok(Synced { outcome, before, after: before, changes_in_stash: false });
        } else if divergence.ahead == 0 {
            (vec!["merge", "--ff-only", "--no-edit", &name], Outcome::FastForwarded)
        } else {
            match self.combination(&branch, &name, combine).await? {
                Combination::Merge => (vec!["merge", "--no-edit", &name], Outcome::Merged),
                Combination::Rebase => (vec!["rebase", "--fork-point", &name], Outcome::Rebased),
                Combination::RebaseMerges => {
                    let args = vec!["rebase", "--rebase-merges", "--fork-point", &name];
                    (args, Outcome::Rebased)
                }
            }
        };
        let call = self.change(args, LONGEST).await?;
        let (worktree, turn) = (self.clone(), turn.clone());
        let work = |cancel: CancellationToken| async move {
            let _turn = turn;
            let (ended, _) = call.settle(&cancel).await?;
            let head = worktree.head().await?;
            let done = ended.stopped.is_none() && ended.exit.success();
            if let (true, Some(after)) = (done, head.commit) {
                let changes_in_stash = ended.stderr.contains("autostash resulted in conflicts");
                return Ok(Synced { outcome, before, after, changes_in_stash });
            }
            Err(worktree.put_back(&ended, &status, &name).await)
        };
        self.repo().host.finish(work).await
    }

    /// Undo a merge or rebase that stopped, and explain why it did.
    async fn put_back(&self, ended: &Ended, before: &Arc<Status>, upstream: &str) -> Error {
        let lead = format!("The changes from {upstream} could not be combined with yours.");
        let reason = match ended.check(&lead) {
            Err(error) => error,
            Ok(()) => Error::internal(lead.clone()),
        };
        let now = self.status().await;
        let Some(operation) = now.as_ref().ok().and_then(|status| status.operation) else {
            // Git refused before it changed anything.
            return reason;
        };
        let command = if operation == Operation::Merge { "merge" } else { "rebase" };
        let abort = match self.change([command, "--abort"], LONGEST).await {
            // Not even the end of the engine may leave this half done.
            Ok(call) => call.settle_ok(&CancellationToken::new(), "It could not be undone.").await,
            Err(error) => Err(error),
        };
        let is_back = |head: Head| head == before.head;
        if abort.is_err() || !self.head().await.is_ok_and(is_back) {
            return Error::conflict(format!(
                "{lead} The {} is still in progress. Finish or abort it in a terminal.",
                operation.name()
            ))
            .code("sync-unfinished")
            .source_error(reason);
        }
        let conflicts = now.as_ref().map(|status| conflicting_files(status)).unwrap_or_default();
        if conflicts.is_empty() {
            return reason;
        }
        Error::conflict(format!(
            "The changes from {upstream} conflict with yours in {conflicts}. Nothing was changed."
        ))
        .code("sync-conflict")
        .source_error(reason)
    }

    async fn combination(
        &self,
        branch: &str,
        upstream: &str,
        combine: Combine,
    ) -> Result<Combination> {
        match combine {
            Combine::Merge => return Ok(Combination::Merge),
            Combine::Rebase => return Ok(Combination::Rebase),
            Combine::AsConfigured => {}
        }
        let pattern = r"^(pull\.(rebase|ff)|branch\..*\.rebase)$";
        let (_, found) =
            self.read(["config", "-z", "--get-regexp", pattern]).output(1024 * 1024).await?;
        let own = format!("branch.{branch}.rebase");
        let (mut for_branch, mut for_all, mut only_forward) = (None, None, false);
        for setting in found.split(|byte| *byte == 0) {
            let text = String::from_utf8_lossy(setting);
            let (key, value) = text.split_once('\n').unwrap_or((&text, "true"));
            let kind = match value.to_ascii_lowercase().as_str() {
                "false" | "no" | "off" | "0" | "" => Combination::Merge,
                "merges" | "m" => Combination::RebaseMerges,
                _ => Combination::Rebase,
            };
            match key {
                "pull.ff" => only_forward = value == "only",
                "pull.rebase" => for_all = Some(kind),
                _ if key == own => for_branch = Some(kind),
                _ => {}
            }
        }
        match for_branch.or(for_all) {
            Some(Combination::Merge) if only_forward => {}
            Some(kind) => return Ok(kind),
            None => {}
        }
        Err(Error::conflict(format!(
            "Your branch and {upstream} both have new commits. Choose whether to merge or rebase."
        ))
        .code("diverged"))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Combination {
    Merge,
    Rebase,
    RebaseMerges,
}

/// `a.txt, b.txt and 3 more`
fn conflicting_files(status: &Status) -> String {
    const NAMED: usize = 3;
    let conflicts = status.changes.iter().filter(|change| change.conflict);
    let names: Vec<String> = conflicts.take(NAMED).map(|change| change.path.to_string()).collect();
    match status.conflicts.saturating_sub(names.len()) {
        0 => names.join(", "),
        more => format!("{} and {more} more", names.join(", ")),
    }
}
