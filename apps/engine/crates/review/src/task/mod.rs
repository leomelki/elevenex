//! The changes of a task, as a person reviews them.

mod commit;
mod listing;
mod message;
mod wire;

pub use commit::{CommitFile, CommitPreview, CommitRead, Part, Selected, Selection};
pub use listing::Letter;
pub use wire::{Comparison, FilePage, FileRead, FilesPage, FilesRead, ReviewFile, Unfold};

use crate::{
    changes::{LineTotals, revision},
    file::{Files, LARGE, LARGEST, Measure, View, remarks},
    shown::Window,
};
use base::{Error, Life, Result, Weighted};
use futures_util::{FutureExt, future::Either};
use git::{FileChange, Git, Lines, Oid, Worktree};
use listing::{Listing, Row, Settling, What};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use std::{path::PathBuf, sync::Arc, time::Duration};

/// How long the exact list is waited for before a quick one is worth making.
const PATIENCE: Duration = Duration::from_millis(300);
/// For multiple pages, let the user start navigating during the comparison.
const MANY_FILES: Duration = Duration::from_millis(80);
/// How long a page waits for the line counts of its files. Nearly always they
/// are there at once; comparing a huge file is not worth waiting for.
const COUNTING: Duration = Duration::from_millis(250);
const PAGE_FILES: usize = 100;
const PAGE_ROWS: usize = 200;
const MOST_UNFOLDED: usize = 200;
const KEPT_BYTES: usize = 16 * 1024 * 1024;

/// Compares checkouts for reading and committing. Clones share everything.
#[derive(Clone)]
pub struct Reviews(Arc<Inner>);

struct Inner {
    git: Git,
    life: Life,
    files: Files,
    /// By revision, so that a reader stays on the version they opened.
    listings: Mutex<Weighted<String, Arc<Listing>>>,
    previews: Mutex<Weighted<String, Arc<commit::Preview>>>,
    /// The revisions that were found last.
    latest: Mutex<FxHashMap<(PathBuf, Kind), Latest>>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Kind {
    List(Comparison),
    Commit,
}

struct Latest {
    state: String,
    base: Base,
    revision: String,
}
const LATEST: usize = 256;

/// A task's checkout and what its branch is compared with.
#[derive(Clone, Debug)]
pub struct Place {
    pub path: PathBuf,
    /// The branch it will go into, as `refs/remotes/origin/main` or any other
    /// name Git knows.
    pub base: Option<String>,
    /// Where the task began. Used when there is no such branch.
    pub start: Option<Oid>,
    /// Names the state of the checkout and of `base`, if somebody watches them.
    /// Nothing is compared again while it is the same.
    pub state: Option<String>,
}

#[derive(Clone)]
struct Checkout {
    worktree: Worktree,
    base: Base,
}

#[derive(Clone, PartialEq, Eq)]
struct Base {
    name: Option<String>,
    start: Option<Oid>,
}

struct Sides {
    old: Oid,
    base: Option<String>,
}

impl Reviews {
    pub fn new(git: Git, life: Life) -> Self {
        let listings = Mutex::new(Weighted::new(KEPT_BYTES));
        let previews = Mutex::new(Weighted::new(KEPT_BYTES));
        let files = Files::new(life.clone());
        Self(Arc::new(Inner { git, life, files, listings, previews, latest: Mutex::default() }))
    }

