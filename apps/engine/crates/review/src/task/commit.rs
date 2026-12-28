//! Choosing what to commit.
//!
//! A preview is made from frozen versions of the checkout and the index. A
//! commit names the preview it was chosen from, and Git's part checks every
//! chosen file against it: what is committed is what was shown, or nothing.

use super::{
    Comparison, Inner, Kind, Letter, Place, Reviews, file_revision,
    listing::{Listing, Row, What},
    moved,
};
use crate::{
    Shown,
    changes::revision,
    file::{AT_ONCE, LARGEST, Measure, View},
};
use base::{Error, Result, TaskId};
use futures_util::{StreamExt, TryStreamExt, stream};
use git::{FileChange, Lines, NewCommit, Oid, Pick, RepoPath, TextDiff};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use std::{cmp::Reverse, sync::Arc};

const PAGE_FILES: usize = 100;
const MOST_EXCEPTIONS: usize = 1000;

/// Everything that can be committed, except for some.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Selection {
    /// Otherwise only what is staged, as it is staged.
    pub include_unstaged: bool,
    pub excluded: Vec<String>,
    /// Files that look like secrets are left out unless named here.
    pub included_secrets: Vec<String>,
    /// Files of which only some changes are taken.
    pub parts: Vec<Part>,
}

/// Some of the changes of one file.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Part {
    pub path: String,
    /// Of the page the lines were chosen on.
    pub file_revision: String,
    /// Values of [`crate::Line::block`]. None leaves the file out.
    pub blocks: Vec<usize>,
}

/// `WorkspaceCommitQuery`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitRead {
    pub task_id: TaskId,
    #[serde(flatten)]
    pub selection: Selection,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
    /// Stay on this preview, for example to try another selection.
    #[serde(default)]
    pub revision: Option<String>,
}

