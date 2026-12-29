//! The status of a checkout, unless it is tiny.
//!
//! `git status` does two very different things. Checking every file Git tracks is quick: 0.3 s for
//! 550 000 files, because the index lists them and all processors help. Finding files it does *not*
//! track takes twenty times as long, because one thread opens every folder.
//!
//! So Git checks the tracked files, each time. Meanwhile we look which [folders](crate::folders)
//! have changed, and ask Git only about files in those.

use crate::{
    Change, ChangeKind, Oid, RepoPath, Status, Worktree, folders::Folders, path::from_git,
    refs::Stamp, repository::blocking,
};
use base::{Error, Result};
use rustc_hash::FxHashSet;
use std::{
    collections::BTreeSet,
    fs::Metadata,
    time::{Duration, Instant},
};

/// The last scan, and what it was true under.
pub(crate) struct Known {
    folders: Folders,
    head: Option<Oid>,
    /// Everything that was different then, tracked or not.
    changed: BTreeSet<RepoPath>,
    rules: Rules,
    /// Checking the tracked files took long, probably because the index has outdated times.
    slow: bool,
}

/// Files outside the checkout that decide what Git ignores. The person's own `~/.config/git/ignore`
/// is left out: it hardly ever changes, and then only files that it ignored so far are missing.
#[derive(Clone, PartialEq, Eq)]
struct Rules([Option<Stamp>; 3]);

/// Size of an index. What we do instead takes a few more processes, which are slow to start on
/// Windows.
const MANY_FILES: u64 = if cfg!(windows) { 1024 * 1024 } else { 16 * 1024 };
/// Git compares every name it finds with each of these.
const MOST_PLACES: usize = 64;
/// More than this left the history: a switch to a distant branch.
const MOST_LEFT: usize = 5000;
const SLOW: Duration = Duration::from_secs(1);

impl Worktree {
    /// Everything that is different from the last commit. With `submodule_edits`, a submodule also
    /// counts when files inside it are edited.
    pub(crate) async fn scan_changes(&self, submodule_edits: bool) -> Result<Status> {
        // One at a time. The next one then has little left to do.
        let mut last = self.own.known.lock().await;
        // Put back only when complete.
        let mut known = last.take();
        if self.has_many_files().await? && self.trusts_folder_times().await? {
            // A second time from the start, if the index was replaced meanwhile.
            for _ in 0..2 {
                // Boxed, because it holds much that callers would carry around otherwise.
                let look = Box::pin(self.look_again(known.take(), submodule_edits));
                let submodules = async { Ok(submodule_edits && self.has_submodules().await?) };
                let (found, submodules) = tokio::try_join!(look, submodules)?;
                if submodules {
                    // Git tells of new files in these only when it looks for all new files.
                    break;
                }
                if let Some((status, next)) = found {
                    *last = next;
                    drop(last);
                    self.repository().walked(self);
                    return Ok(status);
                }
            }
        }
        drop(last);
        self.read_status(submodule_edits).await
    }

    /// Whether it pays not to go through all files. It does from about 200 on.
    pub(crate) async fn has_many_files(&self) -> Result<bool> {
        let index = self.git_dir.join("index");
        let found = blocking(move || Ok(Stamp::read(&index))).await?;
        Ok(found.is_some_and(|index| index.size >= MANY_FILES))
    }

    async fn has_submodules(&self) -> Result<bool> {
        let mut found = false;
        let all = self.read(["ls-files", "-z", "--stage"]).config("core.fsmonitor=false");
        let see = |entry: &[u8]| {
            found |= entry.starts_with(b"160000 ");
            Ok(())
        };
        all.records("The submodules could not be found.", see).await?;
        Ok(found)
    }

    async fn places(&self) -> Result<(Option<Stamp>, Rules)> {
        let (own, common) = (self.git_dir.clone(), self.repository().common_dir().to_owned());
        blocking(move || {
            let rules =
                [common.join("info/exclude"), common.join("config"), own.join("config.worktree")];
            Ok((Stamp::read(&own.join("index")), Rules(rules.map(|file| Stamp::read(&file)))))
        })
        .await
    }