    /// One page of the changed files.
    pub async fn files(&self, place: &Place, read: &FilesRead) -> Result<FilesPage> {
        let mut listing = match &read.revision {
            Some(revision) => self.known(place, read.comparison, revision).await?,
            None if read.exact => self.exact(place, read.comparison).await?,
            None => self.open(place, read.comparison).await?,
        };
        if read.exact
            && let Some(settled) = listing.settling.clone()
        {
            listing = settled.await.map_err(|error| error.duplicate())?;
        }
        let wanted = read.query.as_deref().unwrap_or_default().trim().to_lowercase();
        let matches: Vec<usize> = listing
            .rows
            .iter()
            .enumerate()
            .filter_map(|(at, row)| row.matches(&wanted).then_some(at))
            .collect();
        if read.offset > matches.len() {
            return Err(Error::invalid("There are not that many changed files."));
        }
        let end = matches.len().min(read.offset + PAGE_FILES);
        let rows = &matches[read.offset..end];
        // Count only the visible page until the client requests full totals.
        // Never hold a provisional page up for the contents it is replacing.
        let measured = if read.exact {
            Some((0, listing.measure(&matches).await?))
        } else if listing.settling.is_none() {
            tokio::time::timeout(COUNTING, listing.measure(rows))
                .await
                .ok()
                .transpose()?
                .map(|page| (read.offset, page))
        } else {
            None
        };
        let mut files = Vec::with_capacity(rows.len());
        let (mut lines, mut uncounted) = (Lines::default(), 0);
        for (at, &index) in matches.iter().enumerate() {
            let row = &listing.rows[index];
            let counted = measured
                .as_ref()
                .and_then(|(start, values)| values.get(at.checked_sub(*start)?).copied().flatten());
            let measure = counted.or_else(|| match &row.what {
                What::Compared(change) => listing.worktree.repository().known_measure(change),
                What::Unread(_) => Some(Measure::Large),
                What::OnDisk(_) => None,
            });
            if (read.offset..end).contains(&at) {
                files.push(row.shown(measure));
            }
            match measure {
                Some(Measure::Lines(found)) => lines += found,
                Some(_) => {}
                None => uncounted += 1,
            }
        }
        Ok(FilesPage {
            task_id: read.task_id,
            comparison: read.comparison,
            branch: listing.head.branch.clone().unwrap_or_default(),
            base: listing.base.clone(),
            head: listing.head.commit,
            revision: listing.revision.clone(),
            files,
            total: matches.len(),
            line_totals: LineTotals { add: lines.added, del: lines.removed },
            uncounted,
            settling: listing.settling.is_some(),
            offset: read.offset,
            next_offset: (end < matches.len()).then_some(end),
            too_many: listing.too_many,
        })
    }

    /// One window of a file's differences.
    pub async fn file(&self, place: &Place, read: &FileRead) -> Result<FilePage> {
        let listed = self.known(place, read.comparison, &read.revision).await?;
        let gone = || Error::not_found("This file is not part of these changes.");
        let mut row = listed.row(&read.path).ok_or_else(gone)?;
        let settled;
        if let Some(exact) = listed.settling.clone() {
            settled = exact.await.map_err(|error| error.duplicate())?;
            match settled.row(&read.path) {
                Some(same) => row = same,
                None => return Ok(read.told("This file has no changes any more.", String::new())),
            }
        }
        let change = match &row.what {
            What::Compared(change) => change,
            What::Unread(_) | What::OnDisk(_) => {
                let why = "This file is very large or open in another program, so its changes cannot be shown.";
                return Ok(read.told(why, String::new()));
            }
        };
        let id = file_revision(change);
        if read.file_revision.as_ref().is_some_and(|expected| *expected != id) {
            return Err(moved());
        }
        let limit = if read.force { LARGEST } else { LARGE };
        let view = self.0.files.view(listed.worktree.repository(), change, limit).await?;
        let mut notes: Vec<String> = remarks(change).into_iter().map(Into::into).collect();
        if row.letter == Letter::Conflicted {
            notes.push("This file has unresolved conflicts.".into());
        }
        let window = match view {
            View::Told(why) => {
                notes.push(why);
                Window::default()
            }
            View::Text(shown) => {
                if let Some(Unfold { edge, skip, count }) = read.context {
                    if count == 0 || count > MOST_UNFOLDED {
                        return Err(Error::invalid("That is too many lines at once."));
                    }
                    notes.clear();
                    shown.unfold(read.offset, edge, skip, count)?
                } else {
                    notes.extend(shown.notes.iter().map(|note| (*note).to_owned()));
                    shown.window(read.offset, PAGE_ROWS)
                }
            }
        };
        if window.clipped {
            notes.push("Very long lines are cut.".into());
        }
        let mut page = read.told(&notes.join(" "), id);
        (page.lines, page.gaps, page.next_offset) = (window.lines, window.gaps, window.next);
        Ok(page)
    }

    async fn checkout(&self, place: &Place) -> Result<Checkout> {
        let worktree = self.0.git.worktree(&place.path).await?;
        Ok(Checkout { worktree, base: Base::of(place) })
    }

