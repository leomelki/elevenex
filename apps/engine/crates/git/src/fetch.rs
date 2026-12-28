//! Talking to remotes without ever asking anybody anything.

use crate::{
    Commit, Oid, Repository,
    call::Call,
    names,
    refs::{REMOTES, read_small},
    repository::blocking,
};
use base::{Error, Flight, Millis, Result};
use std::{ffi::OsString, time::Duration};
use tokio_util::sync::CancellationToken;

/// The outcome of fetching one branch.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Fetched {
    /// `None` if the branch was not known here before.
    pub before: Option<Oid>,
    pub after: Oid,
}

/// The last fetched state of a remote branch, for telling its age when a
/// fetch fails.
#[derive(Clone, Debug)]
pub struct Saved {
    pub commit: Commit,
    /// When this machine last saw the branch move.
    pub updated_at: Option<Millis>,
}

#[derive(Default)]
pub(crate) struct Fetches {
    shared: Flight<String, Option<Fetched>>,
    /// One at a time per repository. Two would fight over the same refs, for
    /// example when one was cancelled and is still ending.
    turn: tokio::sync::Mutex<()>,
}

/// A fetch of a busy repository reports progress all the time but can take
/// minutes, and one that is killed keeps nothing. So silence ends it early and
/// its duration only late.
const SILENCE: Duration = Duration::from_secs(90);
const LONGEST: Duration = Duration::from_secs(15 * 60);

impl Repository {
    /// Names of the configured remotes, `origin` first.
    pub async fn remotes(&self) -> Result<Vec<String>> {
        let args = ["config", "-z", "--name-only", "--get-regexp", r"^remote\..*\.url$"];
        // Without remotes this is exit code 1 with no output.
        let (_, found) = self.read(args).output(1024 * 1024).await?;
        let mut remotes: Vec<String> = found
            .split(|byte| *byte == 0)
            .filter_map(|key| std::str::from_utf8(key).ok())
            .filter_map(|key| key.strip_prefix("remote.")?.strip_suffix(".url"))
            .map(str::to_owned)
            .collect();
        remotes.sort_by_key(|name| (name != "origin", name.clone()));
        remotes.dedup();
        Ok(remotes)
    }

    /// Split `refs/remotes/origin/feature/x` into remote and branch. Remote
    /// names may contain slashes too, so this needs the configured ones.
    pub async fn split_remote_ref(&self, full: &str) -> Result<Option<(String, String)>> {
        let Some(rest) = full.strip_prefix(REMOTES) else { return Ok(None) };
        let remotes = self.remotes().await?;
        let longest = remotes
            .into_iter()
            .filter(|name| rest.strip_prefix(name.as_str()).is_some_and(|r| r.starts_with('/')))
            .max_by_key(String::len);
        Ok(longest.map(|remote| {
            let branch = rest[remote.len() + 1..].to_owned();
            (remote, branch)
        }))
    }

    /// Bring one remote branch, given by its full name `refs/remotes/…`, up to
    /// date. Callers who ask for the same branch share one fetch.
    ///
    /// After `patience` this fails with `fetch-slow`, but the fetch goes on so
    /// that the next caller finds it done. A caller who goes away stops it,
    /// unless others are waiting.
    pub async fn fetch(&self, full: &str, patience: Duration) -> Result<Fetched> {
        let missing = || {
            Error::not_found(format!("“{full}” is not a branch of a configured remote."))
                .code("missing-remote")
        };
        let (remote, branch) = self.split_remote_ref(full).await?.ok_or_else(missing)?;
        if !names::is_ref(full) {
            return Err(missing());
        }
        let (repository, name) = (self.clone(), full.to_owned());
        let refspec = format!("+refs/heads/{branch}:{full}");
        let lead = format!("Could not fetch {remote}/{branch}.");
        let work = move || async move {
            let before = repository.find_ref(&name).await?;
            repository.fetch_now(&remote, Some(refspec), lead.clone()).await?;
            let after = repository.find_ref(&name).await?;
            let after = after.ok_or_else(|| Error::internal(lead))?;
            if before != Some(after) {
                repository.extend_commit_graph(after);
            }
            Ok(Some(Fetched { before, after }))
        };
        let fetched = self.shared_fetch(full.to_owned(), work, patience).await?;
        fetched.ok_or_else(|| Error::internal("A fetch ended without a result."))
    }

