//! Object contents through a few long-lived `git cat-file` processes.

use crate::{Oid, Repository, failure};
use base::{Error, Life, Result};
use bytes::{Bytes, BytesMut};
use parking_lot::Mutex;
use proc::{Child, StderrTail};
use std::{
    fmt::Write as _,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout},
    time::Instant,
};

#[derive(Clone, Debug)]
pub struct Object {
    pub size: u64,
    /// `None` when the object is larger than was asked for.
    pub bytes: Option<Bytes>,
}

/// Idle readers. A request takes one or starts one, and returns it only after
/// reading a complete answer; a cancelled request therefore ends its process
/// instead of leaving half an answer for the next one.
#[derive(Default)]
pub(crate) struct Objects {
    idle: Arc<Mutex<Idle>>,
    /// Rises when a store of objects appears that older readers do not know.
    stores: Arc<AtomicU64>,
}

#[derive(Default)]
struct Idle {
    readers: Vec<(Reader, Instant)>,
    /// A task is running that ends readers nobody uses.
    swept: bool,
}

/// An idle reader keeps pack files open, which stops `git gc` from deleting
/// them on Windows. It goes soon after the last question.
const IDLE: Duration = Duration::from_secs(5);
const IDLE_READERS: usize = 4;
const ANSWER: Duration = Duration::from_secs(120);

struct Reader {
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    errors: StderrTail,
    /// Knows `info`, so that a large object can be refused without reading it.
    sizes_first: bool,
    stores: u64,
    _child: Child,
}

impl Repository {
    /// Read objects in one exchange, in order. `None` for one that does not
    /// exist. Contents above `limit` bytes are left out.
    pub async fn objects(&self, ids: &[Oid], limit: u64) -> Result<Vec<Option<Object>>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let objects = &self.repo.objects;
        let mut reader = match objects.take() {
            Some(reader) => reader,
            None => self.start_reader().await?,
        };
        let read = tokio::time::timeout(ANSWER, reader.read(ids, limit)).await;
        let found = read.unwrap_or_else(|_| {
            Err(Error::timeout("Reading from the repository took too long.").code("git-timeout"))
        })?;
        objects.give_back(reader, &self.repo.host.life);
        Ok(found)
    }

    async fn start_reader(&self) -> Result<Reader> {
        let sizes_first = self.repo.toolchain.since(36);
        let mode = if sizes_first { "--batch-command" } else { "--batch" };
        let stores = self.repo.objects.stores.load(Ordering::Acquire);
        let call = self.with_snapshots(self.read(["cat-file", mode])).await;
        let mut child = call.into_spec().spawn()?;
        let missing = || Error::internal("Git started without its pipes.");
        let errors = StderrTail::default();
        self.repo.host.life.spawn(errors.drain(child.stderr.take().ok_or_else(missing)?));
        Ok(Reader {
            stdin: child.stdin.take().ok_or_else(missing)?,
            stdout: BufReader::with_capacity(64 * 1024, child.stdout.take().ok_or_else(missing)?),
            errors,
            sizes_first,
            stores,
            _child: child,
        })
    }
}

impl Objects {
    fn take(&self) -> Option<Reader> {
        self.idle.lock().readers.pop().map(|(reader, _)| reader)
    }

    fn give_back(&self, reader: Reader, life: &Life) {
        if reader.stores != self.stores.load(Ordering::Acquire) {
            return;
        }
        let mut idle = self.idle.lock();
        if idle.readers.len() >= IDLE_READERS {
            return;
        }
        idle.readers.push((reader, Instant::now()));
        if std::mem::replace(&mut idle.swept, true) {
            return;
        }
        let (idle, ending) = (Arc::downgrade(&self.idle), life.clone());
        life.spawn_graceful(async move {
            loop {
                let ended = tokio::time::timeout(IDLE, ending.until_end()).await.is_ok();
                let Some(idle) = idle.upgrade() else { return };
                let mut idle = idle.lock();
                idle.readers.retain(|(_, since)| !ended && since.elapsed() < IDLE);
                if idle.readers.is_empty() {
                    idle.swept = false;
                    return;
                }
            }
        });
    }

    /// Readers started before a store of objects existed cannot see it.
    pub fn store_added(&self) {
        self.stores.fetch_add(1, Ordering::AcqRel);
        self.idle.lock().readers.clear();
    }
}

impl Reader {
    async fn read(&mut self, ids: &[Oid], limit: u64) -> Result<Vec<Option<Object>>> {
        // Bounded rounds, so that neither side fills its pipe while the other
        // still writes: a question is at most 74 bytes.
        let mut found = Vec::with_capacity(ids.len());
        for ids in ids.chunks(256) {
            if !self.sizes_first {
                self.ask(ids.iter().map(|id| (id, ""))).await?;
                for _ in ids {
                    found.push(self.answer(limit, true).await?);
                }
                continue;
            }
            self.ask(ids.iter().map(|id| (id, "info "))).await?;
            let start = found.len();
            for _ in ids {
                found.push(self.answer(limit, false).await?);
            }
            let wanted: Vec<usize> = (start..found.len())
                .filter(|at| found[*at].as_ref().is_some_and(|object| object.size <= limit))
                .collect();
            self.ask(wanted.iter().map(|at| (&ids[at - start], "contents "))).await?;
            for at in wanted {
                found[at] = self.answer(limit, true).await?;
            }
        }
        Ok(found)
    }

    async fn ask(&mut self, questions: impl Iterator<Item = (&Oid, &str)>) -> Result<()> {
        let mut text = String::new();
        for (id, command) in questions {
            let _ = writeln!(text, "{command}{id}");
        }
        let sent = self.stdin.write_all(text.as_bytes()).await;
        sent.map_err(|error| self.lost().source_error(error))
    }

    /// `<id> <type> <size>`, then the contents if they were asked for.
    async fn answer(&mut self, limit: u64, contents: bool) -> Result<Option<Object>> {
        let mut header = String::new();
        let read = self.stdout.read_line(&mut header).await?;
        if read == 0 {
            return Err(self.lost());
        }
        let mut words = header.split_ascii_whitespace().skip(1);
        let (kind, size) = (words.next(), words.next().and_then(|size| size.parse().ok()));
        if kind == Some("missing") {
            return Ok(None);
        }
        let Some(size) = size else {
            return Err(Error::internal("Git answered in an unexpected way.").source_error(header));
        };
        if !contents {
            return Ok(Some(Object { size, bytes: None }));
        }
        let bytes = if size <= limit {
            let mut bytes = BytesMut::zeroed(usize::try_from(size).unwrap_or(usize::MAX));
            self.stdout.read_exact(&mut bytes).await?;
            Some(bytes.freeze())
        } else {
            let mut rest = (&mut self.stdout).take(size);
            tokio::io::copy(&mut rest, &mut tokio::io::sink()).await?;
            None
        };
        self.stdout.read_u8().await?;
        Ok(Some(Object { size, bytes }))
    }

    fn lost(&self) -> Error {
        failure::explain("The repository's contents could not be read.", &self.errors.text())
    }
}