    /// The list with this revision, or an error with the code `changes-moved`
    /// if it is gone and the checkout has changed since.
    async fn known(
        &self,
        place: &Place,
        comparison: Comparison,
        revision: &str,
    ) -> Result<Arc<Listing>> {
        let checkout = self.checkout(place).await?;
        if let Some(listing) = self.0.listings.lock().get(revision)
            && listing.worktree.root() == checkout.worktree.root()
            && listing.comparison == comparison
        {
            return Ok(listing.clone());
        }
        let listing = Listing::exact(checkout, comparison).await?;
        if listing.revision != revision {
            return Err(moved());
        }
        Ok(self.0.keep(listing))
    }

    /// The checkout as it is now, completely compared.
    async fn exact(&self, place: &Place, comparison: Comparison) -> Result<Arc<Listing>> {
        if let Some(listing) = self.0.unchanged(place, comparison) {
            return Ok(listing);
        }
        let listing = Listing::exact(self.checkout(place).await?, comparison).await?;
        Ok(self.0.found(place, listing))
    }

    /// The checkout as it is now, exactly if that is quick enough.
    async fn open(&self, place: &Place, comparison: Comparison) -> Result<Arc<Listing>> {
        // A checkout scan cannot approximate the difference between commits.
        if comparison == Comparison::LastCommit {
            return self.exact(place, comparison).await;
        }
        if let Some(listing) = self.0.unchanged(place, comparison) {
            return Ok(listing);
        }
        let checkout = self.checkout(place).await?;
        // A cold scan can itself exceed PATIENCE. Keep it cancellable and
        // reuse the result rather than queueing a second scan behind it.
        let began = tokio::time::Instant::now();
        let scan = checkout.worktree.prepare_snapshot().await?;
        let status = scan.status().clone();
        let until = began + if status.total > PAGE_FILES { MANY_FILES } else { PATIENCE };
        let mut exact = Listing::from_scan(checkout.clone(), comparison, scan).boxed();
        if let Ok(listing) = tokio::time::timeout_at(until, &mut exact).await {
            return Ok(self.0.found(place, listing?));
        }
        // From here on it is finished in any case. Stopping would only make the
        // next attempt start over.
        let (inner, from) = (self.0.clone(), place.clone());
        let work =
            self.0.life.spawn(async move { exact.await.map(|found| inner.found(&from, found)) });
        let stopped = || Arc::new(Error::unavailable("Elevenex is closing."));
        let settling: Settling = work
            .map(move |done| done.ok().flatten().ok_or_else(stopped)?.map_err(Arc::new))
            .boxed()
            .shared();
        let quick = Listing::quick(checkout, comparison, status, settling.clone()).boxed();
        match futures_util::future::select(settling.clone(), quick).await {
            Either::Left((exact, _)) => exact.map_err(|error| error.duplicate()),
            Either::Right((quick, _)) => Ok(self.0.keep(quick?)),
        }
    }
}

impl Inner {
    /// What was found the last time, if nothing has happened since.
    fn unchanged(&self, place: &Place, comparison: Comparison) -> Option<Arc<Listing>> {
        let revision = self.latest(place, Kind::List(comparison))?;
        self.listings.lock().get(&revision).cloned()
    }

    /// Keep a list that was made from the checkout as `place` describes it.
    fn found(&self, place: &Place, listing: Listing) -> Arc<Listing> {
        let listing = self.keep(listing);
        self.note(place, Kind::List(listing.comparison), &listing.revision);
        listing
    }

    fn latest(&self, place: &Place, kind: Kind) -> Option<String> {
        let state = place.state_for(kind)?;
        let latest = self.latest.lock();
        // Looked up by a borrowed path, this would need a type of its own.
        let last = latest.get(&(place.path.clone(), kind))?;
        (last.state == state && last.base == Base::of(place)).then(|| last.revision.clone())
    }

    fn note(&self, place: &Place, kind: Kind, revision: &str) {
        let Some(state) = place.state_for(kind).map(str::to_owned) else { return };
        let (base, revision) = (Base::of(place), revision.to_owned());
        let mut latest = self.latest.lock();
        if latest.len() >= LATEST {
            latest.clear();
        }
        latest.insert((place.path.clone(), kind), Latest { state, base, revision });
    }

