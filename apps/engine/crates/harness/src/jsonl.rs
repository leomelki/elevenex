//! Blocking access to append-only agent logs. Only complete records advance
//! the bookmark. The adapters own branch selection and record semantics.

use crate::{Item, Timeline};
use base::{Error, Result};
use std::{
    fs::File,
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};

/// An entry can include multiple base64 images.
const LIMIT: u64 = 256 << 20;

pub struct Lines {
    file: BufReader<File>,
    offset: u64,
    line: Vec<u8>,
}

impl Lines {
    pub fn open(path: &Path, offset: u64) -> io::Result<Self> {
        let mut file = File::open(path)?;
        file.seek(SeekFrom::Start(offset))?;
        Ok(Self { file: BufReader::with_capacity(256 << 10, file), offset, line: Vec::new() })
    }

    pub fn offset(&self) -> u64 {
        self.offset
    }

    /// Keep what is buffered when walking a branch in file order.
    pub fn seek(&mut self, offset: u64) -> Result<()> {
        if self.offset != offset {
            let skip = i64::try_from(i128::from(offset) - i128::from(self.offset))
                .map_err(|_| Error::too_large("The saved conversation is too large."))?;
            self.file.seek_relative(skip)?;
            self.offset = offset;
        }
        Ok(())
    }

    pub fn read(&mut self) -> Result<Option<(u64, &[u8])>> {
        self.line.clear();
        let size = self.file.by_ref().take(LIMIT + 1).read_until(b'\n', &mut self.line)? as u64;
        if size > LIMIT {
            return Err(Error::too_large("A saved message is too large.").code("line-too-large"));
        }
        if self.line.last() != Some(&b'\n') {
            return Ok(None);
        }
        let start = self.offset;
        self.offset += size;
        Ok(Some((start, &self.line)))
    }
}

/// One projected item, possibly completing something shown earlier.
#[derive(Debug)]
pub struct Row {
    pub item: Item,
    pub replaces: bool,
}

impl From<Item> for Row {
    fn from(item: Item) -> Self {
        Self { item, replaces: false }
    }
}

pub fn apply(items: &mut Vec<Arc<Item>>, rows: Vec<Row>) {
    for row in rows {
        if row.replaces
            && let Some(place) = items.iter_mut().rev().find(|item| item.id == row.item.id)
        {
            *place = Arc::new(row.item);
        } else {
            items.push(Arc::new(row.item));
        }
    }
}

pub struct Bookmark<S> {
    pub path: PathBuf,
    pub offset: u64,
    pub state: S,
    modified: Option<SystemTime>,
    seam: Vec<u8>,
}

impl<S: Send + Sync + 'static> Bookmark<S> {
    pub fn unchanged(&self, length: u64, modified: Option<SystemTime>) -> bool {
        self.offset == length && self.modified == modified
    }
    pub fn continues(&self, length: u64) -> Result<bool> {
        Ok(length >= self.offset && seam(&self.path, self.offset)? == self.seam)
    }

    /// Within an epoch the log only grows. Its last complete byte is the revision.
    pub fn timeline(
        path: PathBuf,
        modified: Option<SystemTime>,
        offset: u64,
        state: S,
        items: Vec<Arc<Item>>,
        epoch: u64,
    ) -> Result<Arc<Timeline>> {
        let seam = seam(&path, offset)?;
        let bookmark = Box::new(Self { path, modified, offset, state, seam });
        Ok(Arc::new(Timeline { items, epoch, revision: offset, bookmark }))
    }
}

/// Detect a rewrite even when the file grew while it was away.
fn seam(path: &Path, offset: u64) -> Result<Vec<u8>> {
    let length = offset.min(64);
    let mut bytes = vec![0; length as usize];
    if length != 0 {
        let mut file = File::open(path)?;
        file.seek(SeekFrom::Start(offset - length))?;
        file.read_exact(&mut bytes)?;
    }
    Ok(bytes)
}