/// `WorkspaceCommitPreview`, without the conversations that are running.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitPreview {
    pub task_id: TaskId,
    pub revision: String,
    pub items: Vec<CommitFile>,
    pub next_cursor: Option<String>,
    pub matches: usize,
    pub total: usize,
    /// Files with changes that are not staged.
    pub unstaged: usize,
    pub selected: Selected,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Selected {
    pub files: usize,
    pub add: usize,
    pub del: usize,
    pub staged: usize,
    pub unstaged: usize,
    /// Files whose lines are not in the sums, because so many have changed.
    #[serde(skip_serializing_if = "super::wire::is_zero")]
    pub uncounted: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct CommitFile {
    pub path: String,
    pub status: Letter,
    pub add: usize,
    pub del: usize,
    pub staged: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flag: Option<Flag>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Flag {
    Secrets,
}

pub struct Preview {
    revision: String,
    listing: Arc<Listing>,
    /// The index. `None` if nothing is staged.
    staged: Option<Oid>,
    items: Vec<Item>,
}

struct Item {
    path: Arc<str>,
    letter: Letter,
    /// The file on disk against the last commit.
    all: Option<FileChange>,
    /// The file in the index against the last commit.
    index: Option<FileChange>,
    /// It could not be read for the preview.
    unread: Option<RepoPath>,
    unstaged: bool,
    secret: bool,
}

pub(super) struct Chosen<'a> {
    item: &'a Item,
    /// Only these blocks, of this comparison.
    part: Option<(Arc<Shown>, &'a [usize])>,
}

impl Reviews {
    /// The files that can be committed and what a selection amounts to.
    pub async fn commit_preview(&self, place: &Place, read: &CommitRead) -> Result<CommitPreview> {
        let preview = self.preview(place, read.revision.as_deref()).await?;
        let everything = read.selection.include_unstaged;
        let files = &self.0.files;
        let size = |item: &Item| match item.change(everything).and_then(|file| files.known(file)) {
            Some(Measure::Lines(lines)) => lines.added + lines.removed,
            _ => 0,
        };
        let wanted = read.query.as_deref().unwrap_or_default().trim().to_lowercase();
        let visible = || preview.items.iter().filter(|item| item.is_visible(everything));
        let matches =
            |item: &&Item| wanted.is_empty() || item.path.to_lowercase().contains(&wanted);
        let mut found: Vec<&Item> = visible().filter(matches).collect();
        // What can be chosen first, then what needs attention.
        found.sort_by_cached_key(|item| {
            let can = item.can_choose(everything);
            (Reverse(can), Reverse(item.secret), Reverse(size(item)), item.path.clone())
        });
        let from = match read.cursor.as_deref().map(str::parse::<usize>) {
            None => 0,
            Some(Ok(from)) if from <= found.len() => from,
            Some(_) => return Err(Error::invalid("There are not that many changed files.")),
        };
        let end = found.len().min(from + PAGE_FILES);
        let repository = preview.listing.worktree.repository();
        let page = &found[from..end];
        let items = stream::iter(0..page.len()).map(|at| async move {
            let item = page[at];
            let measure = match item.change(everything) {
                Some(change) => files.measure(repository, change).await?,
                None => Measure::Large,
            };
            Ok::<_, Error>(item.shown(measure))
        });
        let items = items.buffered(AT_ONCE).try_collect().await?;
        let mut selected = Selected::default();
        for Chosen { item, part } in self.0.choose(&preview, &read.selection).await? {
            selected.files += 1;
            let staged = item.index.is_some();
            selected.staged += usize::from(staged);
            selected.unstaged += usize::from(!staged);
            let measure = match (&part, item.change(everything)) {
                (Some((shown, blocks)), _) => Some(Measure::Lines(sum(shown.diff(), blocks))),
                (None, Some(change)) => files.known(change),
                (None, None) => None,
            };
            match measure {
                Some(Measure::Lines(lines)) => {
                    selected.add += lines.added;
                    selected.del += lines.removed;
                }
                Some(_) => {}
                None => selected.uncounted += 1,
            }
        }
        Ok(CommitPreview {
            task_id: read.task_id,
            revision: preview.revision.clone(),
            items,
            next_cursor: (end < found.len()).then(|| end.to_string()),
            matches: found.len(),
            total: visible().count(),
            unstaged: visible().filter(|item| item.unstaged).count(),
            selected,
        })
    }

    /// The selection as input for [`git::Worktree::commit`]. `revision` is the
    /// preview it was made on; without one, whatever is there now is meant.
    /// Fails with `changes-moved` when the person saw something else.
    pub async fn commit_input(
        &self,
        place: &Place,
        selection: &Selection,
        revision: Option<&str>,
        message: String,
    ) -> Result<NewCommit> {
        // Whatever watches the checkout may not have noticed the last edit yet.
        let now = Place { state: None, ..place.clone() };
        let place = if revision.is_none() { &now } else { place };
        let preview = self.preview(place, revision).await?;
        preview.check_ready()?;
        let chosen = self.0.choose(&preview, selection).await?;
        if !selection.include_unstaged {
            let now = preview.listing.worktree.staged_tree().await?;
            if preview.staged.is_some_and(|seen| seen != now) {
                return Err(moved());
            }
        }
        let pick = |Chosen { item, part }: &Chosen<'_>| {
            let staged = item.index.as_ref().filter(|_| !selection.include_unstaged);
            match (staged, &item.all, &item.unread, part) {
                (Some(staged), ..) => Some(Pick::staged(staged.path.clone())),
                (_, Some(change), _, Some((_, blocks))) => Pick::edits(change, blocks.to_vec()),
                (_, Some(change), _, None) => Some(Pick::reviewed(change)),
                (_, _, Some(path), _) => Some(Pick::file(path.clone())),
                _ => None,
            }
        };
        let files = chosen.iter().map(pick).collect::<Option<Vec<_>>>().ok_or_else(whole_only)?;
        if files.is_empty() {
            return Err(
                Error::invalid("Choose at least one file to commit.").code("nothing-to-commit")
            );
        }
        Ok(NewCommit { message, files, on: preview.listing.head.commit })
    }

    pub(super) async fn preview(
        &self,
        place: &Place,
        expected: Option<&str>,
    ) -> Result<Arc<Preview>> {
        if let Some(expected) = expected {
            let root = self.checkout(place).await?.worktree;
            if let Some(known) = self.0.previews.lock().get(expected)
                && known.listing.worktree.root() == root.root()
            {
                return Ok(known.clone());
            }
        } else if let Some(revision) = self.0.latest(place, Kind::Commit)
            && let Some(last) = self.0.previews.lock().get(&revision)
        {
            return Ok(last.clone());
        }
        let listing = self.exact(place, Comparison::Uncommitted).await?;
        if let Some(count) = listing.too_many {
            return Err(Error::too_large(format!(
                "{count} files have changed, which is too many to choose from."
            ))
            .code("too-many-changes"));
        }
        let changes = listing.status.iter().flat_map(|status| &status.changes);
        let any_staged = changes.clone().any(|change| change.staged.is_some());
        let conflicts = changes.clone().any(|change| change.conflict);
        let staged = match any_staged && !conflicts {
            false => None,
            true => {
                let repository = listing.worktree.repository();
                let tree = listing.worktree.staged_tree().await?;
                let head = listing.head.commit.unwrap_or(repository.empty_tree());
                Some(repository.compare(head, tree).await?)
            }
        };
        let tree = staged.as_ref().map(|staged| staged.new);
        let name = tree.map(|tree| tree.to_string()).unwrap_or_default();
        let revision = revision("commit", [listing.revision.as_bytes(), name.as_bytes()]);
        if expected.is_some_and(|expected| expected != revision) {
            return Err(moved());
        }
        let mut items: Vec<Item> = listing.rows.iter().map(Item::new).collect();
        let mut index: FxHashMap<Arc<str>, usize> =
            items.iter().enumerate().map(|(at, item)| (item.path.clone(), at)).collect();
        for change in staged.iter().flat_map(|staged| &staged.files) {
            let row = Row::compared(change.clone());
            let at = *index.entry(row.path.clone()).or_insert_with(|| {
                let staged_only = Item { all: None, ..Item::new(&row) };
                items.push(staged_only);
                items.len() - 1
            });
            items[at].index = Some(change.clone());
        }
        for change in changes.filter(|change| change.unstaged.is_some()) {
            for path in std::iter::once(&change.path).chain(&change.from) {
                if let Some(at) = index.get(path.text().as_ref()) {
                    items[*at].unstaged = true;
                }
            }
        }
        let weight = listing.weight() + items.len() * size_of::<Item>();
        let preview = Arc::new(Preview { revision, listing, staged: tree, items });
        self.0.previews.lock().insert(preview.revision.clone(), preview.clone(), weight);
        self.0.note(place, Kind::Commit, &preview.revision);
        Ok(preview)
    }
}

impl Inner {
    /// The chosen files, checked against the preview.
    pub(super) async fn choose<'a>(
        &self,
        preview: &'a Preview,
        selection: &'a Selection,
    ) -> Result<Vec<Chosen<'a>>> {
        let everything = selection.include_unstaged;
        let exceptions = [selection.excluded.len(), selection.included_secrets.len()];
        if exceptions.iter().any(|count| *count > MOST_EXCEPTIONS)
            || selection.parts.len() > MOST_EXCEPTIONS
        {
            return Err(Error::invalid("The selection names too many files."));
        }
        if !everything && !selection.parts.is_empty() {
            return Err(Error::invalid(
                "Parts of a file can only be chosen when unstaged changes are included.",
            )
            .code("invalid-selection"));
        }
        let set = |paths: &'a [String]| paths.iter().map(String::as_str).collect::<FxHashSet<_>>();
        let (excluded, secrets) = (set(&selection.excluded), set(&selection.included_secrets));
        let mut parts: FxHashMap<&str, &Part> =
            selection.parts.iter().map(|part| (part.path.as_str(), part)).collect();
        let mut chosen = Vec::new();
        for item in preview.items.iter().filter(|item| item.can_choose(everything)) {
            let part = parts.remove(&*item.path);
            let hidden = item.secret && !secrets.contains(&*item.path) && part.is_none();
            if hidden || excluded.contains(&*item.path) {
                continue;
            }
            let part = match part {
                None => None,
                Some(part) if part.blocks.is_empty() => continue,
                Some(part) => Some(self.part(preview, item, part).await?),
            };
            chosen.push(Chosen { item, part });
        }
        // Chosen from lines that are not there any more.
        if parts.is_empty() { Ok(chosen) } else { Err(moved()) }
    }

    async fn part<'a>(
        &self,
        preview: &Preview,
        item: &Item,
        part: &'a Part,
    ) -> Result<(Arc<Shown>, &'a [usize])> {
        let change = item.all.as_ref().ok_or_else(whole_only)?;
        if file_revision(change) != part.file_revision {
            return Err(moved());
        }
        let repository = preview.listing.worktree.repository();
        let View::Text(shown) = self.files.view(repository, change, LARGEST).await? else {
            return Err(whole_only());
        };
        if part.blocks.iter().any(|block| *block >= shown.diff().edits.len()) {
            return Err(Error::invalid("The chosen parts of a file do not exist.")
                .code("invalid-selection"));
        }
        Ok((shown, &part.blocks))
    }
}

