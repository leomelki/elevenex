use crate::{
    Exclusive, Oid, Registered, Repository, Worktree,
    names::{branch_slug, check_branch_name},
    refs::{HEADS, REMOTES, Refs},
    repository::blocking,
};
use base::{Error, Result};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::Serialize;
use std::{collections::BTreeSet, path::PathBuf, time::Duration};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Where {
    #[default]
    Everywhere,
    Local,
    Remote,
}

/// Which branches to list.
#[derive(Clone, Debug, Default)]
pub struct BranchQuery {
    /// Part of the name, in any letter case. Empty for all.
    pub text: String,
    pub place: Where,
    /// Matches to skip, from [`BranchPage::next`].
    pub skip: usize,
    /// At most 200 are returned.
    pub limit: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct BranchPage {
    pub branches: Vec<Branch>,
    /// How many match in total.
    pub total: usize,
    pub next: Option<usize>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Branch {
    /// `feature/x`, or `origin/feature/x` for a remote branch.
    pub name: String,
    /// Unambiguous: `refs/heads/…` or `refs/remotes/…`.
    pub full: String,
    pub commit: Oid,
    pub remote: bool,
    /// Checked out in the worktree the question was about.
    pub current: bool,
    /// The branch new work normally starts from.
    pub default: bool,
    /// The worktree that has it checked out.
    pub held_by: Option<PathBuf>,
}

const LONGEST_PAGE: usize = 200;
const COMMON_DEFAULTS: [&str; 4] = ["main", "master", "trunk", "develop"];

impl Repository {
    /// Search branches by name, best match first; without a text, the current
    /// and default branch come first. Reads names only, and the commits of the
    /// page returned. `from` marks the current branch.
    pub async fn branches(
        &self,
        query: BranchQuery,
        from: Option<&Worktree>,
    ) -> Result<BranchPage> {
        let (default, worktrees) = tokio::try_join!(self.default_base(), self.worktrees())?;
        self.branch_page(query, from, default.as_deref(), &worktrees).await
    }

    /// Search with the same default and worktree assignments across pages
    /// (for example, the local and remote halves of the branch picker).
    pub async fn branch_page(
        &self,
        query: BranchQuery,
        from: Option<&Worktree>,
        default: Option<&str>,
        worktrees: &[Registered],
    ) -> Result<BranchPage> {
        let default = default.map(str::to_owned);
        let current = from
            .and_then(|from| worktrees.iter().find(|entry| entry.root == from.root))
            .and_then(|entry| entry.holds.clone())
            .map(|name| format!("{HEADS}{name}"));
        let held: FxHashMap<String, PathBuf> = worktrees
            .iter()
            .filter_map(|entry| {
                Some((format!("{HEADS}{}", entry.holds.as_ref()?), entry.root.clone()))
            })
            .collect();
        let refs = self.refs().await?;
        blocking(move || {
            let text = query.text.trim().to_lowercase();
            let mut matches: Vec<(u8, usize, String)> = names(&refs, query.place)
                .into_iter()
                .filter_map(|full| {
                    let shown = shown(&full);
                    let special = query.text.is_empty()
                        && (current.as_ref() == Some(&full) || default.as_ref() == Some(&full));
                    let rank = if special { 0 } else { rank(shown, &full, &text)? };
                    let length = if query.text.is_empty() { 0 } else { shown.len() };
                    Some((rank, length, full))
                })
                .collect();
            let total = matches.len();
            let limit = query.limit.clamp(1, LONGEST_PAGE);
            let end = query.skip.saturating_add(limit);
            // Partition by the complete ordering, but sort only this page.
            if end < total {
                matches.select_nth_unstable(end);
                matches.truncate(end);
            }
            if query.skip > 0 && query.skip < matches.len() {
                matches.select_nth_unstable(query.skip);
            }
            matches[query.skip.min(total)..].sort_unstable();
            let mut branches = Vec::with_capacity(limit);
            for (_, _, full) in matches.into_iter().skip(query.skip) {
                // Deleted since its name was read.
                let Some(commit) = refs.find(&full)? else { continue };
                branches.push(Branch {
                    name: shown(&full).to_owned(),
                    commit,
                    remote: full.starts_with(REMOTES),
                    current: current.as_ref() == Some(&full),
                    default: default.as_ref() == Some(&full),
                    held_by: held.get(&full).cloned(),
                    full,
                });
            }
            Ok(BranchPage { branches, total, next: (end < total).then_some(end) })
        })
        .await
    }

    /// The full name of the branch new work normally starts from: the default
    /// of `origin` or else of another remote, then a local branch with a usual
    /// name. `None` in an empty or unusual repository.
    pub async fn default_base(&self) -> Result<Option<String>> {
        let refs = self.refs().await?;
        blocking(move || {
            let exists = |name: String| Ok::<_, Error>(refs.find(&name)?.map(|_| name));
            let mut remotes = vec!["origin".to_owned(), "upstream".to_owned()];
            // Preserve reftable's preference for either explicit remote HEAD
            // over guessing a conventional branch name.
            if !refs.are_files() {
                for remote in &remotes {
                    if let Some(head) = refs.symbolic(&format!("{REMOTES}{remote}/HEAD"))?
                        && let Some(found) = exists(head)?
                    {
                        return Ok(Some(found));
                    }
                }
            }
            let mut tried = 0;
            loop {
                while let Some(remote) = remotes.get(tried) {
                    tried += 1;
                    let head = refs.symbolic(&format!("{REMOTES}{remote}/HEAD"))?;
                    let named = head.map(exists).transpose()?.flatten();
                    if named.is_some() {
                        return Ok(named);
                    }
                    for name in COMMON_DEFAULTS {
                        if let Some(found) = exists(format!("{REMOTES}{remote}/{name}"))? {
                            return Ok(Some(found));
                        }
                    }
                }
                // Other remotes are rare. Only then look at every name.
                if tried > 2 {
                    break;
                }
                let others: BTreeSet<String> = names(&refs, Where::Remote)
                    .iter()
                    .filter_map(|name| name[REMOTES.len()..].split_once('/'))
                    .map(|(remote, _)| remote.to_owned())
                    .filter(|remote| !remotes.contains(remote))
                    .collect();
                if others.is_empty() {
                    break;
                }
                remotes.extend(others);
            }
            for name in COMMON_DEFAULTS {
                if let Some(found) = exists(format!("{HEADS}{name}"))? {
                    return Ok(Some(found));
                }
            }
            Ok(None)
        })
        .await
    }

    /// Check that a branch with this name can be created now.
    pub async fn check_new_branch(&self, name: &str) -> Result<()> {
        check_branch_name(name)?;
        let (refs, name) = (self.refs().await?, name.to_owned());
        blocking(move || match in_the_way(&Taken::read(&refs), &name) {
            None => Ok(()),
            Some(other) if other == name => {
                Err(Error::conflict(format!("The branch “{name}” already exists."))
                    .code("branch-exists"))
            }
            Some(other) => Err(Error::conflict(format!(
                "Git cannot have the branch “{name}” next to “{other}”."
            ))
            .code("branch-exists")),
        })
        .await
    }

    /// A free branch name for a task title. `reserved` are names that will be
    /// created soon. The name is not reserved by asking.
    pub async fn unique_branch(&self, title: &str, reserved: &[String]) -> Result<String> {
        let (refs, stem) = (self.refs().await?, branch_slug(title));
        let reserved = reserved.to_vec();
        blocking(move || {
            let mut taken = Taken::read(&refs);
            taken.extend(reserved);
            let free = |name: &String| in_the_way(&taken, name).is_none();
            // One more candidate than there are names, so one of them is free
            // unless the stem itself is a folder of branches.
            let numbered = (2..taken.names.len() + 4).map(|n| format!("{stem}-{n}"));
            std::iter::once(stem.clone())
                .chain(numbered)
                .find(free)
                .ok_or_else(|| Error::conflict("No free branch name was found."))
        })
        .await
    }

    /// Rename a branch with its settings and history, also where it is checked
    /// out.
    pub async fn rename_branch(&self, turn: &Exclusive, from: &str, to: &str) -> Result<()> {
        self.repo.turn.check(turn)?;
        if from == to {
            return Ok(());
        }
        let only_case = from.eq_ignore_ascii_case(to);
        if only_case {
            check_branch_name(to)?
        } else {
            self.check_new_branch(to).await?
        }
        let lead = format!("“{from}” could not be renamed.");
        if self.find_ref(&format!("{HEADS}{from}")).await?.is_none() {
            return Err(
                Error::not_found(format!("{lead} It no longer exists.")).code("missing-ref")
            );
        }
        // On a case-insensitive disk the new name looks taken by the old one.
        let force = if only_case { "-M" } else { "-m" };
        let call = self.change(["branch", force, "--", from, to], Duration::from_secs(60));
        let turn = turn.clone();
        self.repo
            .host
            .finish(|end| async move {
                let _turn = turn;
                call.settle_ok(&end, &lead).await.map(drop)
            })
            .await
    }
}

/// Names of local or remote branches without aliases such as `origin/HEAD`.
fn names(refs: &Refs, place: Where) -> FxHashSet<String> {
    let prefixes: &[&str] = match place {
        Where::Everywhere => &[HEADS, REMOTES],
        Where::Local => &[HEADS],
        Where::Remote => &[REMOTES],
    };
    let mut names = FxHashSet::default();
    for prefix in prefixes {
        // Files first: packing moves a ref from a file to `packed`.
        names.extend(refs.loose_names(prefix));
        let packed = refs.packed.names(prefix);
        names.extend(packed.filter_map(|name| String::from_utf8(name.to_vec()).ok()));
    }
    names.retain(|name| !(name.starts_with(REMOTES) && name.ends_with("/HEAD")));
    names
}

fn shown(full: &str) -> &str {
    full.strip_prefix(HEADS).or_else(|| full.strip_prefix(REMOTES)).unwrap_or(full)
}

/// How well a name matches: exactly, at its start, at the start of a word, or
/// somewhere. A remote branch also matches without the remote's name.
fn rank(shown: &str, full: &str, text: &str) -> Option<u8> {
    if text.is_empty() {
        return Some(1);
    }
    let name = shown.to_lowercase();
    let short = match full.starts_with(REMOTES) {
        true => name.split_once('/').map_or(name.as_str(), |(_, rest)| rest),
        false => &name,
    };
    if name == text || short == text {
        return Some(0);
    }
    if name.starts_with(text) || short.starts_with(text) {
        return Some(1);
    }
    let mut places = name.match_indices(text).map(|(at, _)| at).peekable();
    places.peek()?;
    let starts_word = |at: usize| name[..at].ends_with(['/', '-', '_', '.']);
    Some(if places.any(starts_word) { 2 } else { 3 })
}

/// Local branch names as the disk compares them.
struct Taken {
    names: BTreeSet<String>,
    fold: bool,
}

impl Taken {
    fn read(refs: &Refs) -> Self {
        // Refs are files, so on these systems `Fix` and `fix` are the same one.
        let fold = cfg!(any(windows, target_os = "macos"));
        let mut taken = Self { names: BTreeSet::new(), fold };
        taken.extend(names(refs, Where::Local).iter().map(|name| shown(name).to_owned()));
        taken
    }
    fn key(&self, name: &str) -> String {
        if self.fold { name.to_lowercase() } else { name.to_owned() }
    }
    fn extend(&mut self, names: impl IntoIterator<Item = String>) {
        for name in names {
            let key = self.key(&name);
            self.names.insert(key);
        }
    }
}

/// The branch that keeps `name` from being created: itself, one that would be
/// a folder on its path, or one inside a folder of its name.
fn in_the_way(taken: &Taken, name: &str) -> Option<String> {
    let key = taken.key(name);
    if taken.names.contains(&key) {
        return Some(name.to_owned());
    }
    let parents = key.match_indices('/').map(|(at, _)| &key[..at]);
    if let Some(parent) = parents.into_iter().find(|parent| taken.names.contains(*parent)) {
        return Some(parent.to_owned());
    }
    let folder = format!("{key}/");
    let inside = taken.names.range(folder.clone()..).next();
    inside.filter(|other| other.starts_with(&folder)).cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranks_exact_then_start_then_word_then_anywhere() {
        let local = |name: &str, text: &str| rank(name, &format!("{HEADS}{name}"), text);
        assert_eq!(local("Login", "login"), Some(0));
        assert_eq!(local("login-fix", "login"), Some(1));
        assert_eq!(local("fix/login", "login"), Some(2));
        assert_eq!(local("prologins", "login"), Some(3));
        assert_eq!(local("other", "login"), None);
        assert_eq!(rank("origin/login", "refs/remotes/origin/login", "login"), Some(0));
        assert_eq!(rank("origin/x", "refs/remotes/origin/x", "orig"), Some(1));
    }
}
