//! Commit metadata and shared ancestry walks, keyed by tips and shallow boundary.

use crate::{Oid, Repository, discover::line, refs::Stamp, repository::blocking};
use base::{Error, Flight, Millis, Result, clip};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde::Serialize;

/// How far two commits have grown apart.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Divergence {
    pub ahead: usize,
    pub behind: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Commit {
    pub id: Oid,
    pub tree: Oid,
    pub parents: Vec<Oid>,
    pub author: String,
    /// When it entered the branch, which a rebase renews.
    pub committed_at: Millis,
    /// First line of the message.
    pub subject: String,
}

#[derive(Default)]
pub(crate) struct History {
    bases: Mutex<FxHashMap<Pair, Option<Oid>>>,
    divergence: Mutex<FxHashMap<Pair, Divergence>>,
    finding: Flight<Pair, Option<Oid>>,
    counting: Flight<Pair, Divergence>,
    following: Flight<(Oid, Oid), Option<usize>>,
    tips: Mutex<FxHashMap<(Oid, String), Oid>>,
}

/// A fetch can deepen a shallow clone without changing either commit id.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Pair {
    left: Oid,
    right: Oid,
    shallow: Option<Stamp>,
}

impl Pair {
    fn new(a: Oid, b: Oid, shallow: Option<Stamp>) -> Self {
        Self { left: a.min(b), right: a.max(b), shallow }
    }

    fn oriented(self, first: Oid, counts: Divergence) -> Divergence {
        if self.left == first {
            counts
        } else {
            Divergence { ahead: counts.behind, behind: counts.ahead }
        }
    }
}

/// Starting over is cheaper than bookkeeping.
const KEPT: usize = 4096;

fn keep<K: std::hash::Hash + Eq, V>(known: &Mutex<FxHashMap<K, V>>, key: K, value: V) {
    let mut known = known.lock();
    if known.len() >= KEPT {
        known.clear();
    }
    known.insert(key, value);
}

impl Repository {
    async fn boundary(&self) -> Result<Option<Stamp>> {
        let path = self.repo.common.join("shallow");
        blocking(move || Ok(Stamp::read(&path))).await
    }

    /// The commit two histories last had in common, `None` if they never met.
    pub async fn merge_base(&self, a: Oid, b: Oid) -> Result<Option<Oid>> {
        if a == b {
            return Ok(Some(a));
        }
        let pair = Pair::new(a, b, self.boundary().await?);
        if let Some(known) = self.repo.history.bases.lock().get(&pair) {
            return Ok(*known);
        }
        let repository = self.clone();
        self.repo
            .history
            .finding
            .run(pair, move || async move {
                let args = ["merge-base".to_owned(), a.to_string(), b.to_string()];
                let lead = "The common history of two commits could not be found.";
                let (_, stdout) = repository.walk(&args, &[a, b], lead).await?;
                let base = Oid::from_hex(line(&stdout));
                keep(&repository.repo.history.bases, pair, base);
                Ok(base)
            })
            .await
    }

    /// Commits only in `ours` and only in `theirs`.
    pub async fn divergence(&self, ours: Oid, theirs: Oid) -> Result<Divergence> {
        if ours == theirs {
            return Ok(Divergence::default());
        }
        let pair = Pair::new(ours, theirs, self.boundary().await?);
        self.count(ours, pair).await
    }

    /// Keep a starting point for each local commit tracking this upstream.
    /// A faster worktree must not advance the starting point of a slower one.
    pub(crate) async fn upstream_divergence(
        &self,
        ours: Oid,
        full: &str,
        theirs: Oid,
    ) -> Result<Divergence> {
        if ours == theirs {
            return Ok(Divergence::default());
        }
        let shallow = self.boundary().await?;
        let pair = Pair::new(ours, theirs, shallow);
        let history = &self.repo.history;
        if let Some(known) = self.counted(ours, pair) {
            return Ok(known);
        }
        let tracking = (ours, full.to_owned());
        let previous = history.tips.lock().get(&tracking).copied();
        let found = if let Some(old) = previous
            && let Some(before) = self.counted(ours, Pair::new(ours, old, shallow))
            && let Some(steps) = self.advance(old, theirs, before, shallow).await?
        {
            let found = Divergence { behind: before.behind + steps, ..before };
            keep(&history.divergence, pair, pair.oriented(ours, found));
            found
        } else {
            self.count(ours, pair).await?
        };
        if previous != Some(theirs) {
            keep(&history.tips, tracking, theirs);
        }
        Ok(found)
    }