impl Preview {
    pub(super) fn listing(&self) -> &Listing {
        &self.listing
    }

    pub(super) fn check_ready(&self) -> Result<()> {
        match self.listing.status.as_ref().is_some_and(|status| status.conflicts > 0) {
            true => {
                Err(Error::conflict("Resolve the conflicts before committing.").code("conflicts"))
            }
            false => Ok(()),
        }
    }
}

impl Item {
    fn new(row: &Row) -> Self {
        let (all, unread) = match &row.what {
            What::Compared(change) => (Some(change.clone()), None),
            What::Unread(path) | What::OnDisk { path, .. } => (None, Some(path.clone())),
        };
        let secret = may_hold_secrets(&row.path);
        let (path, letter) = (row.path.clone(), row.letter);
        Self { path, letter, all, index: None, unread, unstaged: false, secret }
    }

    fn can_choose(&self, everything: bool) -> bool {
        match everything {
            true => self.all.is_some() || self.unread.is_some(),
            false => self.index.is_some(),
        }
    }
    /// Staged, but on disk as in the last commit: nothing to take from there.
    fn is_visible(&self, everything: bool) -> bool {
        !everything || self.can_choose(true)
    }
    /// What would be committed, or could be.
    fn change(&self, everything: bool) -> Option<&FileChange> {
        self.index.as_ref().filter(|_| !everything).or(self.all.as_ref())
    }

