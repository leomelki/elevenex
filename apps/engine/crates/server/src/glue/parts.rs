//! A file that arrives in parts, one request each, as one stream.

use base::{Error, Life, Result};
use bytes::Bytes;
use futures_util::stream::{self, BoxStream};
use std::convert::Infallible;
use tokio::{sync::mpsc, task::JoinHandle};

/// What receives a file.
pub type Source = BoxStream<'static, Result<Bytes, Infallible>>;

/// The sending end. Dropping it early makes the receiver fail.
pub struct Parts<T> {
    size: u64,
    offset: u64,
    parts: mpsc::Sender<Bytes>,
    file: JoinHandle<Option<Result<T>>>,
}

pub fn interrupted() -> Error {
    Error::conflict("The upload was interrupted. Choose the file again.").code("upload-changed")
}

impl<T: Send + 'static> Parts<T> {
    /// `receive` gives up by itself when no part comes for a while.
    pub fn begin<F>(life: &Life, size: u64, receive: impl FnOnce(Source) -> F) -> Self
    where
        F: Future<Output = Result<T>> + Send + 'static,
    {
        let (parts, source) = mpsc::channel(1);
        let source = stream::unfold(source, |mut source: mpsc::Receiver<Bytes>| async move {
            Some((Ok(source.recv().await?), source))
        });
        let file = life.spawn(receive(Box::pin(source)));
        Self { size, offset: 0, parts, file }
    }

    pub fn size(&self) -> u64 {
        self.size
    }
    pub fn offset(&self) -> u64 {
        self.offset
    }
    pub fn is_over(&self) -> bool {
        self.file.is_finished()
    }

    /// Give it back with the part taken, or say why the file has failed.
    pub async fn add(mut self, offset: u64, bytes: Vec<u8>) -> Result<Self> {
        let end = offset.saturating_add(bytes.len() as u64);
        if offset != self.offset || end > self.size || (bytes.is_empty() && self.size > 0) {
            return Err(interrupted());
        }
        if !bytes.is_empty() && self.parts.send(bytes.into()).await.is_err() {
            return Err(match self.file.await {
                Ok(Some(Err(error))) => error,
                _ => interrupted(),
            });
        }
        self.offset = end;
        Ok(self)
    }

    /// The whole file. Fails if a part is missing.
    pub async fn finish(self) -> Result<T> {
        drop(self.parts);
        self.file.await.ok().flatten().unwrap_or_else(|| Err(interrupted()))
    }
}