    /// How many commits to add to 'behind' if 'ahead' cannot have changed.
    async fn advance(
        &self,
        old: Oid,
        new: Oid,
        before: Divergence,
        shallow: Option<Stamp>,
    ) -> Result<Option<usize>> {
        // If the previous upstream had a commit missing here, none of its
        // descendants can be here either. A single-parent chain back to that
        // upstream can only increase 'behind', even with local commits.
        if before.behind > 0 && shallow.is_none() {
            let repository = self.clone();
            let walk = move || async move { repository.linear_advance(old, new).await };
            if let Some(steps) = self.repo.history.following.run((old, new), walk).await? {
                return Ok(Some(steps));
            }
        }
        // A merge can bring local work upstream. Only nested reachable sets
        // still have additive counts in that case.
        if before.ahead != 0 {
            return Ok(None);
        }
        match self.count(old, Pair::new(old, new, shallow)).await {
            Ok(delta) if delta.ahead == 0 => Ok(Some(delta.behind)),
            Err(error) if error.has_code("git-timeout") => Err(error),
            _ => Ok(None),
        }
    }

    /// Reuse the object reader for a few new commits. Leave longer walks,
    /// altered ancestry and merges to Git's revision machinery.
    async fn linear_advance(&self, old: Oid, mut tip: Oid) -> Result<Option<usize>> {
        if tokio::fs::try_exists(self.repo.common.join("info/grafts")).await.unwrap_or(true) {
            return Ok(None);
        }
        for steps in 1..=4 {
            let commit = match self.commit(tip).await {
                Ok(Some(commit)) => commit,
                Err(error) if error.has_code("git-timeout") => return Err(error),
                _ => return Ok(None),
            };
            let [parent] = commit.parents.as_slice() else { return Ok(None) };
            if *parent == old {
                return Ok(Some(steps));
            }
            tip = *parent;
        }
        Ok(None)
    }

    fn counted(&self, ours: Oid, pair: Pair) -> Option<Divergence> {
        self.repo.history.divergence.lock().get(&pair).map(|known| pair.oriented(ours, *known))
    }

    async fn count(&self, ours: Oid, pair: Pair) -> Result<Divergence> {
        if let Some(known) = self.counted(ours, pair) {
            return Ok(known);
        }
        let repository = self.clone();
        let found = self
            .repo
            .history
            .counting
            .run(pair, move || async move {
                let counts = repository.rev_count(pair.left, pair.right).await?;
                keep(&repository.repo.history.divergence, pair, counts);
                Ok(counts)
            })
            .await?;
        Ok(pair.oriented(ours, found))
    }

    async fn rev_count(&self, ours: Oid, theirs: Oid) -> Result<Divergence> {
        let lead = "The commits could not be compared.";
        let range = format!("{ours}...{theirs}");
        let args = ["rev-list", "--left-right", "--count", &range].map(str::to_owned);
        let (_, text) = self.walk(&args, &[ours, theirs], lead).await?;
        let text = String::from_utf8_lossy(&text);
        let mut counts = text.split_ascii_whitespace().map(str::parse);
        let (Some(Ok(ahead)), Some(Ok(behind))) = (counts.next(), counts.next()) else {
            return Err(Error::internal(lead));
        };
        Ok(Divergence { ahead, behind })
    }

