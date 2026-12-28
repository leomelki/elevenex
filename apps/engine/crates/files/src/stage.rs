use crate::{
    Digest,
    fault::{Explain, blocking, explain},
};
use base::{Context, Error, Kind, Result};
use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use sha2::Sha256;
use std::{
    fs::File,
    io::Write,
    path::{Path, PathBuf},
    pin::pin,
    sync::Arc,
    time::Duration,
};
use tokio::sync::{Mutex, OnceCell, Semaphore};

/// Where uploads wait until they are complete.
///
/// Partial files stay out of the checkout, where `git add` would pick them up.
/// One request carries one file: if the connection breaks, nothing is left.
#[derive(Clone)]
pub struct Staging(Arc<Inner>);

struct Inner {
    folder: PathBuf,
    ready: OnceCell<()>,
    slots: Semaphore,
}

/// A complete upload. The file disappears with this value.
#[derive(Debug)]
pub struct Staged {
    path: PathBuf,
    pub size: u64,
    pub digest: Digest,
}

impl Staging {
    /// The most one file may hold.
    pub const LIMIT: u64 = 2 * 1024 * 1024 * 1024;
    const AT_ONCE: usize = 16;
    /// Longer than any pause of a connection that still works.
    const SILENCE: Duration = Duration::from_secs(60);

    /// `folder` belongs to this value alone. What a crash left there is removed
    /// before first use.
    pub fn new(folder: impl Into<PathBuf>) -> Self {
        let slots = Semaphore::new(Self::AT_ONCE);
        Self(Arc::new(Inner { folder: folder.into(), ready: OnceCell::new(), slots }))
    }

    /// Receive one file. `size`, when the sender declared it, must be met exactly.
    pub async fn receive<S, E>(&self, source: S, size: Option<u64>, limit: u64) -> Result<Staged>
    where
        S: Stream<Item = Result<Bytes, E>>,
        E: Into<Box<dyn std::error::Error + Send + Sync>>,
    {
        let too_large = || Error::too_large("This file is too large.").code("file-too-large");
        if size.is_some_and(|size| size > limit) {
            return Err(too_large());
        }
        let _slot = self.0.slots.try_acquire().map_err(|error| {
            Error::unavailable("Too many uploads are running. Try again in a moment.")
                .code("too-many-uploads")
                .source_error(error)
        })?;
        self.prepare().await?;
        let path = self.0.folder.join(base::hex_token(16));
        // Deletes the file on every early return below.
        let mut staged = Staged { path: path.clone(), size: 0, digest: Digest::of(b"") };
        let file = blocking(move || File::create_new(&path).explain()).await?;
        let written = Arc::new(Mutex::new((file, Sha256::default())));
        let mut source = pin!(source);
        loop {
            let next = tokio::time::timeout(Self::SILENCE, source.next()).await;
            let next = next.map_err(|_| {
                Error::timeout("The upload stopped sending data.").code("upload-stalled")
            })?;
            let Some(bytes) = next else { break };
            let bytes = bytes.context(Kind::Unavailable, "The upload was interrupted.")?;
            staged.size += bytes.len() as u64;
            if staged.size > size.unwrap_or(limit) {
                return Err(too_large());
            }
            let mut target = written.clone().lock_owned().await;
            blocking(move || {
                sha2::Digest::update(&mut target.1, &bytes);
                target.0.write_all(&bytes).explain()
            })
            .await?;
        }
        if size.is_some_and(|size| size != staged.size) {
            return Err(Error::invalid("The upload ended early.").code("upload-incomplete"));
        }
        staged.digest = Digest::finish(std::mem::take(&mut written.lock().await.1));
        Ok(staged)
    }

    async fn prepare(&self) -> Result<()> {
        let folder = self.0.folder.clone();
        self.0
            .ready
            .get_or_try_init(|| {
                blocking(move || {
                    match std::fs::remove_dir_all(&folder) {
                        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                            // Not worth failing an upload for. The space is found again later.
                            tracing::warn!(%error, "old uploads could not be removed");
                        }
                        _ => {}
                    }
                    create_private(&folder)
                })
            })
            .await
            .copied()
    }
}

impl Staged {
    pub(crate) fn open(&self) -> Result<File> {
        File::open(&self.path).explain()
    }
    /// Hand the file over by renaming it. Both places must be in the data directory.
    pub(crate) fn settle(self, target: &Path) -> Result<()> {
        File::options().write(true).open(&self.path).and_then(|file| file.sync_all()).explain()?;
        std::fs::rename(&self.path, target).map_err(explain)
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        // Fails when it was handed over, which is fine.
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Create a folder of ours that other accounts on the machine cannot read.
pub(crate) fn create_private(folder: &Path) -> Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(folder).explain()
}
