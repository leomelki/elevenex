//! Questions about commits. An answer that depends only on commit ids never
//! changes, so those are kept.

use crate::{Oid, Repository, Worktree, discover::line, refs::read_small, repository::blocking};
use base::{Error, Millis, Result, clip};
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

/// One entry of a worktree's reflog.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HeadMove {
    /// `None` for the first commit.
    pub from: Option<Oid>,
    pub to: Oid,
    /// Git's note, such as `rebase (finish): returning to refs/heads/x`.
    pub action: String,
}

#[derive(Default)]
pub(crate) struct History {
    bases: Mutex<FxHashMap<(Oid, Oid), Option<Oid>>>,
    divergence: Mutex<FxHashMap<(Oid, Oid), Divergence>>,
}

/// Entries are a hundred bytes. Starting over is cheaper than bookkeeping.
const KEPT: usize = 4096;

fn keep<V>(known: &Mutex<FxHashMap<(Oid, Oid), V>>, pair: (Oid, Oid), value: V) {
    let mut known = known.lock();
    if known.len() >= KEPT {
        known.clear();
    }
    known.insert(pair, value);
}

impl Repository {
    /// The commit two histories last had in common, `None` if they never met.
    pub async fn merge_base(&self, a: Oid, b: Oid) -> Result<Option<Oid>> {
        if a == b {
            return Ok(Some(a));
        }
        let pair = (a.min(b), a.max(b));
        if let Some(known) = self.repo.history.bases.lock().get(&pair) {
            return Ok(*known);
        }
        let call = self.read(["merge-base".to_owned(), a.to_string(), b.to_string()]);
        let (ended, stdout) = call.output(1024).await?;
        if ended.exit.code != Some(1) {
            ended.check("The common history of two commits could not be found.")?;
        }
        let base = Oid::from_hex(line(&stdout));
        keep(&self.repo.history.bases, pair, base);
        Ok(base)
    }

    /// Commits only in `ours` and only in `theirs`.
    pub async fn divergence(&self, ours: Oid, theirs: Oid) -> Result<Divergence> {
        if ours == theirs {
            return Ok(Divergence::default());
        }
        if let Some(known) = self.repo.history.divergence.lock().get(&(ours, theirs)) {
            return Ok(*known);
        }
        let lead = "The commits could not be compared.";
        let range = format!("{ours}...{theirs}");
        let text = self.read(["rev-list", "--left-right", "--count", &range]).text(lead).await?;
        let mut counts = text.split_ascii_whitespace().map(str::parse);
        let (Some(Ok(ahead)), Some(Ok(behind))) = (counts.next(), counts.next()) else {
            return Err(Error::internal(lead));
        };
        let found = Divergence { ahead, behind };
        keep(&self.repo.history.divergence, (ours, theirs), found);
        Ok(found)
    }

    /// How many commits of `commit` no remote branch has, counted up to `limit`.
    pub async fn unpushed(&self, commit: Oid, limit: usize) -> Result<usize> {
        let (commit, limit) = (commit.to_string(), format!("--max-count={limit}"));
        let args = ["rev-list", "--count", &limit, &commit, "--not", "--remotes"];
        let lead = "Unpushed commits could not be counted.";
        let count = self.read(args).text(lead).await?;
        count.parse().map_err(|_| Error::internal(lead))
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

impl Worktree {
    /// How HEAD got from `since` to where it is, oldest first. `None` when the
    /// reflog does not reach back to `since`, for example because it is off.
    ///
    /// This tells commits made here from history that a rebase or pull
    /// brought in.
    pub async fn moves_since(&self, since: Oid) -> Result<Option<Vec<HeadMove>>> {
        const FURTHEST: usize = 1000;
        let log = if self.repository().refs().await?.are_files() {
            let file = self.git_dir.join("logs").join("HEAD");
            blocking(move || Ok(read_small(&file)?.unwrap_or_default())).await?
        } else {
            let format = "--format=%H %H x <x> 0 +0000%x09%gs";
            let newest_first = self
                .read(["reflog", "show", format, "-n", "1001", "HEAD"])
                .bytes("The history of this worktree could not be read.")
                .await?;
            oldest_first(&newest_first)
        };
        let mut moves = Vec::new();
        for entry in log.split(|byte| *byte == b'\n').rev().filter(|line| !line.is_empty()) {
            let Some(found) = parse_move(entry) else { return Ok(None) };
            if found.to == since {
                moves.reverse();
                return Ok(Some(moves));
            }
            let started_here = found.from == Some(since);
            moves.push(found);
            if started_here {
                moves.reverse();
                return Ok(Some(moves));
            }
            if moves.len() == FURTHEST {
                break;
            }
        }
        Ok(None)
    }
}

/// `git reflog` prints only where each move went. The previous entry says
/// where it came from.
fn oldest_first(newest_first: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut from: Option<Vec<u8>> = None;
    for entry in newest_first.split(|byte| *byte == b'\n').rev().filter(|line| !line.is_empty()) {
        let Some(space) = memchr::memchr(b' ', entry) else { continue };
        let to = &entry[..space];
        out.extend_from_slice(&from.unwrap_or_else(|| vec![b'0'; to.len()]));
        out.extend_from_slice(&entry[space..]);
        out.push(b'\n');
        from = Some(to.to_vec());
    }
    out
}

/// `<from> <to> <who> <when>\t<action>`
fn parse_move(entry: &[u8]) -> Option<HeadMove> {
    let tab = memchr::memchr(b'\t', entry).unwrap_or(entry.len());
    let mut words = entry[..tab].split(|byte| *byte == b' ');
    let (from, to) = (Oid::from_hex(words.next()?)?, Oid::from_hex(words.next()?)?);
    let action = String::from_utf8_lossy(entry.get(tab + 1..).unwrap_or_default());
    Some(HeadMove { from: (!from.is_zero()).then_some(from), to, action: action.into_owned() })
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
