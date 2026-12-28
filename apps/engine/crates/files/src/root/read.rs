use super::Root;
use crate::{
    Digest, TreePath, Version,
    fault::{Explain, blocking},
    path::is_private,
};
use base::{Error, Millis, Result};
use bytes::Bytes;
use serde::Serialize;
use std::{
    collections::BinaryHeap,
    fs::{File, Metadata},
    io::{ErrorKind, Read, Seek, SeekFrom},
    ops::Range,
    pin::Pin,
    sync::Arc,
    task::{self, Poll},
    time::{Duration, UNIX_EPOCH},
};
use tokio::sync::mpsc;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum What {
    File,
    Folder,
    /// A pipe, socket or device, or a link that leads nowhere we may go.
    Other,
}

impl What {
    pub(crate) fn of(metadata: &Metadata) -> Self {
        let kind = metadata.file_type();
        if kind.is_file() {
            Self::File
        } else if kind.is_dir() {
            Self::Folder
        } else {
            Self::Other
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stat {
    pub kind: What,
    /// Reached through a link. The rest describes what the link leads to.
    pub link: bool,
    pub size: u64,
    pub modified: Millis,
    pub created: Millis,
    pub readonly: bool,
    pub version: Version,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub kind: What,
    pub link: bool,
}

/// Part of a folder, sorted by name.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub entries: Vec<Entry>,
    /// Ask again with this name to continue.
    pub next: Option<String>,
}

/// A whole file, small enough to edit.
#[derive(Clone, Debug)]
pub struct Document {
    pub bytes: Bytes,
    pub digest: Digest,
    pub version: Version,
}

impl Document {
    pub const LIMIT: u64 = 8 * 1024 * 1024;
}

impl Listing {
    pub const LIMIT: usize = 2000;
}

/// An open file of any size. Keeps reading the same file even when its name is
/// given to another one.
#[derive(Debug)]
pub struct FileReader {
    file: File,
    pub size: u64,
    pub modified: Millis,
    pub version: Version,
}

impl Root {
    pub async fn stat(&self, place: &TreePath) -> Result<Stat> {
        let (root, place) = (self.clone(), place.clone());
        blocking(move || root.stat_now(&place)).await
    }

    pub(crate) fn stat_now(&self, place: &TreePath) -> Result<Stat> {
        let spot = self.find(place)?;
        let metadata = spot.stat().explain()?;
        Ok(Stat {
            kind: What::of(&metadata),
            link: spot.link,
            size: metadata.len(),
            modified: millis(metadata.modified()),
            created: millis(metadata.created()),
            readonly: metadata.permissions().readonly(),
            version: Version::of(&metadata),
        })
    }

    /// Up to `limit` names after `after`. Memory follows `limit`, not the folder.
    pub async fn list(
        &self,
        place: &TreePath,
        after: Option<String>,
        limit: usize,
    ) -> Result<Listing> {
        let (root, place) = (self.clone(), place.clone());
        let limit = limit.clamp(1, Listing::LIMIT);
        blocking(move || root.list_now(&place, after.as_deref(), limit)).await
    }

    fn list_now(&self, place: &TreePath, after: Option<&str>, limit: usize) -> Result<Listing> {
        let folder = self.folder(place)?;
        // The smallest names seen so far, largest on top. One extra tells
        // whether there is more.
        let mut kept: BinaryHeap<(String, What, bool)> = BinaryHeap::new();
        for entry in std::fs::read_dir(folder.path()).explain()? {
            let entry = entry.explain()?;
            // A name that is not text cannot be asked for either.
            let Ok(name) = entry.file_name().into_string() else { continue };
            if is_private(&name) || after.is_some_and(|after| name.as_str() <= after) {
                continue;
            }
            if kept.len() > limit {
                if kept.peek().is_some_and(|(largest, ..)| *largest <= name) {
                    continue;
                }
                kept.pop();
            }
            let Ok(kind) = entry.file_type() else { continue };
            let what = match kind {
                kind if kind.is_file() => What::File,
                kind if kind.is_dir() => What::Folder,
                _ => What::Other,
            };
            kept.push((name, what, kind.is_symlink()));
        }
        drop(folder);
        let more = kept.len() > limit;
        let mut kept = kept.into_sorted_vec();
        kept.truncate(limit);
        let entries: Vec<Entry> = kept
            .into_iter()
            .map(|(name, kind, link)| {
                let kind = if link { self.leads_to(place, &name) } else { kind };
                Entry { name, kind, link }
            })
            .collect();
        let next = entries.last().filter(|_| more).map(|last| last.name.clone());
        Ok(Listing { entries, next })
    }

    fn leads_to(&self, folder: &TreePath, link: &str) -> What {
        let target = folder.join(link).and_then(|place| self.find(&place));
        target.ok().and_then(|spot| spot.stat().ok()).map_or(What::Other, |found| What::of(&found))
    }

    /// Open for reading, in ranges or from start to end.
    pub async fn reader(&self, place: &TreePath) -> Result<FileReader> {
        let (root, place) = (self.clone(), place.clone());
        blocking(move || root.reader_now(&place)).await
    }

    pub(crate) fn reader_now(&self, place: &TreePath) -> Result<FileReader> {
        let spot = self.find(place)?;
        let not_a_file = || Error::conflict("This is not a file.").code("not-a-file");
        let name = spot.name.as_deref().ok_or_else(not_a_file)?;
        let (file, metadata) = match spot.folder.open(name) {
            // Windows reports a folder opened as a file as "access denied".
            Err(error) if error.kind() == ErrorKind::PermissionDenied => {
                let folder = spot.stat().is_ok_and(|found| found.is_dir());
                return Err(if folder { not_a_file() } else { crate::fault::explain(error) });
            }
            opened => opened.explain()?,
        };
        if !metadata.is_file() {
            return Err(not_a_file());
        }
        Ok(FileReader {
            size: metadata.len(),
            modified: millis(metadata.modified()),
            version: Version::of(&metadata),
            file,
        })
    }

    /// Read a file of at most [`Document::LIMIT`] bytes, whole and consistent.
    pub async fn read(&self, place: &TreePath) -> Result<Document> {
        let (root, place) = (self.clone(), place.clone());
        blocking(move || root.read_now(&place, Document::LIMIT)).await
    }

    pub(crate) fn read_now(&self, place: &TreePath, limit: u64) -> Result<Document> {
        // A build or a formatter is usually done with a file within moments.
        for wait in [5, 20, 80] {
            match self.reader_now(place)?.whole(limit) {
                Err(error) if error.has_code("file-changing") => {
                    std::thread::sleep(Duration::from_millis(wait));
                }
                outcome => return outcome,
            }
        }
        self.reader_now(place)?.whole(limit)
    }
}

impl FileReader {
    pub(crate) fn whole(mut self, limit: u64) -> Result<Document> {
        if self.size > limit {
            return Err(
                Error::too_large("This file is too large to open here.").code("file-too-large")
            );
        }
        let mut bytes = Vec::with_capacity(self.size as usize + 1);
        self.file.seek(SeekFrom::Start(0)).explain()?;
        // Read one byte past the expected end to notice a file that grew.
        (&mut self.file).take(self.size + 1).read_to_end(&mut bytes).explain()?;
        if bytes.len() as u64 != self.size || !self.is_unchanged()? {
            return Err(changing());
        }
        let digest = Digest::of(&bytes);
        Ok(Document { bytes: bytes.into(), digest, version: self.version })
    }

    fn is_unchanged(&self) -> Result<bool> {
        Ok(Version::of(&self.file.metadata().explain()?) == self.version)
    }

    /// The first bytes, for recognizing what kind of file this is.
    pub(crate) fn start(&mut self) -> Result<Vec<u8>> {
        let mut start = Vec::with_capacity(32);
        self.file.seek(SeekFrom::Start(0)).explain()?;
        (&mut self.file).take(32).read_to_end(&mut start).explain()?;
        Ok(start)
    }

    /// Copy contents and, where they exist, permissions: scripts stay executable.
    pub(crate) fn copy_to(&self, mut target: &File) -> Result<()> {
        // Clones the blocks instead where the file system can.
        std::io::copy(&mut &self.file, &mut target).explain()?;
        if !self.is_unchanged()? {
            return Err(changing());
        }
        if cfg!(unix) {
            let permissions = self.file.metadata().explain()?.permissions();
            target.set_permissions(permissions).explain()?;
        }
        Ok(())
    }

    /// Send `range` in pieces, reading one ahead. The range is cut to the size of
    /// the file. If the file changes on the way, the last item is an error, so a
    /// mixture of two versions is never taken for the whole.
    pub fn stream(self, range: Range<u64>) -> Chunks {
        const PIECE: u64 = 256 * 1024;
        let (sender, pieces) = mpsc::channel(1);
        let end = range.end.min(self.size);
        let start = range.start.min(end);
        let shared = Arc::new(self);
        tokio::task::spawn_blocking(move || {
            let send = || -> Result<()> {
                let mut file = &shared.file;
                file.seek(SeekFrom::Start(start)).explain()?;
                let mut left = end - start;
                while left > 0 {
                    let mut piece = Vec::with_capacity(left.min(PIECE) as usize);
                    file.take(left.min(PIECE)).read_to_end(&mut piece).explain()?;
                    left -= piece.len() as u64;
                    if piece.is_empty() || (left == 0 && !shared.is_unchanged()?) {
                        return Err(changing());
                    }
                    if sender.blocking_send(Ok(piece.into())).is_err() {
                        // The reader went away.
                        return Ok(());
                    }
                }
                Ok(())
            };
            if let Err(error) = send() {
                let _ = sender.blocking_send(Err(error));
            }
        });
        Chunks(pieces)
    }
}

/// Pieces of a file. Dropping it stops the reading.
pub struct Chunks(mpsc::Receiver<Result<Bytes>>);

impl futures_util::Stream for Chunks {
    type Item = Result<Bytes>;
    fn poll_next(mut self: Pin<&mut Self>, cx: &mut task::Context<'_>) -> Poll<Option<Self::Item>> {
        self.0.poll_recv(cx)
    }
}

fn changing() -> Error {
    Error::conflict("This file is being written right now. Try again.").code("file-changing")
}

fn millis(time: std::io::Result<std::time::SystemTime>) -> Millis {
    let since = time.ok().and_then(|time| time.duration_since(UNIX_EPOCH).ok()).unwrap_or_default();
    Millis(i64::try_from(since.as_millis()).unwrap_or(i64::MAX))
}
