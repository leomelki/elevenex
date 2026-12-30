//! Bounded reflog reads for tracking checkout moves and the age of saved branches.

use crate::{
    Oid, Worktree,
    refs::{read_git_file, uses_reftable},
    repository::blocking,
};
use base::{Millis, Result};
use std::{
    io::{Read, Seek, SeekFrom},
    path::Path,
};

/// One entry of a worktree's reflog.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HeadMove {
    /// `None` for the first commit.
    pub from: Option<Oid>,
    pub to: Oid,
    /// Git's note, such as `rebase (finish): returning to refs/heads/x`.
    pub action: String,
}

impl Worktree {
    /// How HEAD got from `since` to where it is, oldest first. `None` when the
    /// reflog does not reach back to `since`, for example because it is off.
    ///
    /// This tells commits made here from history that a rebase or pull
    /// brought in.
    pub async fn moves_since(&self, since: Oid) -> Result<Option<Vec<HeadMove>>> {
        let mut moves = Moves { since, entries: Vec::new(), reached: false };
        let common = self.repository().common_dir().to_owned();
        if !blocking(move || uses_reftable(&common)).await? {
            let file = self.git_dir.join("logs").join("HEAD");
            blocking(move || {
                reflog(&file, |entry| moves.visit(entry))?;
                Ok(moves.finish())
            })
            .await
        } else {
            let format = "--format=%H %H x <x> 0 +0000%x09%gs";
            let newest_first = self
                .read(["reflog", "show", format, "-n", "1001", "HEAD"])
                .bytes("The history of this worktree could not be read.")
                .await?;
            let log = oldest_first(&newest_first);
            for entry in log.rsplit(|byte| *byte == b'\n').filter(|line| !line.is_empty()) {
                if !moves.visit(entry) {
                    break;
                }
            }
            Ok(moves.finish())
        }
    }
}

struct Moves {
    since: Oid,
    entries: Vec<HeadMove>,
    reached: bool,
}

impl Moves {
    fn visit(&mut self, entry: &[u8]) -> bool {
        let Some(found) = parse_move(entry) else { return false };
        self.reached = found.to == self.since || found.from == Some(self.since);
        if found.to != self.since {
            self.entries.push(found);
        }
        !self.reached && self.entries.len() < 1000
    }

    fn finish(mut self) -> Option<Vec<HeadMove>> {
        self.entries.reverse();
        self.reached.then_some(self.entries)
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

pub(crate) fn updated_at(path: &Path) -> Result<Option<Millis>> {
    let mut last = None;
    reflog(path, |entry| {
        last = reflog_time(entry);
        false
    })?;
    Ok(last)
}

/// `<from> <to> <who> <seconds> <zone>\t<action>`
fn reflog_time(entry: &[u8]) -> Option<Millis> {
    let entry = String::from_utf8_lossy(entry);
    let (_, after) = entry.split('\t').next()?.rsplit_once("> ")?;
    let seconds: i64 = after.split(' ').next()?.parse().ok()?;
    Some(Millis(seconds.saturating_mul(1000)))
}

/// Visit recent reflog entries newest first, stopping as soon as the caller
/// has its answer. An oversized or truncated tail cannot prove older history.
fn reflog(path: &Path, mut visit: impl FnMut(&[u8]) -> bool) -> Result<()> {
    let Some(mut file) = read_git_file(path, || std::fs::File::open(path))? else { return Ok(()) };
    let mut end = file.seek(SeekFrom::End(0))?;
    let earliest = end.saturating_sub(4 * 1024 * 1024);
    let mut block = [0; 8192];
    let mut suffix = Vec::new();
    while end > earliest {
        let size = (end - earliest).min(block.len() as u64) as usize;
        end -= size as u64;
        file.seek(SeekFrom::Start(end))?;
        file.read_exact(&mut block[..size])?;
        let mut rest = &block[..size];
        while let Some(at) = memchr::memrchr(b'\n', rest) {
            let entry = &rest[at + 1..];
            if suffix.is_empty() {
                if !entry.is_empty() && !visit(entry) {
                    return Ok(());
                }
            } else {
                suffix.extend(entry.iter().rev());
                suffix.reverse();
                if !visit(&suffix) {
                    return Ok(());
                }
                suffix.clear();
            }
            rest = &rest[..at];
        }
        suffix.extend(rest.iter().rev());
    }
    if end == 0 && !suffix.is_empty() {
        suffix.reverse();
        visit(&suffix);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_complete_reflog_lines_backwards_across_blocks() {
        let dir = testkit::folder().unwrap();
        let file = dir.path().join("log");
        let recent = "a".repeat(8191);
        let long = "b".repeat(20000);
        std::fs::write(&file, format!("oldest\n{long}\n{recent}\n")).unwrap();
        let mut lines = Vec::new();
        reflog(&file, |entry| {
            lines.push(entry.to_vec());
            true
        })
        .unwrap();
        assert_eq!(lines, [recent.as_bytes(), long.as_bytes(), b"oldest"]);

        std::fs::write(&file, format!("{}\nnewest", "x".repeat(5 * 1024 * 1024))).unwrap();
        let mut visited = 0;
        reflog(&file, |entry| {
            visited += 1;
            assert_eq!(entry, b"newest");
            true
        })
        .unwrap();
        assert_eq!(visited, 1, "the partial older entry is never reported");
    }

    #[test]
    fn reads_when_a_branch_last_moved() {
        let entry = b"0 1 A > B <a@b> 1700000000 +0100\tfetch origin: x > y";
        assert_eq!(reflog_time(entry), Some(Millis(1_700_000_000_000)));
        assert_eq!(reflog_time(b""), None);
    }
}