    /// Bring all branches of a remote up to date, as its configuration says.
    pub async fn fetch_remote(&self, remote: &str, patience: Duration) -> Result<()> {
        if !self.remotes().await?.iter().any(|name| name == remote) {
            return Err(
                Error::not_found(format!("There is no remote “{remote}”.")).code("missing-remote")
            );
        }
        let (repository, name) = (self.clone(), remote.to_owned());
        let lead = format!("Could not fetch {remote}.");
        let work =
            move || async move { repository.fetch_now(&name, None, lead).await.map(|()| None) };
        self.shared_fetch(format!("remote {remote}"), work, patience).await.map(drop)
    }

    async fn shared_fetch<F>(
        &self,
        key: String,
        work: impl FnOnce() -> F + Send + 'static,
        patience: Duration,
    ) -> Result<Option<Fetched>>
    where
        F: Future<Output = Result<Option<Fetched>>> + Send + 'static,
    {
        let repo = self.repo.clone();
        let mut fetch = Box::pin(async move { repo.fetches.shared.run(key, work).await });
        match tokio::time::timeout(patience, &mut fetch).await {
            Ok(outcome) => outcome,
            Err(_) => {
                // Keep waiting on its behalf.
                self.repo.host.life.spawn(fetch);
                Err(Error::timeout("The server has not answered yet. The fetch goes on.")
                    .code("fetch-slow"))
            }
        }
    }

    async fn fetch_now(&self, remote: &str, refspec: Option<String>, lead: String) -> Result<()> {
        let call = self
            .change(["fetch", "--progress", "--no-recurse-submodules"], LONGEST)
            .silence(SILENCE)
            // Only `git pull` needs FETCH_HEAD, and fetches would fight over it.
            .args(self.repo.toolchain.since(29).then_some("--no-write-fetch-head"))
            // Tags are not part of what was asked for.
            .args(refspec.is_some().then_some("--no-tags"))
            .arg("--")
            .arg(remote)
            .args(refspec);
        let call = self.unattended(call).await?;
        let repository = self.clone();
        let work = |cancel: CancellationToken| async move {
            let turn = cancel.run_until_cancelled(repository.repo.fetches.turn.lock()).await;
            let _connection = connection(&repository, &cancel).await?;
            let done = call.settle_ok(&cancel, &lead).await.map(drop);
            drop(turn);
            done
        };
        self.repo.host.attend(work).await
    }

    /// Make a call fail where it would otherwise wait for a password, a
    /// passphrase or a confirmation. Agents and credential helpers still work.
    pub(crate) async fn unattended(&self, call: Call) -> Result<Call> {
        // Set but empty stops Git from looking for another one.
        let call = call.env("GIT_ASKPASS", "").env("SSH_ASKPASS_REQUIRE", "never");
        let toolchain = &self.repo.toolchain;
        let command = match toolchain.variable("GIT_SSH_COMMAND") {
            Some(command) => Some(command),
            None => {
                let args = ["config", "--get", "core.sshCommand"];
                let (ended, value) = self.read(args).output(64 * 1024).await?;
                let value = String::from_utf8_lossy(&value).trim_end().to_owned();
                (ended.exit.success() && !value.is_empty()).then(|| value.into())
            }
        };
        if command.is_none() && toolchain.variable("GIT_SSH").is_some() {
            // Another program, with options we do not know.
            return Ok(call);
        }
        let mut command = command.unwrap_or_else(|| OsString::from("ssh"));
        if is_openssh(&command.to_string_lossy()) {
            command.push(" -oBatchMode=yes");
        }
        Ok(call.env("GIT_SSH_COMMAND", command))
    }

