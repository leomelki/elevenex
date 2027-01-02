use crate::{
    Oid, Worktree,
    call::Ended,
    failure,
    fetch::connection,
    refs::{HEADS, REMOTES},
};
use base::{Error, Result};
use serde::Serialize;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Pushed {
    pub remote: String,
    /// The branch on the remote.
    pub branch: String,
    /// The local branch now follows the pushed one. It followed none before, or
    /// one with another name.
    pub now_follows: bool,
    /// The remote already had every commit.
    pub was_up_to_date: bool,
}

const SILENCE: Duration = Duration::from_secs(120);
/// Includes a `pre-push` hook, which often runs tests.
const LONGEST: Duration = Duration::from_secs(20 * 60);

impl Worktree {
    /// Push the current branch where the user's settings say. Without such a
    /// place it goes to a branch of the same name, which it then follows.
    /// Never overwrites commits on the remote.
    ///
    /// Changes nothing here but the record of the remote branch, so it does not
    /// need the repository's turn. Once started it runs to its end.
    pub async fn push(&self) -> Result<Pushed> {
        let head = self.head().await?;
        let Some(branch) = head.branch else {
            return Err(Error::conflict(
                "The worktree is not on a branch, so there is nothing to push.",
            )
            .code("detached"));
        };
        if head.commit.is_none() {
            return Err(Error::conflict("The branch has no commits yet.").code("no-commits"));
        }
        let place = Box::pin(self.push_place(&branch)).await?;
        let refspec = format!("{HEADS}{branch}:{HEADS}{}", place.branch);
        self.push_ref(place, refspec, false).await
    }

    /// Name the configured remote, but never offer to publish a goal over
    /// a differently named upstream (in particular the base branch).
    pub async fn candidate_remote(&self, branch: &str) -> Result<String> {
        let place = Box::pin(self.push_place(branch)).await?;
        if place.branch != branch {
            return Err(Error::conflict("Review the push destination in Git before publishing."));
        }
        Ok(place.remote)
    }

    /// Pin the source object as well as the approved destination. A checkout
    /// moving while a hook runs must not publish the new tip or unrelated tags.
    pub async fn push_candidate(&self, branch: &str, commit: Oid, remote: &str) -> Result<Pushed> {
        let head = self.head().await?;
        if head.branch.as_deref() != Some(branch)
            || head.commit != Some(commit)
            || self.candidate_remote(branch).await? != remote
        {
            return Err(Error::conflict(
                "The accepted branch or its destination changed. Review it again.",
            ));
        }
        let place = Pushed {
            remote: remote.to_owned(),
            branch: branch.to_owned(),
            now_follows: false,
            was_up_to_date: false,
        };
        self.push_ref(place, format!("{commit}:{HEADS}{branch}"), true).await
    }

    async fn push_ref(&self, place: Pushed, refspec: String, pinned: bool) -> Result<Pushed> {
        let lead = format!("“{}” was not pushed.", place.branch);
        let call = self
            .change(["push", "--porcelain", "--progress"], LONGEST)
            .await?
            .silence(SILENCE)
            .args(pinned.then_some("--no-follow-tags"))
            .args(place.now_follows.then_some("--set-upstream"))
            .args(["--", &place.remote, &refspec]);
        let call = self.repository().unattended(call).await?;
        let repository = self.repository().clone();
        let work = |cancel: CancellationToken| async move {
            let _connection = connection(&repository, &cancel).await?;
            let (ended, report) = call.settle(&cancel).await?;
            let was_up_to_date = verdict(&ended, &report, &lead)?;
            Ok(Pushed { was_up_to_date, ..place })
        };
        self.repo().host.finish(work).await
    }