    /// How many commits of `commit` no remote branch has, counted up to `limit`.
    pub async fn unpushed(&self, commit: Oid, limit: usize) -> Result<usize> {
        let (id, limit) = (commit.to_string(), format!("--max-count={limit}"));
        let args = ["rev-list", "--count", &limit, &id, "--not", "--remotes"].map(str::to_owned);
        let lead = "Unpushed commits could not be counted.";
        let (_, count) = self.walk(&args, &[commit], lead).await?;
        String::from_utf8_lossy(&count).trim().parse().map_err(|_| Error::internal(lead))
    }

    /// `None` if the commit does not exist here.
    pub async fn commit(&self, id: Oid) -> Result<Option<Commit>> {
        let mut found = self.objects(&[id], 1024 * 1024).await?;
        let object = found.pop().flatten().and_then(|object| object.bytes);
        object.map(|text| parse_commit(id, &text)).transpose()
    }

    /// Up to `limit` commits reachable from `from`, newest first.
    pub async fn log(&self, from: Oid, limit: usize) -> Result<Vec<Commit>> {
        let (from, limit) = (from.to_string(), format!("--max-count={}", limit.min(1000)));
        let mut commits = Vec::new();
        self.read(["rev-list", "--header", &limit, &from])
            .records("The commits could not be listed.", |record| {
                // The id is on a line of its own, and the list ends with one NUL.
                let (id, text) = record.split_at_checked(from.len()).unwrap_or_default();
                if let Some(id) = Oid::from_hex(id) {
                    commits.push(parse_commit(id, text.trim_ascii_start())?);
                }
                Ok(())
            })
            .await?;
        Ok(commits)
    }
}

/// The raw commit format: header lines, an empty line, the message.
fn parse_commit(id: Oid, text: &[u8]) -> Result<Commit> {
    let odd = || Error::internal("A commit has an unexpected format.");
    let (mut tree, mut parents, mut author, mut at) = (None, Vec::new(), String::new(), None);
    let mut lines = text.split(|byte| *byte == b'\n');
    for header in lines.by_ref().take_while(|line| !line.is_empty()) {
        // `rev-list` indents nothing here, and continued headers start with a space.
        let Some(space) = memchr::memchr(b' ', header) else { continue };
        let (name, value) = (&header[..space], &header[space + 1..]);
        match name {
            b"tree" => tree = Oid::from_hex(value),
            b"parent" => parents.extend(Oid::from_hex(value)),
            b"author" => {
                let value = String::from_utf8_lossy(value);
                author = value.split(" <").next().unwrap_or_default().trim().to_owned();
            }
            b"committer" => {
                let value = String::from_utf8_lossy(value);
                let after = value.rsplit_once("> ").map_or("", |(_, after)| after);
                at = after.split(' ').next().and_then(|seconds| seconds.parse::<i64>().ok());
            }
            _ => {}
        }
    }
    let subject = lines.find(|line| !line.trim_ascii().is_empty()).unwrap_or_default();
    let subject = String::from_utf8_lossy(subject);
    Ok(Commit {
        id,
        tree: tree.ok_or_else(odd)?,
        parents,
        author,
        committed_at: Millis(at.ok_or_else(odd)?.saturating_mul(1000)),
        subject: clip(subject.trim(), 500).text.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_signed_and_empty_commits() {
        let id: Oid = "ab".repeat(20).parse().unwrap();
        let text = format!(
            "tree {id}\nparent {id}\nauthor José > Ünal <j@x> 1 +0100\ncommitter G <g@x> 1700000000 -0800\ngpgsig -----BEGIN\n tree not-this\n\n\n  Fix it  \n\nbody"
        );
        let commit = parse_commit(id, text.as_bytes()).unwrap();
        assert_eq!(commit.author, "José > Ünal");
        assert_eq!(commit.committed_at, Millis(1_700_000_000_000));
        assert_eq!((commit.parents.len(), commit.subject.as_str()), (1, "Fix it"));
        assert!(parse_commit(id, b"blob").is_err());
    }
}