    /// Record new history in the commit graph, which keeps counting commits and
    /// finding merge bases fast. Git does this during garbage collection; a
    /// repository that is only fetched into would get slower every day.
    fn extend_commit_graph(&self, tip: Oid) {
        let repository = self.background();
        self.repo.host.life.spawn(async move {
            let pattern = r"^(core\.commitgraph|fetch\.writecommitgraph)$";
            let args = ["config", "--type=bool", "--get-regexp", pattern];
            let (_, settings) = repository.read(args).output(4096).await?;
            let forbidden = String::from_utf8_lossy(&settings).contains("false");
            let grafted = repository.repo.common.join("shallow");
            if forbidden || tokio::fs::try_exists(grafted).await? {
                return Ok(());
            }
            let args = ["commit-graph", "write", "--split", "--stdin-commits", "--no-progress"];
            let written = repository
                .read(args)
                .input(format!("{tip}\n"))
                .deadline(Duration::from_secs(300))
                .bytes("The commit graph could not be extended.")
                .await;
            if let Err(error) = &written {
                tracing::debug!(?error, "history stays slower to walk");
            }
            Ok::<_, Error>(())
        });
    }

    /// What is known of a remote branch without asking the server. `None` if
    /// it was never fetched.
    pub async fn saved(&self, full: &str) -> Result<Option<Saved>> {
        let Some(id) = self.find_ref(full).await? else { return Ok(None) };
        let Some(commit) = self.commit(id).await? else { return Ok(None) };
        let log = self.repo.common.join("logs").join(full);
        let updated_at = blocking(move || {
            let log = read_small(&log)?.unwrap_or_default();
            let last = log.trim_ascii_end().rsplit(|byte| *byte == b'\n').next();
            Ok(last.and_then(reflog_time))
        });
        Ok(Some(Saved { commit, updated_at: updated_at.await? }))
    }
}

/// `<from> <to> <who> <seconds> <zone>\t<action>`
fn reflog_time(entry: &[u8]) -> Option<Millis> {
    let entry = String::from_utf8_lossy(entry);
    let (_, after) = entry.split('\t').next()?.rsplit_once("> ")?;
    let seconds: i64 = after.split(' ').next()?.parse().ok()?;
    Some(Millis(seconds.saturating_mul(1000)))
}

/// Wait for one of the few connections.
pub(crate) async fn connection<'a>(
    repository: &'a Repository,
    cancel: &CancellationToken,
) -> Result<tokio::sync::SemaphorePermit<'a>> {
    let waited = cancel.run_until_cancelled(repository.repo.host.network.acquire()).await;
    waited.and_then(std::result::Result::ok).ok_or_else(|| {
        Error::conflict("The connection was cancelled before it began.").code("cancelled")
    })
}

/// Whether a command line starts OpenSSH, the way Git decides it.
fn is_openssh(command: &str) -> bool {
    let command = command.trim_start();
    let program = match command.strip_prefix(['"', '\'']) {
        Some(rest) => rest.split(['"', '\'']).next(),
        None => command.split_ascii_whitespace().next(),
    };
    let name = program.unwrap_or_default().rsplit(['/', '\\']).next().unwrap_or_default();
    matches!(name.to_ascii_lowercase().as_str(), "ssh" | "ssh.exe")
}

/// For operations outside a repository, such as `clone`.
pub(crate) fn unattended_outside(call: Call) -> Call {
    let toolchain = call.toolchain();
    let own =
        toolchain.variable("GIT_SSH_COMMAND").is_some() || toolchain.variable("GIT_SSH").is_some();
    let call = call.env("GIT_ASKPASS", "").env("SSH_ASKPASS_REQUIRE", "never");
    if own { call } else { call.env("GIT_SSH_COMMAND", "ssh -oBatchMode=yes") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds_batch_mode_only_to_openssh() {
        for ours in
            ["ssh", "ssh -i key", "/usr/bin/ssh -v", r#""C:\Program Files\Git\usr\bin\ssh.exe" -v"#]
        {
            assert!(is_openssh(ours), "{ours}");
        }
        for other in ["plink -batch", "ssh-wrapper", "/opt/sshpass -e ssh", ""] {
            assert!(!is_openssh(other), "{other}");
        }
    }

    #[test]
    fn reads_when_a_branch_last_moved() {
        let entry = b"0 1 A > B <a@b> 1700000000 +0100\tfetch origin: x > y";
        assert_eq!(reflog_time(entry), Some(Millis(1_700_000_000_000)));
        assert_eq!(reflog_time(b""), None);
    }
}
