use super::SavedFile;
use crate::{
    Digest,
    fault::{Explain, blocking},
    stage::create_private,
};
use base::{Error, Result};
use bytes::Bytes;
use std::{collections::HashSet, fs, io::Write, path::PathBuf};

/// The saved files of one task's artefacts, each stored once under its digest.
///
/// A file is complete and on disk before its name exists, and never changes
/// afterwards. A revision is recorded only after its files are here, so a crash
/// can leave a file nobody refers to, but no reference without a file.
pub struct Blobs(PathBuf);

impl Blobs {
    pub fn new(folder: PathBuf) -> Self {
        Self(folder)
    }

    pub async fn put(&self, files: Vec<(String, Bytes)>) -> Result<Vec<SavedFile>> {
        let folder = self.0.clone();
        blocking(move || {
            create_private(&folder)?;
            let mut added = false;
            let stored = files.into_iter().map(|(name, bytes)| {
                let digest = Digest::of(&bytes);
                let file = SavedFile { path: name, digest, bytes: bytes.len() as u64 };
                let path = folder.join(digest.to_string());
                // Compared in full: a damaged file is replaced by a good one.
                if fs::read(&path).is_ok_and(|saved| saved == bytes) {
                    return Ok(file);
                }
                let unfinished = folder.join(format!("new-{}", base::hex_token(8)));
                let written = fs::File::create_new(&unfinished)
                    .and_then(|mut file| file.write_all(&bytes).and_then(|()| file.sync_all()))
                    .and_then(|()| fs::rename(&unfinished, &path));
                if written.is_err() {
                    let _ = fs::remove_file(&unfinished);
                }
                written.explain()?;
                added = true;
                Ok(file)
            });
            let stored = stored.collect::<Result<Vec<_>>>()?;
            #[cfg(unix)]
            if added {
                fs::File::open(&folder).and_then(|folder| folder.sync_all()).explain()?;
            }
            let _ = added;
            Ok(stored)
        })
        .await
    }

    pub async fn get(&self, digest: Digest) -> Result<Bytes> {
        let path = self.0.join(digest.to_string());
        blocking(move || {
            let damaged = || {
                Error::internal("The saved contents of this artefact are damaged.")
                    .code("artefact-damaged")
            };
            let bytes = fs::read(path).map_err(|error| damaged().source_error(error))?;
            if Digest::of(&bytes) == digest { Ok(bytes.into()) } else { Err(damaged()) }
        })
        .await
    }

    /// Remove every file that is not in `used`. Only while nothing is being saved.
    pub async fn sweep(&self, used: HashSet<String>) -> Result<()> {
        let folder = self.0.clone();
        blocking(move || {
            for entry in fs::read_dir(folder).into_iter().flatten().filter_map(Result::ok) {
                if entry.file_name().to_str().is_none_or(|name| !used.contains(name)) {
                    let _ = fs::remove_file(entry.path());
                }
            }
            Ok(())
        })
        .await
    }
}
