use super::{Expected, Root, What};
use crate::{
    TreePath, Version,
    fault::{Explain, blocking},
    stage::Staged,
};
use base::{Error, Result};
use serde::Serialize;
use std::io;

/// Enough for any folder a person copies by hand. Whole repositories are not.
const MOST_ENTRIES: usize = 10_000;
const DEEPEST: usize = 64;

/// The outcome of a copy. Files finished before an error are kept.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Copied {
    pub files: usize,
    pub bytes: u64,
    /// Links, devices and Git's own files, which are never copied.
    pub skipped: usize,
}

impl Root {
    /// Publish an upload at `place`, as one step.
    pub async fn put(
        &self,
        place: &TreePath,
        staged: Staged,
        expected: Expected,
    ) -> Result<Version> {
        let (root, place) = (self.clone(), place.clone());
        blocking(move || {
            let mut source = staged.open()?;
            root.put_now(&place, &expected, |mut file| {
                io::copy(&mut source, &mut file).explain().map(drop)
            })
        })
        .await
    }

    /// Copy a file or a folder to a free name, here or in another granted folder.
    /// Dropping the returned future lets the entry being copied finish.
    pub async fn copy(&self, from: &TreePath, target: &Root, to: &TreePath) -> Result<Copied> {
        let mut copied = Copied::default();
        let kind = self.stat(from).await?.kind;
        if kind != What::Folder {
            copied.bytes = self.copy_file(from, target, to).await?;
            copied.files = 1;
            return Ok(copied);
        }
        let same_tree = self.real() == target.real();
        if same_tree && to.is_within(from) {
            return Err(
                Error::invalid("A folder cannot be copied into itself.").code("invalid-path")
            );
        }
        if !target.create_folder(to).await? {
            return Err(crate::fault::explain(io::ErrorKind::AlreadyExists.into()));
        }
        let mut folders = vec![(from.clone(), to.clone(), 0)];
        let mut seen = 0;
        while let Some((from, to, depth)) = folders.pop() {
            let mut after = None;
            loop {
                let page = self.list(&from, after, 500).await?;
                for entry in page.entries {
                    seen += 1;
                    if seen > MOST_ENTRIES || depth > DEEPEST {
                        return Err(Error::too_large("This folder is too large to copy here.")
                            .code("too-many-files"));
                    }
                    let (from, to) = (from.join(&entry.name)?, to.join(&entry.name)?);
                    match entry.kind {
                        _ if entry.link => copied.skipped += 1,
                        What::Folder => {
                            target.create_folder(&to).await?;
                            folders.push((from, to, depth + 1));
                        }
                        What::File => {
                            copied.bytes += self.copy_file(&from, target, &to).await?;
                            copied.files += 1;
                        }
                        What::Other => copied.skipped += 1,
                    }
                }
                after = page.next;
                if after.is_none() {
                    break;
                }
            }
        }
        Ok(copied)
    }

    async fn copy_file(&self, from: &TreePath, target: &Root, to: &TreePath) -> Result<u64> {
        let (source, target) = (self.clone(), target.clone());
        let (from, to) = (from.clone(), to.clone());
        blocking(move || {
            let reader = source.reader_now(&from)?;
            target.put_now(&to, &Expected::Nothing, |file| reader.copy_to(file))?;
            Ok(reader.size)
        })
        .await
    }
}
