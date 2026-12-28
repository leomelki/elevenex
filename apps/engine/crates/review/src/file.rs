//! What can be shown of one changed file.

use crate::Shown;
use base::{Error, Flight, Life, Result, Weighted};
use git::{ChangeKind, Entry, FileChange, FileDiff, Lines, Oid, Repository};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use std::{
    borrow::Cow,
    sync::Arc,
    time::{Duration, Instant},
};

/// Larger files are shown only when a person asks for it.
pub const LARGE: u64 = 2 * 1024 * 1024;
/// Beyond this nothing is shown.
pub const LARGEST: u64 = 8 * 1024 * 1024;
/// Files opened at the same time. Each needs a Git process, of which the
/// repository keeps a few.
pub const AT_ONCE: usize = 4;

const KEPT_BYTES: usize = 32 * 1024 * 1024;
/// Contents are let go when nobody has looked at any for this long.
const KEPT_FOR: Duration = Duration::from_secs(5 * 60);
const KEPT_COUNTS: usize = 50_000;

/// The contents on both sides. Whatever is derived from these never changes.
type Pair = (Option<Oid>, Option<Oid>);

#[derive(Clone)]
pub enum View {
    Text(Arc<Shown>),
    /// A sentence instead of lines.
    Told(String),
}

/// What a list says about a file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Measure {
    Lines(Lines),
    Binary,
    Large,
    /// A submodule or a file in Git LFS: neither has lines nor is it binary.
    Pointer,
}

/// Recently shown files and known line counts, of all repositories.
pub struct Files {
    life: Life,
    shown: Arc<Mutex<Kept>>,
    flight: Flight<(Pair, u64), View>,
    measures: Mutex<FxHashMap<Pair, Measure>>,
}

struct Kept {
    files: Weighted<Pair, Arc<Shown>>,
    used: Instant,
    /// A task waits to let them go.
    watched: bool,
}

impl Files {
    pub fn new(life: Life) -> Self {
        let files = Weighted::new(KEPT_BYTES);
        let shown = Arc::new(Mutex::new(Kept { files, used: Instant::now(), watched: false }));
        Self { life, shown, flight: Flight::default(), measures: Mutex::default() }
    }

    /// `limit` bounds each side in bytes. What is known already is shown
    /// whatever its size.
    pub async fn view(
        &self,
        repository: &Repository,
        change: &FileChange,
        limit: u64,
    ) -> Result<View> {
        let pair = pair(change);
        if let Some(shown) = self.kept(&pair) {
            return Ok(View::Text(shown));
        }
        let (repository, change) = (repository.clone(), change.clone());
        let work = move || async move { read(&repository, &change, limit).await };
        let view = self.flight.run((pair, limit), work).await?;
        if let View::Text(shown) = &view {
            self.keep(pair, shown);
        }
        Ok(view)
    }

    fn kept(&self, pair: &Pair) -> Option<Arc<Shown>> {
        let mut kept = self.shown.lock();
        kept.used = Instant::now();
        kept.files.get(pair).cloned()
    }

    fn keep(&self, pair: Pair, shown: &Arc<Shown>) {
        let mut kept = self.shown.lock();
        kept.files.insert(pair, shown.clone(), shown.weight());
        if std::mem::replace(&mut kept.watched, true) {
            return;
        }
        let kept = Arc::downgrade(&self.shown);
        self.life.spawn(async move {
            loop {
                tokio::time::sleep(KEPT_FOR).await;
                let Some(kept) = kept.upgrade() else { return };
                let mut kept = kept.lock();
                if kept.used.elapsed() >= KEPT_FOR {
                    kept.files.clear();
                    kept.watched = false;
                    return;
                }
            }
        });
    }

    pub fn known(&self, change: &FileChange) -> Option<Measure> {
        if let Some(lines) = change.lines {
            return Some(Measure::Lines(lines));
        }
        if is_submodule(change) {
            return Some(Measure::Pointer);
        }
        self.measures.lock().get(&pair(change)).copied()
    }

