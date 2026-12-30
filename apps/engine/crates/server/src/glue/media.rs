//! Pictures and videos that conversations mention.

use base::{Error, Result, SessionId};
use bytes::{Bytes, BytesMut};
use chat::MediaFile;
use files::{Attachments, MediaSources, Root};
use futures_util::StreamExt;
use harness::Later;
use session::{Sessions, Workplace};
use std::{
    borrow::Cow,
    path::{Path, PathBuf},
    sync::Arc,
};

/// What one reply can carry.
const LARGEST: u64 = 20 << 20;

pub struct MediaIn {
    pub sessions: Sessions,
    pub workplace: Arc<dyn Workplace>,
    pub attachments: Attachments,
    /// Folders in which agents leave pictures they made.
    pub pictures: Vec<PathBuf>,
    /// Where messages say that their attachments are, and where those are now.
    pub moved: Option<(PathBuf, PathBuf)>,
}

impl MediaIn {
    async fn sources(&self, session: SessionId) -> Result<MediaSources> {
        let task = self.sessions.row(session).await?.task;
        let checkout = Root::open(self.workplace.place(task).await?.cwd).await?;
        let mut pictures = Vec::new();
        for folder in &self.pictures {
            // Most machines have only some of the agents.
            pictures.extend(Root::open(folder).await.ok());
        }
        Ok(MediaSources { checkout, attachments: self.attachments.root(session).await?, pictures })
    }

    /// The attachments of an earlier version were copied. What was said about
    /// them was not changed.
    fn now<'a>(&self, reference: &'a str) -> Cow<'a, str> {
        let now = self.moved.as_ref().and_then(|(before, now)| {
            let below = Path::new(reference).strip_prefix(before).ok()?;
            now.join(below).into_os_string().into_string().ok()
        });
        now.map_or(Cow::Borrowed(reference), Cow::Owned)
    }

    async fn read(&self, session: SessionId, reference: &str) -> Result<MediaFile> {
        let media = self.sources(session).await?.open(&self.now(reference)).await?;
        let size = media.file.size;
        if size > LARGEST {
            return Err(Error::too_large("This file is too large to show here.").code("too-large"));
        }
        let mut bytes = BytesMut::with_capacity(size as usize);
        let mut pieces = media.file.stream(0..size);
        while let Some(piece) = pieces.next().await {
            bytes.extend_from_slice(&piece?);
        }
        Ok(MediaFile { content_type: media.content_type, bytes: Bytes::from(bytes) })
    }
}

impl chat::MediaFiles for MediaIn {
    fn open(&self, session: SessionId, reference: String) -> Later<'_, Result<MediaFile>> {
        Box::pin(async move { self.read(session, &reference).await })
    }
}
