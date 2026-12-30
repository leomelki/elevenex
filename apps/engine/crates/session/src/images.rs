//! Images of prompts that are not settled yet.
//!
//! They are megabytes each, so they live in files next to the database and the
//! row only names them. One directory belongs to one prompt and goes with it.

use base::{Context, Error, Kind, Result};
use base64::{Engine, prelude::BASE64_STANDARD};
use harness::PromptImage;
use rustc_hash::FxHashSet;
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::task::spawn_blocking;

const IMAGES: usize = 20;
const IMAGE_BYTES: usize = 32 << 20;

#[derive(Clone)]
pub(crate) struct Images(Arc<Path>);

impl Images {
    pub fn new(data: &Path) -> Self {
        Self(data.join("prompt-images").into())
    }

    pub fn path(&self, file: &str) -> PathBuf {
        self.0.join(file)
    }

    /// Write them and return the type and file name of each. The directory name
    /// includes the content, so a conflicting send cannot replace them.
    pub async fn save(
        &self,
        id: &str,
        digest: &str,
        images: Vec<PromptImage>,
    ) -> Result<Vec<(Arc<str>, String)>> {
        if images.is_empty() {
            return Ok(vec![]);
        }
        let size: usize = images.iter().map(|image| image.data.len() / 4 * 3).sum();
        if images.len() > IMAGES || size > IMAGE_BYTES {
            return Err(Error::too_large("Attach at most 20 images and 32 MB.").code("prompt-size"));
        }
        let directory = format!("{id}.{}", &digest[..12]);
        let files = (0..images.len()).map(|n| format!("{directory}/{n}"));
        let refs = images.iter().map(|image| image.mime.clone()).zip(files).collect();
        let (root, unique) = (self.0.clone(), base::hex_token(4));
        spawn_blocking(move || {
            let (target, partial) =
                (root.join(&directory), root.join(format!("{directory}.{unique}")));
            if target.exists() {
                return Ok(());
            }
            let write = || -> Result<()> {
                fs::create_dir_all(&partial)?;
                for (n, image) in images.iter().enumerate() {
                    let bytes = BASE64_STANDARD
                        .decode(image.data.as_bytes())
                        .context(Kind::Invalid, "An attached image is damaged.")?;
                    fs::write(partial.join(n.to_string()), bytes)?;
                }
                Ok(())
            };
            // Complete or absent: a reader never sees half of them.
            let saved = write().and_then(|()| match fs::rename(&partial, &target) {
                Err(_) if target.exists() => Ok(()),
                renamed => Ok(renamed?),
            });
            if partial.exists() {
                let _ = fs::remove_dir_all(&partial);
            }
            saved
        })
        .await
        .context(Kind::Internal, "The images could not be saved.")??;
        Ok(refs)
    }

    pub async fn load(images: Arc<[crate::QueuedImage]>) -> Result<Vec<PromptImage>> {
        if images.is_empty() {
            return Ok(vec![]);
        }
        spawn_blocking(move || {
            let read = |image: &crate::QueuedImage| -> Result<PromptImage> {
                let bytes = fs::read(&image.path)
                    .context(Kind::NotFound, "An attached image is no longer available.")?;
                Ok(PromptImage {
                    mime: image.mime.clone(),
                    data: BASE64_STANDARD.encode(bytes).into(),
                })
            };
            images.iter().map(read).collect()
        })
        .await
        .context(Kind::Internal, "The images could not be read.")?
    }

    /// The prompt is settled. Failing to delete is harmless: the next start
    /// sweeps what no prompt refers to.
    pub fn discard(images: &[crate::QueuedImage]) {
        let Some(directory) = images.first().and_then(|image| image.path.parent()) else { return };
        let directory = directory.to_owned();
        drop(spawn_blocking(move || fs::remove_dir_all(directory)));
    }

    /// Delete everything that no open prompt refers to.
    pub async fn sweep(&self, open: FxHashSet<PathBuf>) {
        let root = self.0.clone();
        let sweep = move || -> io::Result<()> {
            for entry in fs::read_dir(root)? {
                let path = entry?.path();
                if !open.contains(&path) {
                    fs::remove_dir_all(path)?;
                }
            }
            Ok(())
        };
        match spawn_blocking(sweep).await {
            Ok(Err(error)) if error.kind() != io::ErrorKind::NotFound => {
                tracing::warn!(%error, "could not clear images of old prompts");
            }
            _ => {}
        }
    }
}