    /// Open the file if need be. An unreadable one counts as binary, and says
    /// why when it is looked at.
    pub async fn measure(&self, repository: &Repository, change: &FileChange) -> Result<Measure> {
        if let Some(known) = self.known(change) {
            return Ok(known);
        }
        let found = match repository.file_diff(change, LARGE).await {
            Ok(FileDiff::Text(diff)) => Measure::Lines(diff.lines()),
            Ok(FileDiff::TooLarge(_)) => Measure::Large,
            Ok(FileDiff::Lfs { .. } | FileDiff::Submodule { .. }) => Measure::Pointer,
            Ok(FileDiff::Binary { .. }) => Measure::Binary,
            Err(error) if error.has_code("missing-objects") => return Ok(Measure::Pointer),
            Err(error) => return Err(error),
        };
        let mut measures = self.measures.lock();
        if measures.len() >= KEPT_COUNTS {
            measures.clear();
        }
        measures.insert(pair(change), found);
        Ok(found)
    }
}

pub async fn read(repository: &Repository, change: &FileChange, limit: u64) -> Result<View> {
    Ok(View::Told(match repository.file_diff(change, limit).await {
        Ok(FileDiff::Text(diff)) => {
            let lay_out = move || Arc::new(Shown::new(diff));
            let shown = tokio::task::spawn_blocking(lay_out).await;
            return shown.map(View::Text).map_err(|error| {
                Error::internal("The file could not be compared.").source_error(error)
            });
        }
        Ok(FileDiff::Binary { old, new }) => format!("Binary file{}.", sizes(old, new)),
        Ok(FileDiff::Lfs { old, new }) => {
            format!("Stored with Git LFS{}.", sizes(old, new))
        }
        Ok(FileDiff::TooLarge(size)) if limit < LARGEST => {
            format!("This file is large ({}). Load it to see its changes.", bytes(size))
        }
        Ok(FileDiff::TooLarge(size)) => {
            format!("This file is too large to show ({}).", bytes(size))
        }
        Ok(FileDiff::Submodule { old, new }) => match (old, new) {
            (Some(old), Some(new)) => {
                format!("Submodule moved from {} to {}.", old.short(), new.short())
            }
            (None, Some(new)) => format!("Submodule added at {}.", new.short()),
            (Some(old), None) => format!("Submodule removed. It was at {}.", old.short()),
            (None, None) => "Submodule.".into(),
        },
        Err(error) if error.has_code("missing-objects") => error.message().to_owned(),
        Err(error) => return Err(error),
    }))
}

/// What changed about the file besides its contents.
pub fn remarks(change: &FileChange) -> Vec<Cow<'static, str>> {
    let mut remarks: Vec<Cow<'static, str>> = Vec::new();
    let what = |entry: Entry| match () {
        () if entry.is_submodule() => "a submodule",
        () if entry.is_symlink() => "a symbolic link",
        () => "a file",
    };
    if let (Some(old), Some(new)) = (change.old, change.new) {
        if what(old) != what(new) {
            remarks.push(format!("This was {} and is now {}.", what(old), what(new)).into());
        } else if old.mode != new.mode {
            remarks.push(match new.mode & 0o111 {
                0 => "The file is no longer executable.".into(),
                _ => "The file is now executable.".into(),
            });
        }
        if change.kind == ChangeKind::Renamed && old.id == new.id {
            remarks.push("Renamed without other changes.".into());
        }
    }
    if change.new.or(change.old).is_some_and(|entry| entry.is_symlink()) {
        remarks.push("This is a symbolic link. The text is where it points.".into());
    }
    remarks
}

fn pair(change: &FileChange) -> Pair {
    (change.old.map(|entry| entry.id), change.new.map(|entry| entry.id))
}

fn is_submodule(change: &FileChange) -> bool {
    [change.old, change.new].iter().flatten().any(Entry::is_submodule)
}

fn sizes(old: Option<u64>, new: Option<u64>) -> String {
    match (old, new) {
        (Some(old), Some(new)) => format!(", {} → {}", bytes(old), bytes(new)),
        (Some(size), None) | (None, Some(size)) => format!(", {}", bytes(size)),
        (None, None) => String::new(),
    }
}

fn bytes(size: u64) -> String {
    match size {
        0..1024 => format!("{size} bytes"),
        1024..1_048_576 => format!("{:.1} KB", size as f64 / 1024.0),
        _ => format!("{:.1} MB", size as f64 / 1_048_576.0),
    }
}