    fn shown(&self, measure: Measure) -> CommitFile {
        let lines = if let Measure::Lines(lines) = measure { lines } else { Lines::default() };
        CommitFile {
            path: self.path.to_string(),
            status: self.letter,
            add: lines.added,
            del: lines.removed,
            staged: self.index.is_some(),
            flag: self.secret.then_some(Flag::Secrets),
        }
    }
}

impl Chosen<'_> {
    pub(super) fn path(&self) -> &str {
        &self.item.path
    }
    pub(super) fn letter(&self) -> Letter {
        self.item.letter
    }
    pub(super) fn is_secret(&self) -> bool {
        self.item.secret
    }
    pub(super) fn change(&self, everything: bool) -> Option<&FileChange> {
        self.item.change(everything)
    }
    /// The file with only the chosen blocks changed.
    pub(super) fn partial(&self) -> Option<TextDiff> {
        let (shown, blocks) = self.part.as_ref()?;
        let old = shown.diff().old.bytes().clone();
        let new = shown.diff().apply(blocks)?;
        Some(TextDiff::new(old, new.into()))
    }
}

fn sum(diff: &TextDiff, blocks: &[usize]) -> Lines {
    let blocks: FxHashSet<usize> = blocks.iter().copied().collect();
    let edits = blocks.iter().filter_map(|block| diff.edits.get(*block));
    edits.fold(Lines::default(), |mut sum, edit| {
        sum += Lines { added: edit.new.len(), removed: edit.old.len() };
        sum
    })
}

fn whole_only() -> Error {
    Error::invalid("This file can only be committed as a whole.").code("invalid-selection")
}

/// By name only. Better to ask once too often.
fn may_hold_secrets(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
    let is =
        |stem: &str| name == stem || name.strip_prefix(stem).is_some_and(|r| r.starts_with('.'));
    let ends = [".pem", ".key", ".p12", ".pfx"].iter().any(|end| name.ends_with(end));
    let keys = ["id_rsa", "id_ed25519", "id_ecdsa"].contains(&name.as_str());
    ends || keys || is(".env") || is("credentials")
}

#[cfg(test)]
mod tests {
    use super::may_hold_secrets;

    #[test]
    fn recognises_files_that_look_like_secrets() {
        for secret in [".env", "a/.env.local", "id_rsa", "certs/x.PEM", "credentials.json"] {
            assert!(may_hold_secrets(secret), "{secret}");
        }
        for plain in ["env", ".environment", "id_rsa.pub", "keys.ts", "a.key/readme"] {
            assert!(!may_hold_secrets(plain), "{plain}");
        }
    }
}
