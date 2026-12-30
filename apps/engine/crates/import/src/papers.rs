//! Files: the documents agents published, and what people attached to messages.

use crate::earlier::{Paper, papers};
use base::{Context, Kind, Result, hex_token};
use base64::{Engine, prelude::BASE64_STANDARD};
use files::Digest;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{Value, json};
use std::{
    fs, io,
    path::{Path, PathBuf},
};
use store::{Connection, Outcome, Transaction, params};

/// A revision whose files are in place already.
pub struct Saved {
    paper: Paper,
    files: Value,
    bytes: usize,
}

#[derive(Default)]
pub struct Papers {
    pub saved: Vec<Saved>,
    /// Their contents could not be read.
    pub damaged: usize,
}

/// Put the contents of every document under `folder`, as `files::Artefacts`
/// keeps them: `<task>/saved/<digest>`. Rows follow later, so that there is no
/// row without its files. Blocking.
pub fn save(db: &Connection, tasks: &FxHashSet<i64>, folder: &Path) -> Result<Papers> {
    let mut found = Papers::default();
    papers(db, |mut paper| {
        if !tasks.contains(&paper.task) {
            return Ok(());
        }
        let Some(contents) = contents(&mut paper) else {
            found.damaged += 1;
            return Ok(());
        };
        let folder = folder.join(paper.task.to_string()).join("saved");
        fs::create_dir_all(&folder)
            .context(Kind::Unavailable, "The artefacts folder could not be created.")?;
        let mut files = Vec::with_capacity(contents.len());
        let mut size = 0;
        for (path, bytes) in contents {
            let digest = Digest::of(&bytes).to_string();
            keep(&folder.join(&digest), &bytes)?;
            files.push(json!({ "path": path, "digest": digest, "bytes": bytes.len() }));
            size += bytes.len();
        }
        found.saved.push(Saved { paper, files: files.into(), bytes: size });
        Ok(())
    })?;
    Ok(found)
}

/// The document first, then the other files of a bundle.
fn contents(paper: &mut Paper) -> Option<Vec<(String, Vec<u8>)>> {
    let content = std::mem::take(&mut paper.content);
    let bundle = std::mem::take(&mut paper.bundle);
    let name = match paper.format.as_str() {
        "html" => bundle["entryPage"].as_str().unwrap_or("index.html"),
        "markdown" => "document.md",
        "text" => "document.txt",
        "chart" => "chart.json",
        "image" => {
            let picture = BASE64_STANDARD.decode(content.split_once(";base64,")?.1).ok()?;
            return Some(vec![("picture".to_owned(), picture)]);
        }
        _ => return None,
    };
    let mut files = vec![(name.to_owned(), content.into_bytes())];
    for file in bundle["files"].as_array().into_iter().flatten() {
        let bytes = BASE64_STANDARD.decode(file["base64"].as_str()?).ok()?;
        files.push((file["path"].as_str()?.to_owned(), bytes));
    }
    Some(files)
}

/// The name of a file says what is in it, so one that exists is done.
fn keep(path: &Path, bytes: &[u8]) -> Result<()> {
    if fs::metadata(path).is_ok_and(|known| known.len() == bytes.len() as u64) {
        return Ok(());
    }
    let unfinished = path.with_file_name(format!("new-{}", hex_token(8)));
    let written = fs::write(&unfinished, bytes).and_then(|()| fs::rename(&unfinished, path));
    written.context(Kind::Unavailable, "An earlier artefact or attachment could not be saved.")
}

pub fn insert(db: &Transaction<'_>, papers: Vec<Saved>, tasks: &FxHashSet<i64>) -> Outcome<usize> {
    let mut revisions: FxHashMap<(i64, String), u32> = FxHashMap::default();
    let mut count = 0;
    for Saved { paper, files, bytes } in papers {
        if !tasks.contains(&paper.task) {
            continue;
        }
        let revision = revisions.entry((paper.task, paper.id.clone())).or_default();
        *revision += 1;
        let words = |value: &Value| {
            let texts = value.as_array().into_iter().flatten().filter_map(Value::as_str);
            json!(texts.collect::<Vec<_>>()).to_string()
        };
        let parts = paper.parts.as_array().into_iter().flatten().filter_map(|part| {
            Some(json!({ "id": part["id"].as_str()?, "label": part["label"].as_str()? }))
        });
        db.prepare_cached(
            "INSERT INTO artefact (seq, task_id, id, revision, session_id, title, folder, entry,
                                   format, label, parts, files, bytes, digest, created_at)
             VALUES (?1, ?2, ?3, ?4, (SELECT id FROM session WHERE id = ?5), ?6, ?7, ?8, ?9, ?10,
                     ?11, ?12, ?13, ?14, ?15)",
        )?
        .execute(params![
            paper.seq,
            paper.task,
            paper.id,
            *revision,
            paper.talk,
            paper.title,
            words(&paper.folder),
            paper.entry,
            paper.format,
            paper.label,
            json!(parts.collect::<Vec<_>>()).to_string(),
            files.to_string(),
            i64::try_from(bytes).unwrap_or(i64::MAX),
            paper.digest,
            paper.at,
        ])?;
        count += 1;
    }
    Ok(count)
}

#[derive(Default)]
pub struct Attachments {
    pub copied: usize,
    pub unreadable: usize,
}

/// Copy the attachments of these conversations: `<conversation>/<id>/<name>` in
/// both versions. The originals stay, because agents remember their paths. What
/// an attempt that was cut off has copied is there already. Blocking.
pub fn attachments(from: &Path, to: &Path, talks: &FxHashSet<i64>) -> Result<Attachments> {
    let mut found = Attachments::default();
    for talk in talks {
        let talk = talk.to_string();
        for upload in found.entries(&from.join(&talk)) {
            let folder = to.join(&talk).join(upload.file_name());
            for file in found.entries(&upload.path()) {
                // What was still being uploaded has a hidden name.
                let is_whole = !file.file_name().to_string_lossy().starts_with('.');
                if !is_whole || !file.file_type().is_ok_and(|kind| kind.is_file()) {
                    continue;
                }
                let copy = folder.join(file.file_name());
                let size = |of: io::Result<fs::Metadata>| of.ok().map(|known| known.len());
                let copied = size(fs::metadata(&copy));
                if copied.is_none() || copied != size(file.metadata()) {
                    let Some(bytes) = found.readable(&file.path(), fs::read) else { continue };
                    fs::create_dir_all(&folder).context(
                        Kind::Unavailable,
                        "The attachments folder could not be created.",
                    )?;
                    keep(&copy, &bytes)?;
                }
                found.copied += 1;
            }
        }
    }
    Ok(found)
}

impl Attachments {
    /// One that cannot be read is no reason to leave everything else behind.
    fn readable<T>(&mut self, path: &Path, read: fn(PathBuf) -> io::Result<T>) -> Option<T> {
        let read = read(path.to_owned());
        read.inspect_err(|error| {
            tracing::warn!(%error, ?path, "an attachment of an earlier message was not read");
            self.unreadable += 1;
        })
        .ok()
    }

    /// Nothing for a folder that does not exist, or is a file.
    fn entries(&mut self, folder: &Path) -> Vec<fs::DirEntry> {
        let entries = |folder| match fs::read_dir(folder) {
            Ok(entries) => entries.collect(),
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                Ok(Vec::new())
            }
            Err(error) => Err(error),
        };
        self.readable(folder, entries).unwrap_or_default()
    }
}
