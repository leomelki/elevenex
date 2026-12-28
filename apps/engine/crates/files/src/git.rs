use base::Result;
use bytes::Bytes;
use std::{path::Path, pin::Pin};

/// The two facts about a checkout that only Git can give. Whoever owns Git
/// implements this; paths are relative to `root` and use `/`.
pub trait GitFiles: Send + Sync + 'static {
    /// Names of files, each followed by a NUL, in any order. Leave out entries
    /// that a sparse checkout keeps off the disk. Files that are tracked but
    /// deleted, and duplicates, are fine.
    ///
    /// That is `git ls-files -z` with `-t` to recognize sparse entries (`S`).
    fn files<'a>(&'a self, root: &'a Path, pick: Pick<'a>) -> Answer<'a, Bytes>;

    /// Which of `paths` Git ignores. A path need not exist. A tracked file is
    /// never ignored, and neither is a folder with a tracked file in it.
    ///
    /// That is `git check-ignore -z --stdin --no-index`, minus what
    /// `git ls-files -z -- <the ignored ones>` still finds. Without
    /// `--no-index`, Git compares every path with the whole index.
    fn ignored<'a>(&'a self, root: &'a Path, paths: &'a [String]) -> Answer<'a, Vec<String>>;
}

#[derive(Clone, Copy, Debug)]
pub enum Pick<'a> {
    /// `--cached`. Quick at any size.
    Tracked,
    /// `--others --exclude-standard`. Has to look at every folder.
    Untracked,
    /// Both, below these folders only. Take the names literally, not as patterns.
    Within(&'a [String]),
}

pub type Answer<'a, T> = Pin<Box<dyn Future<Output = Result<T>> + Send + 'a>>;