    async fn push_place(&self, branch: &str) -> Result<Pushed> {
        let format = "--format=%(refname)%00%(upstream)%00%(push)%00%(push:remotename)";
        let full = format!("{HEADS}{branch}");
        let lead = "The branch's remote could not be read.";
        let settings = self.read(["for-each-ref", format, &full]);
        let (text, remotes) = tokio::join!(settings.text(lead), self.repository().remotes());
        let (text, remotes) = (text?, remotes?);
        let line = text.lines().find(|line| line.split('\0').next() == Some(&full));
        let mut parts = line.unwrap_or_default().split('\0').skip(1);
        let mut next = || parts.next().unwrap_or_default().to_owned();
        let (upstream, tracked, remote) = (next(), next(), next());

        let remote =
            Some(remote).filter(|name| remotes.contains(name)).or(remotes.first().cloned());
        let Some(remote) = remote else {
            return Err(
                Error::conflict("This repository has no remote to push to.").code("missing-remote")
            );
        };
        // Set when the push settings lead to a branch the remote has already.
        let known = tracked.strip_prefix(&format!("{REMOTES}{remote}/")).map(str::to_owned);
        let now_follows = upstream.is_empty() || known.is_none();
        let branch = known.unwrap_or_else(|| branch.to_owned());
        Ok(Pushed { remote, branch, now_follows, was_up_to_date: false })
    }

    /// Fetch the branch this one follows.
    pub async fn fetch_upstream(&self, patience: Duration) -> Result<Oid> {
        let status = self.status().await?;
        let upstream = status.upstream.as_ref().and_then(|upstream| upstream.full.clone());
        let Some(upstream) = upstream else {
            return Err(
                Error::conflict("The branch does not follow a remote branch.").code("no-upstream")
            );
        };
        if !upstream.starts_with(REMOTES) {
            // It follows a local branch, which is always up to date.
            let found = self.repository().find_ref(&upstream).await?;
            return found.ok_or_else(|| Error::not_found("The branch it follows is gone."));
        }
        Ok(self.repository().fetch(&upstream, patience).await?.after)
    }
}

/// `<flag>\t<from>:<to>\t<summary>`, one line per ref, where the source can also
/// be a commit. Returns whether there was nothing to push.
///
/// A hook of this machine runs before there is such a line, so one that says no
/// comes from the other side.
fn verdict(ended: &Ended, report: &[u8], lead: &str) -> Result<bool> {
    let report = String::from_utf8_lossy(report);
    let about = |line: &&str| line.split('\t').nth(1).is_some_and(|refs| refs.contains(":refs/"));
    let mut refs = report.lines().filter(about);
    if let Some(refused) = refs.clone().find(|line| line.starts_with('!')) {
        let summary = refused.rsplit('\t').next().unwrap_or_default();
        let behind = ["non-fast-forward", "fetch first", "needs force", "stale info"];
        if behind.iter().any(|reason| summary.contains(reason)) {
            return Err(Error::conflict(format!(
                "{lead} The remote branch has commits this one lacks. Sync first."
            ))
            .code("push-behind"));
        }
        let why = match (reason(summary), failure::from_server(&ended.stderr)) {
            (reason, Some(said)) => format!("({reason}): {said}"),
            (reason, None) => format!("({reason})."),
        };
        return Err(Error::conflict(format!("{lead} The server refused it {why}"))
            .code("push-rejected")
            .source_error(failure::tail(&ended.stderr, 600)));
    }
    if ended.stopped.is_none() && !ended.exit.success() && is_hook_failure(&ended.stderr) {
        return Err(hook_error(lead, "pre-push", &ended.stderr));
    }
    ended.check(lead)?;
    Ok(refs.all(|line| line.starts_with('=')))
}

/// `[remote rejected] main -> main (protected branch hook declined)`
fn reason(summary: &str) -> &str {
    let inner = summary.rsplit_once('(').map_or(summary, |(_, rest)| rest.trim_end_matches(')'));
    inner.trim().trim_end_matches('.')
}

/// Git says only that the push failed; everything else came from the hook.
fn is_hook_failure(stderr: &str) -> bool {
    let last = stderr.trim_end().lines().last().unwrap_or_default();
    last.starts_with("error: failed to push some refs") && !stderr.contains("fatal: ")
}

pub(crate) fn hook_error(lead: &str, hook: &str, stderr: &str) -> Error {
    let said = failure::tail(stderr, 600);
    let said = if said.is_empty() { "It printed nothing.".to_owned() } else { said };
    Error::conflict(format!("{lead} The {hook} hook stopped it.\n{said}")).code("hook-rejected")
}