    fn keep(&self, listing: Listing) -> Arc<Listing> {
        let listing = Arc::new(listing);
        let (key, weight) = (listing.revision.clone(), listing.weight());
        self.listings.lock().insert(key, listing.clone(), weight);
        listing
    }
}

impl Place {
    /// The state does not cover a base whose name is not that of a ref.
    fn state_for(&self, kind: Kind) -> Option<&str> {
        let covered = kind != Kind::List(Comparison::Branch)
            || self.base.as_ref().is_none_or(|name| name.starts_with("refs/"));
        self.state.as_deref().filter(|_| covered)
    }
}

impl Base {
    fn of(place: &Place) -> Self {
        Self { name: place.base.clone(), start: place.start }
    }

    /// What the checkout is compared with, given its last commit.
    async fn sides(
        &self,
        worktree: &Worktree,
        comparison: Comparison,
        head: Option<Oid>,
    ) -> Result<Sides> {
        let repository = worktree.repository();
        if comparison != Comparison::Branch {
            return Ok(Sides { old: head.unwrap_or(repository.empty_tree()), base: None });
        }
        let named = match &self.name {
            None => None,
            Some(name) if name.starts_with("refs/") => repository.find_ref(name).await?,
            Some(name) => match repository.resolve(name).await {
                Err(error) if error.has_code("missing-ref") => None,
                found => Some(found?),
            },
        };
        let (base, name) = match (named, &self.name, self.start) {
            (Some(base), Some(name), _) => {
                let short =
                    ["refs/heads/", "refs/remotes/"].iter().find_map(|p| name.strip_prefix(p));
                (base, short.unwrap_or(name).to_owned())
            }
            (_, _, Some(start)) => (start, start.to_string()),
            _ => {
                return Err(
                    Error::conflict("There is no branch to compare this one with.").code("no-base")
                );
            }
        };
        let old = match head {
            Some(head) => repository.merge_base(base, head).await?.unwrap_or(base),
            None => base,
        };
        Ok(Sides { old, base: Some(name) })
    }
}

impl Row {
    fn matches(&self, wanted: &str) -> bool {
        let has = |name: &str| name.to_lowercase().contains(wanted);
        wanted.is_empty() || has(&self.path) || self.from.as_deref().is_some_and(has)
    }

    fn shown(&self, measure: Option<Measure>) -> ReviewFile {
        let lines = match measure {
            Some(Measure::Lines(lines)) => lines,
            _ => Lines::default(),
        };
        let conflicted = self.letter == Letter::Conflicted;
        ReviewFile {
            path: self.path.to_string(),
            old_path: self.from.clone(),
            status: if conflicted { Letter::Modified } else { self.letter },
            add: lines.added,
            del: lines.removed,
            uncounted: measure.is_none(),
            binary: measure == Some(Measure::Binary),
            large: measure == Some(Measure::Large),
            conflicted,
        }
    }
}

impl FileRead {
    /// A page without lines.
    fn told(&self, notice: &str, file_revision: String) -> FilePage {
        let nothing = || revision("nothing", [self.revision.as_bytes(), self.path.as_bytes()]);
        FilePage {
            task_id: self.task_id,
            comparison: self.comparison,
            revision: self.revision.clone(),
            path: self.path.clone(),
            file_revision: if file_revision.is_empty() { nothing() } else { file_revision },
            offset: self.offset,
            lines: Vec::new(),
            next_offset: None,
            notice: Some(notice.to_owned()).filter(|notice| !notice.is_empty()),
            gaps: Vec::new(),
        }
    }
}

/// Changes when either version of the file does.
fn file_revision(change: &FileChange) -> String {
    let side = |entry: Option<git::Entry>| {
        entry.map(|entry| format!("{:o} {}", entry.mode, entry.id)).unwrap_or_default()
    };
    let (old, new) = (side(change.old), side(change.new));
    revision("file", [change.path.bytes(), old.as_bytes(), new.as_bytes()])
}

fn moved() -> Error {
    Error::conflict("These changes moved. Refresh to see the latest files.").code("changes-moved")
}