    /// Check all tracked files, and look for new ones where something could have appeared. `None`
    /// when that is not enough.
    ///
    /// A file that is not in one of these places was not new before and did not appear since. It
    /// can only be new now if Git no longer tracks it. Then the last commit still has it, and it is
    /// listed as deleted in the index, or it left with the move to the current commit.
    async fn look_again(
        &self,
        known: Option<Known>,
        submodule_edits: bool,
    ) -> Result<Option<(Status, Option<Known>)>> {
        let (index, rules) = self.places().await?;
        let known = known.filter(|known| known.rules == rules);
        let slow = known.as_ref().is_some_and(|known| known.slow);
        let before = known.as_ref().map(|known| known.head);
        let began = Instant::now();
        let tracked = async {
            let status = self.tracked_status(slow, submodule_edits).await?;
            Ok::<_, Error>((status, began.elapsed() > SLOW))
        };
        let new = async {
            let revisited = match known {
                Some(Known { folders, changed, .. }) => {
                    let found = self.revisit_folders(folders).await?;
                    found.map(|(folders, mut near)| {
                        near.extend(changed);
                        (folders, near)
                    })
                }
                None => None,
            };
            let (folders, near) = match revisited {
                Some(found) => found,
                None => self.list_folders().await?,
            };
            let new = self.new_files(&near).await?;
            Ok((folders, near, new))
        };
        let ((mut status, slow), (folders, near, mut new)) = tokio::try_join!(tracked, new)?;

        let settled = self.places().await?.0 == index;
        let mut left = BTreeSet::new();
        match (before, status.head.commit) {
            // The folders were listed just now. Only the index could have changed since.
            (None, _) if settled => {}
            (None, _) => return Ok(None),
            (Some(before), now) if before == now => {}
            (Some(Some(before)), Some(now)) => match self.left_between(before, now).await? {
                Some(found) => left = found,
                None => return Ok(None),
            },
            _ => return Ok(None),
        }
        for change in &status.changes {
            match change.staged {
                Some(ChangeKind::Deleted) => left.extend([change.path.clone()]),
                Some(ChangeKind::Renamed) => left.extend(change.from.clone()),
                _ => {}
            }
        }
        left.retain(|path| !near.contains(path));
        new.extend(self.new_files(&left).await?);
        status.total += new.len();
        let room = Status::MOST_CHANGES.saturating_sub(status.changes.len());
        status.changes.extend(new.into_iter().take(room).map(Change::new_file));

        // With more, `changed` would not be all of them.
        let next = (status.total == status.changes.len()).then(|| {
            // What the index lost while we looked can be in neither answer.
            let mut changed = if settled { BTreeSet::new() } else { near };
            for change in &status.changes {
                changed.extend(std::iter::once(&change.path).chain(&change.from).cloned());
            }
            Known { folders, head: status.head.commit, changed, rules, slow }
        });
        Ok(Some((status, next)))
    }

    /// Files the commit `after` lacks and `before` had. `None` when there are very many, or the
    /// commits cannot be compared.
    async fn left_between(&self, before: Oid, after: Oid) -> Result<Option<BTreeSet<RepoPath>>> {
        let options = ["diff-tree", "-r", "-z", "--name-only", "--no-renames", "--diff-filter=D"];
        let call = self.read(options).args([before.to_string(), after.to_string()]);
        let mut left = BTreeSet::new();
        let read = call.records("The last commits could not be compared.", |path| {
            if left.len() <= MOST_LEFT {
                left.insert(RepoPath::new(path));
            }
            Ok(())
        });
        match read.await {
            Ok(()) => Ok((left.len() <= MOST_LEFT).then_some(left)),
            Err(error) if error.has_code("git-timeout") => Err(error),
            Err(_) => Ok(None),
        }
    }

    /// Which of these files are new: they exist, and Git neither tracks nor ignores them. Another
    /// repository is one thing, whose name ends with `/`.
    async fn new_files(&self, near: &BTreeSet<RepoPath>) -> Result<BTreeSet<RepoPath>> {
        let (root, places) = (self.root.clone(), outermost(near));
        // Most of what comes and goes has gone again: temporary files of editors and builds.
        let mut there: Vec<(RepoPath, bool)> = blocking(move || {
            let found = |path: &RepoPath| std::fs::symlink_metadata(path.within(&root)?).ok();
            // Git does not know pipes, sockets and devices.
            let counts = |found: &Metadata| found.is_file() || found.is_dir() || found.is_symlink();
            let with = |path: RepoPath| {
                let found = found(&path).filter(counts)?;
                Some((path, found.is_dir()))
            };
            Ok(places.into_iter().filter_map(with).collect())
        })
        .await?;
        let mut new = BTreeSet::new();
        if there.len() > MOST_PLACES {
            let paths: Vec<RepoPath> = there.iter().map(|(path, _)| path.clone()).collect();
            let kept: FxHashSet<_> = self.not_ignored(&paths).await?.into_iter().collect();
            there.retain(|(path, _)| kept.contains(path));
        }
        let lead = "New files could not be found.";
        if there.len() > MOST_PLACES {
            // Files whose name Git does not list. One pass over all names, however many these are.
            let files = there.extract_if(.., |(_, folder)| !*folder).map(|(path, _)| path);
            new.extend(files);
            let all = self.read(["ls-files", "-z", "--cached"]).config("core.fsmonitor=false");
            all.records(lead, |name| {
                new.remove(&RepoPath::new(name));
                Ok(())
            })
            .await?;
        }
        // Each is compared with every name found, so not too many at a time.
        for places in there.chunks(MOST_PLACES) {
            self.read(["ls-files", "--others", "--exclude-standard", "-z", "--"])
                .args(places.iter().map(|(path, _)| from_git(path.bytes())))
                .global("--literal-pathspecs")
                .config("core.fsmonitor=false")
                .records(lead, |path| {
                    new.insert(RepoPath::new(path));
                    Ok(())
                })
                .await?;
        }
        Ok(new)
    }
}

/// The places that are not inside another one. Asked about both, Git overlooks that the outer one
/// is a repository of its own.
fn outermost(places: &BTreeSet<RepoPath>) -> Vec<RepoPath> {
    let inside = |place: &RepoPath| {
        let name = place.bytes();
        memchr::memchr_iter(b'/', name).any(|end| {
            end + 1 < name.len()
                && (places.contains(&RepoPath::new(&name[..end]))
                    || places.contains(&RepoPath::new(&name[..=end])))
        })
    };
    places.iter().filter(|place| !inside(place)).cloned().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_place_covers_everything_in_it() {
        let nested = ["own/a/b", "own", "own-not/a", "other/", "other/a", "x"].map(RepoPath::from);
        let kept: Vec<String> = outermost(&nested.into()).iter().map(ToString::to_string).collect();
        assert_eq!(kept, ["other/", "own", "own-not/a", "x"]);
    }
}
