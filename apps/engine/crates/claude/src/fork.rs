//! A copy of a conversation up to a point.
//!
//! The copy is what `claude --fork-session` makes: the same messages with the
//! same ids under a new conversation id. Keeping the ids means that what is
//! already on screen stays where it is when a prompt is edited.

use crate::{
    Inner,
    locate::{Home, missing},
    page,
    transcript::{Transcript, read_error},
};
use base::{Context, Error, Kind, Result};
use harness::{Body, Cut, Fork, Saved};
use memchr::{memchr, memmem};
use std::{
    fs::{self, File},
    io::{self, BufRead, BufReader, BufWriter, Write},
    ops::Range,
    path::{Path, PathBuf},
    sync::Arc,
};

impl Inner {
    pub async fn fork(&self, fork: Fork) -> Result<Saved> {
        let home = self.home(&fork.from).await?;
        crate::blocking(move || copy(&home, fork)).await
    }
}

fn copy(home: &Home, fork: Fork) -> Result<Saved> {
    let source = home.find(&fork.from.native_id, &fork.from.cwd).ok_or_else(missing)?;
    let mut transcript = Transcript::new(source.clone(), None);
    transcript.refresh().map_err(read_error)?;
    let gone = || Error::not_found("This message is no longer there.").code("message-missing");
    let end = match &fork.cut {
        Cut::End => transcript.end(),
        Cut::Before(item) => transcript.before(item).ok_or_else(gone)?,
        Cut::After(item) => transcript.after(item).ok_or_else(gone)?,
    };
    let kept = transcript.items_until(end);

    let id = base::uuid();
    let mut state = home.state();
    let saved = |state: crate::locate::State| Saved {
        native_id: id.clone(),
        state: state.json(),
        cwd: fork.cwd.clone(),
    };
    if kept.is_empty() {
        // Nothing to resume, so nothing to write. The conversation starts with
        // this id once it has its first prompt.
        state.empty = true;
        return Ok(saved(state));
    }

    let folder = home.project(&fork.cwd);
    fs::create_dir_all(&folder).context(Kind::Internal, FAILED)?;
    let target = folder.join(format!("{id}.jsonl"));
    let written = Unfinished(folder.join(format!("{id}.tmp")));
    let ids = Ids::new(&fork.from.native_id, &id);
    write(&source, &written.0, end, transcript.cuts(), &ids).context(Kind::Internal, FAILED)?;

    // Read it back the way it will be read from now on.
    let mut check = Transcript::new(written.0.clone(), None);
    check.refresh().map_err(read_error)?;
    let same = check.items().iter().map(|item| &item.id).eq(kept.iter().map(|item| &item.id));
    if !same {
        return Err(Error::internal(FAILED).code("fork-incomplete"));
    }
    for item in kept {
        if let Body::Call(call) = &item.body
            && let Some(agent) = &call.agent
        {
            copy_agent(&source, &target, &agent.id, &ids).context(Kind::Internal, FAILED)?;
        }
    }
    fs::rename(&written.0, &target).context(Kind::Internal, FAILED)?;
    Ok(saved(state))
}

const FAILED: &str = "The conversation could not be copied.";

/// Removed again unless it was renamed to its final name.
struct Unfinished(PathBuf);
impl Drop for Unfinished {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// The conversation id as it stands in every message. Quotes inside a message
/// are escaped, so this never matches something that was said.
struct Ids {
    old: Vec<u8>,
    new: Vec<u8>,
}
impl Ids {
    fn new(old: &str, new: &str) -> Self {
        let field = |id: &str| format!("\"sessionId\":\"{id}\"").into_bytes();
        Self { old: field(old), new: field(new) }
    }
    fn replace(&self, line: &[u8], out: &mut impl Write) -> io::Result<()> {
        let mut from = 0;
        for at in memmem::find_iter(line, &self.old) {
            out.write_all(&line[from..at])?;
            out.write_all(&self.new)?;
            from = at + self.old.len();
        }
        out.write_all(&line[from..])
    }
}

fn write(source: &Path, target: &Path, end: u64, cuts: &[Range<u64>], ids: &Ids) -> io::Result<()> {
    let mut lines = BufReader::with_capacity(1 << 20, File::open(source)?);
    let mut out = BufWriter::with_capacity(1 << 20, create_private(target)?);
    let (mut at, mut line) = (0, Vec::new());
    while at < end {
        line.clear();
        let length = lines.read_until(b'\n', &mut line)? as u64;
        if length == 0 {
            break;
        }
        if !cuts.iter().any(|cut| cut.contains(&at)) && is_conversation(&line) {
            ids.replace(&line, &mut out)?;
        }
        at += length;
    }
    // Reported as existing only once it would survive a crash.
    out.into_inner().map_err(io::IntoInnerError::into_error)?.sync_all()
}

/// Logs of requests, of the queue and of costs belong to the original.
fn is_conversation(line: &[u8]) -> bool {
    let kind = line
        .strip_prefix(b"{\"type\":\"")
        .and_then(|rest| rest.get(..memchr(b'"', rest)?))
        .unwrap_or_default();
    !matches!(
        kind,
        b"api-request"
            | b"api-request-shape"
            | b"api-request-blob"
            | b"queue-operation"
            | b"last-prompt"
            | b"cost-state"
            | b"call-started"
            | b"file-history-snapshot"
            | b"continued-in"
    )
}

/// Copy an agent's own transcript, so that it can be read and continued in the
/// copy as well.
fn copy_agent(source: &Path, target: &Path, agent: &Arc<str>, ids: &Ids) -> io::Result<()> {
    let folder = source.with_extension("").join("subagents");
    let Some(file) = page::search(&folder, &format!("agent-{agent}.jsonl"), 4) else {
        return Ok(());
    };
    let place = file.strip_prefix(&folder).unwrap_or(&file);
    let copy = target.with_extension("").join("subagents").join(place);
    if let Some(folder) = copy.parent() {
        fs::create_dir_all(folder)?;
    }
    write(&file, &copy, u64::MAX, &[], ids)?;
    match fs::copy(file.with_extension("meta.json"), copy.with_extension("meta.json")) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// Conversations can contain secrets. Claude Code protects them the same way.
fn create_private(path: &Path) -> io::Result<File> {
    let mut options = File::options();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)
}
