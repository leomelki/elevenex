//! What a worktree is on and in the middle of, read from its own files.

use crate::{
    Oid, Worktree,
    discover::line,
    refs::{HEADS, Refs, Stamp, read_small},
    repository::blocking,
};
use base::{Error, Result, digest_hex};
use std::{
    io::{Read, Seek, SeekFrom},
    path::Path,
};

/// What a checkout is on.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Head {
    /// `None` when detached, which includes the middle of a rebase.
    pub branch: Option<String>,
    /// `None` on a branch that has no commit yet.
    pub commit: Option<Oid>,
}

/// Something Git has started in a worktree and not finished.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Operation {
    Merge,
    Rebase,
    CherryPick,
    Revert,
    Bisect,
    /// `git am`.
    ApplyPatches,
}

impl Operation {
    /// As in “A merge is in progress”.
    pub fn name(self) -> &'static str {
        match self {
            Self::Merge => "merge",
            Self::Rebase => "rebase",
            Self::CherryPick => "cherry-pick",
            Self::Revert => "revert",
            Self::Bisect => "bisect",
            Self::ApplyPatches => "patch series",
        }
    }

    /// Blocking.
    pub(crate) fn of(git_dir: &Path) -> Option<Self> {
        let has = |name: &str| std::fs::symlink_metadata(git_dir.join(name)).is_ok();
        if has("rebase-merge") {
            return Some(Self::Rebase);
        }
        if has("rebase-apply") {
            let patches = has("rebase-apply/applying");
            return Some(if patches { Self::ApplyPatches } else { Self::Rebase });
        }
        [
            ("MERGE_HEAD", Self::Merge),
            ("CHERRY_PICK_HEAD", Self::CherryPick),
            ("REVERT_HEAD", Self::Revert),
            ("BISECT_LOG", Self::Bisect),
            // Between two picks of a series only this is left.
            ("sequencer", Self::CherryPick),
        ]
        .into_iter()
        .find(|(name, _)| has(name))
        .map(|(_, operation)| operation)
    }
}

/// Changes whenever HEAD, the index, an unfinished operation or one of the
/// chosen refs may have changed. Equal values mean none of them did.
///
/// It says nothing about edited files that were not staged: only a status or
/// a file watcher can know those.
#[derive(Clone, Debug, PartialEq, Eq, Hash, serde::Serialize)]
#[serde(transparent)]
pub struct Fingerprint(String);

/// A linked worktree stores its HEAD in its own reftable, but the branch
/// commit lives in the shared one. Cache only the equivalent of a HEAD file.
pub(crate) struct TableHead {
    tables: Vec<u8>,
    head: Vec<u8>,
}

impl std::fmt::Display for Fingerprint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl Worktree {
    /// Branch and commit. Free of processes with the `files` ref format.
    pub async fn head(&self) -> Result<Head> {
        let git_dir = self.git_dir.clone();
        let refs = self.repository().refs().await?;
        if refs.are_files() {
            return blocking(move || read_head(&git_dir, &refs)).await;
        }
        let head = self.table_head().await?;
        parse_head(&head, &refs)
    }

    async fn table_head(&self) -> Result<Vec<u8>> {
        let list = self.git_dir.join("reftable/tables.list");
        let tables = blocking(move || read_small(&list)).await?;
        if let Some(tables) = &tables
            && let Some(known) = self.own.table_head.lock().as_ref()
            && known.tables == *tables
        {
            return Ok(known.head.clone());
        }
        let lead = "The current branch could not be read.";
        let (ended, name) =
            self.read(["symbolic-ref", "--quiet", "HEAD"]).output(16 * 1024).await?;
        let head = if ended.exit.success() {
            [b"ref: ", name.as_slice()].concat()
        } else {
            if ended.exit.code != Some(1) {
                ended.check(lead)?;
            }
            self.read(["rev-parse", "--verify", "HEAD"]).bytes(lead).await?
        };
        if let Some(tables) = tables {
            *self.own.table_head.lock() = Some(TableHead { tables, head: head.clone() });
        }
        Ok(head)
    }

    /// What Git is in the middle of here.
    pub async fn operation(&self) -> Result<Option<Operation>> {
        let git_dir = self.git_dir.clone();
        blocking(move || Ok(Operation::of(&git_dir))).await
    }

    /// A cache key for everything derived from this worktree's commits and
    /// index. `refs` are the full names of other refs the result depends on,
    /// such as the upstream. Costs a few file reads.
    pub async fn fingerprint(&self, refs: &[&str]) -> Result<Fingerprint> {
        let names: Vec<String> = refs.iter().map(|name| (*name).to_owned()).collect();
        let (git_dir, refs) = (self.git_dir.clone(), self.repository().refs().await?);
        let table_head = if refs.are_files() { None } else { Some(self.table_head().await?) };
        blocking(move || {
            let head = match table_head {
                Some(head) => head,
                None => read_small(&git_dir.join("HEAD"))?.unwrap_or_default(),
            };
            let mut parts = vec![head, index_version(&git_dir.join("index"))];
            parts.push(format!("{:?}", Operation::of(&git_dir)).into_bytes());
            let own = line(&parts[0]).strip_prefix(b"ref: ").map(String::from_utf8_lossy);
            for name in own.map(String::from).into_iter().chain(names) {
                let value = refs.find(&name)?.map(|id| id.to_string()).unwrap_or_default();
                parts.extend([name.into_bytes(), value.into_bytes()]);
            }
            Ok(Fingerprint(digest_hex(parts.iter().map(Vec::as_slice))))
        })
        .await
    }
}

/// Blocking.
pub(crate) fn read_head(git_dir: &Path, refs: &Refs) -> Result<Head> {
    let text = read_small(&git_dir.join("HEAD"))?.ok_or_else(|| {
        Error::not_found("The worktree no longer exists.").code("missing-directory")
    })?;
    parse_head(&text, refs)
}

fn parse_head(text: &[u8], refs: &Refs) -> Result<Head> {
    match line(text).strip_prefix(b"ref: ") {
        Some(name) => {
            let name = String::from_utf8_lossy(name).trim().to_owned();
            let commit = refs.find(&name)?;
            Ok(Head { branch: name.strip_prefix(HEADS).map(str::to_owned), commit })
        }
        None => Ok(Head { branch: None, commit: Oid::from_hex(text.trim_ascii()) }),
    }
}

/// The index ends with a checksum of itself, so two writes in one clock tick
/// still differ. `index.skipHash` leaves it zero; then the time has to do.
fn index_version(path: &Path) -> Vec<u8> {
    let Some(stamp) = Stamp::read(path) else { return Vec::new() };
    let mut checksum = Vec::new();
    if let Ok(mut file) = std::fs::File::open(path)
        && file.seek(SeekFrom::End(-20)).is_ok()
    {
        let _ = file.read_to_end(&mut checksum);
    }
    checksum.extend(format!("{stamp:?}").into_bytes());
    checksum
}
