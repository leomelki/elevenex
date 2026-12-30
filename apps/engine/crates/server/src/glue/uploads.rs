//! Files that people attach to messages.

use super::parts::{Parts, interrupted};
use base::{Error, Life, Result, SessionId};
use base64::{Engine, prelude::BASE64_STANDARD};
use files::{Attachment, Attachments};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use std::{path::PathBuf, sync::Arc};

/// Files being received at once, on all windows together.
const MOST: usize = 32;

/// `ChatAttachmentUpload`.
#[derive(Deserialize)]
pub struct Piece {
    /// Chosen by the window, the same for all parts of a file.
    id: String,
    name: String,
    size: u64,
    offset: u64,
    /// Base64.
    data: String,
}

/// `ChatAttachmentReceipt`.
#[derive(Serialize)]
pub struct Receipt {
    id: String,
    offset: u64,
    /// Once the file is complete.
    path: Option<PathBuf>,
}

#[derive(Clone)]
pub struct Uploads(Arc<Inner>);

struct Inner {
    life: Life,
    attachments: Attachments,
    /// `None` while a part is being taken.
    open: Mutex<FxHashMap<Key, Option<Upload>>>,
}
type Key = (SessionId, String);

struct Upload {
    name: String,
    parts: Parts<Attachment>,
}

impl Uploads {
    pub fn new(life: &Life, attachments: Attachments) -> Self {
        Self(Arc::new(Inner { life: life.clone(), attachments, open: Mutex::default() }))
    }

    /// The conversation is one the caller may write in.
    pub async fn take(&self, session: SessionId, piece: Piece) -> Result<Receipt> {
        let Piece { id, name, size, offset, data } = piece;
        let invalid = || Error::invalid("Invalid attachment.");
        let bytes = BASE64_STANDARD.decode(data).map_err(|error| invalid().source_error(error))?;
        if id.len() > 64 || name.is_empty() || name.len() > 1024 {
            return Err(invalid());
        }
        if size > Attachments::LIMIT {
            return Err(Error::too_large("Attach files of at most 20 MB.").code("file-too-large"));
        }
        let key = (session, id.clone());
        let Upload { name, parts } = self.begin(&key, name, size, offset)?;
        // From here on the entry is ours. Whatever happens, it is not left
        // behind as one that is busy forever.
        let _entry = Busy { all: &self.0.open, key: &key };
        let parts = parts.add(offset, bytes).await?;
        let offset = parts.offset();
        if offset < size {
            self.0.open.lock().insert(key.clone(), Some(Upload { name, parts }));
            return Ok(Receipt { id, offset, path: None });
        }
        Ok(Receipt { id, offset, path: Some(parts.finish().await?.path) })
    }

    fn begin(&self, key: &Key, name: String, size: u64, offset: u64) -> Result<Upload> {
        let mut open = self.0.open.lock();
        if let Some(entry) = open.get_mut(key) {
            let same = |upload: &mut Upload| {
                upload.parts.offset() == offset
                    && upload.parts.size() == size
                    && upload.name == name
            };
            return entry.take_if(same).ok_or_else(interrupted);
        }
        if offset != 0 {
            return Err(interrupted());
        }
        open.retain(|_, entry| entry.as_ref().is_none_or(|upload| !upload.parts.is_over()));
        if open.len() >= MOST {
            return Err(Error::unavailable("Too many files are being uploaded.").code("busy"));
        }
        let (attachments, session, saved_as) = (self.0.attachments.clone(), key.0, name.clone());
        let parts = Parts::begin(&self.0.life, size, move |source| async move {
            attachments.add(session, &saved_as, source, Some(size)).await
        });
        open.insert(key.clone(), None);
        Ok(Upload { name, parts })
    }
}

/// Removes the entry unless the upload was put back into it.
struct Busy<'a> {
    all: &'a Mutex<FxHashMap<Key, Option<Upload>>>,
    key: &'a Key,
}
impl Drop for Busy<'_> {
    fn drop(&mut self) {
        let mut all = self.all.lock();
        if all.get(self.key).is_some_and(Option::is_none) {
            all.remove(self.key);
        }
    }
}
