//! Which repository a message is about, and the project it belongs to. Made if
//! there is none: a person who types a message has nothing to set up first.

use super::{FoundRepository, SEARCH, linked, mention, place};
use crate::{
    Appearance, NewProject, Source, Work,
    project::{absolute_in, check_active},
    task::path_text,
};
use base::{Context, Error, Kind, ProjectId, RepoId, Result};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::sync::{Mutex as Turn, OwnedMutexGuard};

/// What is known about where the work is. Everything can be left out.
#[derive(Clone, Debug, Default)]
pub struct Wanted {
    /// The result is in this project.
    pub project: Option<ProjectId>,
    /// Folders in repositories. The first is home, and the others come along.
    pub paths: Vec<String>,
    /// Without a path, whatever it names is home.
    pub text: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Home {
    pub project: ProjectId,
    pub repo: RepoId,
}

/// While there are repositories to choose from, how long a search that goes on
/// may still bring the one that the message names.
const BRIEFLY: Duration = Duration::from_secs(2);
/// A disk that says nothing for longer is as good as gone.
const ANSWER: Duration = Duration::from_secs(3);
/// Of names that are taken before giving up.
const TRIES: u32 = 100;

enum Choice {
    Here(Top),
    Clone(mention::Address),
    /// There is none on this machine.
    New,
}

/// A repository by its own checkout, or by its folder if it is bare.
#[derive(Clone)]
struct Top {
    path: String,
    common_dir: String,
}

/// What is being made, so that two messages do not make it twice.
#[derive(Default)]
pub(crate) struct Making(Mutex<FxHashMap<String, Weak<Turn<()>>>>);

impl Making {
    async fn enter(&self, what: &str) -> OwnedMutexGuard<()> {
        let turn = {
            let mut turns = self.0.lock();
            turns.retain(|_, turn| turn.strong_count() > 0);
            let known = turns.get(what).and_then(Weak::upgrade);
            known.unwrap_or_else(|| {
                let turn = Arc::new(Turn::new(()));
                turns.insert(what.to_owned(), Arc::downgrade(&turn));
                turn
            })
        };
        turn.lock_owned().await
    }
}

impl Work {
    /// The repository for a message, in a project. In this order: the first
    /// path, what the text names, the last used one of the project, the last
    /// used one of the machine, and a new one. The address of a repository that
    /// is not here is cloned. Nothing that exists is changed or written to.
    pub async fn home_for(&self, wanted: Wanted) -> Result<Home> {
        let Wanted { project, paths, text } = wanted;
        if let Some(project) = project {
            self.0.store.read(move |db| check_active(db, project)).await?;
        }
        let mut tops = Vec::with_capacity(paths.len());
        for path in &paths {
            let path = absolute_in(path, self.home_folder())?;
            tops.push(self.top(path).await?);
        }
        let mut tops = tops.into_iter();
        let choice = match tops.next() {
            Some(first) => Choice::Here(first),
            None => self.choose(project, &text).await?,
        };
        let home = match choice {
            Choice::Here(top) => self.settle_in(project, &top).await?,
            Choice::Clone(address) => self.cloned(project, &address).await?,
            Choice::New => self.created(project, &text).await?,
        };
        for top in tops {
            self.settle_in(Some(home.project), &top).await?;
        }
        Ok(home)
    }

    fn home_folder(&self) -> Option<PathBuf> {
        self.0.finder.places.get().map(|places| places.home.clone())
    }

    /// The repository that contains a folder or file.
    async fn top(&self, path: PathBuf) -> Result<Top> {
        let repository = self.0.git.open(path).await?.repository;
        let common_dir = repository.common_dir();
        Ok(Top {
            path: path_text(repository.main_root().unwrap_or(common_dir))?,
            common_dir: path_text(common_dir)?,
        })
    }

    async fn choose(&self, project: Option<ProjectId>, text: &str) -> Result<Choice> {
        let home = self.home_folder().unwrap_or_default();
        let mentions = mention::Mentions::of(text, &home);
        for path in &mentions.paths {
            let top = tokio::time::timeout(ANSWER, self.named_path(path, &home)).await;
            if let Ok(Some(top)) = top {
                return Ok(Choice::Here(top));
            }
        }
        let mut known = self.repositories(Duration::ZERO).await?;
        let mut named = self.named(&mentions, &known.repositories).await?;
        if named.is_none() && known.searching && project.is_none() {
            let patience = if known.repositories.is_empty() { SEARCH } else { BRIEFLY };
            known = self.repositories(patience).await?;
            named = self.named(&mentions, &known.repositories).await?;
        }
        if let Some(named) = named
            && let Ok(top) = self.top(named.path.into()).await
        {
            return Ok(Choice::Here(top));
        }
        if let Some((_, address)) = mentions.addresses.into_iter().next() {
            return Ok(Choice::Clone(address));
        }
        if let Some(project) = project {
            let of_project = self.0.store.read(move |db| linked(db, Some(project))).await?;
            if let Some(last) = of_project.into_iter().next() {
                let FoundRepository { path, common_dir, .. } = last;
                return Ok(Choice::Here(Top { path, common_dir }));
            }
        }
        for last in known.repositories {
            // It may have been deleted since, or be on a disk that is not there.
            let top = tokio::time::timeout(ANSWER, self.top(last.path.into())).await;
            if let Ok(Ok(top)) = top {
                return Ok(Choice::Here(top));
            }
        }
        Ok(Choice::New)
    }

    /// The repository of a path in a text, if it leads anywhere. What it names
    /// may not exist yet, but its folder does.
    async fn named_path(&self, path: &Path, home: &Path) -> Option<Top> {
        for path in path.ancestors() {
            if tokio::fs::metadata(path).await.is_ok() {
                let top = self.top(path.to_path_buf()).await.ok()?;
                // Settings kept in a repository do not make everything in the
                // home folder a part of it.
                let whole = git::canonical(home).is_ok_and(|home| Path::new(&top.path) == home);
                return (!whole).then_some(top);
            }
        }
        None
    }

    /// The known repository that a text names first.
    async fn named(
        &self,
        mentions: &mention::Mentions,
        known: &[FoundRepository],
    ) -> Result<Option<FoundRepository>> {
        let by_name = known.iter().enumerate().filter_map(|(at, repository)| {
            let place = mentions.named(&repository.name)?;
            // At one place the longest name, and of one name the last used.
            Some(((place, usize::MAX - repository.name.len(), at), repository))
        });
        let mut best = by_name.min_by_key(|(order, _)| *order);
        if !mentions.addresses.is_empty() {
            let folders: Vec<_> = known.iter().map(|one| one.common_dir.clone()).collect();
            let wanted = mentions.addresses.clone();
            let guarded = self.home_folder().unwrap_or_default();
            let linked: Vec<_> = known.iter().map(|one| one.repo_id.is_some()).collect();
            let here = tokio::task::spawn_blocking(move || {
                let ids = folders.iter().zip(linked).map(|(folder, linked)| {
                    let folder = Path::new(folder);
                    if !linked && place::is_guarded(&guarded, folder) {
                        return Vec::new();
                    }
                    let remotes = place::remotes(folder).into_iter();
                    remotes.filter_map(|url| mention::Address::id_of(&url)).collect()
                });
                let ids: Vec<Vec<String>> = ids.collect();
                let mut found = wanted.iter().filter_map(|(place, address)| {
                    Some((*place, ids.iter().position(|ids| ids.contains(&address.id))?))
                });
                found.next()
            });
            let here = here.await.context(Kind::Internal, "The repositories were not read.")?;
            if let Some((place, at)) = here
                && best.as_ref().is_none_or(|((other, ..), _)| place < *other)
            {
                best = Some(((place, 0, at), &known[at]));
            }
        }
        Ok(best.map(|(_, repository)| repository.clone()))
    }

    /// A repository that is here, in the project or else in the one that used
    /// it last, or in a new one named after it.
    async fn settle_in(&self, project: Option<ProjectId>, top: &Top) -> Result<Home> {
        let _turn = self.0.finder.making.enter(&top.common_dir).await;
        let common_dir = top.common_dir.clone();
        let known = self.0.store.read(move |db| {
            let all = linked(db, project)?.into_iter();
            Ok(all
                .filter(|one| one.common_dir == common_dir)
                .find_map(|one| Some(Home { project: one.project_id?, repo: one.repo_id? })))
        });
        if let Some(home) = known.await? {
            return Ok(home);
        }
        self.link_to(project, Source { path: top.path.clone(), ..Source::default() }).await
    }

    async fn cloned(&self, project: Option<ProjectId>, address: &mention::Address) -> Result<Home> {
        let code = self.code_folder()?;
        let _turn = self.0.finder.making.enter(&address.id).await;
        for number in 1..=TRIES {
            let folder = code.join(numbered(&address.name, number, "-"));
            if !is_taken(&folder).await {
                let source = Source {
                    path: path_text(&folder)?,
                    clone: Some(address.url.clone()),
                    initialize: false,
                };
                return self.link_to(project, source).await;
            }
            // Cloned before, perhaps for a message whose answer was lost.
            let git_dir = folder.join(".git");
            let remotes = tokio::task::spawn_blocking(move || place::remotes(&git_dir)).await;
            let remotes = remotes.unwrap_or_default();
            let same = |url: &String| mention::Address::id_of(url).as_ref() == Some(&address.id);
            if remotes.iter().any(same)
                && let Ok(top) = self.top(folder).await
            {
                return self.settle_in(project, &top).await;
            }
        }
        Err(no_folder(&code))
    }

    async fn created(&self, project: Option<ProjectId>, text: &str) -> Result<Home> {
        let code = self.code_folder()?;
        let _turn = self.0.finder.making.enter("").await;
        // Another message may have made the first one meanwhile.
        let made = self.0.store.read(move |db| linked(db, project)).await?;
        for one in made {
            if let Ok(top) = self.top(one.path.into()).await {
                return self.settle_in(project, &top).await;
            }
        }
        let failed = || format!("{} could not be created.", code.display());
        tokio::fs::create_dir_all(&code).await.context(Kind::Conflict, failed())?;
        let name = mention::short_name(text);
        for number in 1..=TRIES {
            let folder = code.join(numbered(&name, number, "-"));
            match tokio::fs::create_dir(&folder).await {
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                made => made.context(Kind::Conflict, failed())?,
            }
            let source = Source { path: path_text(&folder)?, clone: None, initialize: true };
            let home = self.link_to(project, source).await;
            if home.is_err() {
                // Only if it is still empty, which is how it was made.
                let _ = tokio::fs::remove_dir(&folder).await;
            }
            return home;
        }
        Err(no_folder(&code))
    }

    fn code_folder(&self) -> Result<PathBuf> {
        let home = self.home_folder().ok_or_else(|| {
            Error::unavailable("Your home folder is not known. Choose a repository.")
                .code("no-home")
        })?;
        Ok(home.join("code"))
    }

    async fn link_to(&self, project: Option<ProjectId>, source: Source) -> Result<Home> {
        let detail = match project {
            Some(project) => self.add_repository(project, source).await?,
            None => self.project_after(source).await?,
        };
        // The one that was just linked.
        let repo = detail.repositories.items.iter().map(|repository| repository.id).max();
        let repo = repo.ok_or_else(|| Error::internal("The repository was not linked."))?;
        Ok(Home { project: detail.project.id, repo })
    }

    /// A project named after its repository.
    async fn project_after(&self, source: Source) -> Result<crate::ProjectDetail> {
        let name = Path::new(&source.path).file_name().unwrap_or_default().to_string_lossy();
        let name = base::clip_utf16(name.strip_suffix(".git").unwrap_or(&name), 90).text;
        let name = if name.trim().is_empty() { "Project" } else { name };
        for number in 1..=TRIES {
            let name = numbered(name, number, " ");
            if !self.is_project_name_free(&name).await? {
                continue;
            }
            let (appearance, sources) = (Appearance::default(), vec![source.clone()]);
            match self.create_project(NewProject { name, appearance, sources }).await {
                Err(error) if error.has_code("name-taken") => {}
                made => return made,
            }
        }
        Err(Error::conflict(format!("There are too many projects named “{name}”."))
            .code("name-taken"))
    }
}

fn numbered(name: &str, number: u32, with: &str) -> String {
    if number == 1 { name.to_owned() } else { format!("{name}{with}{number}") }
}

fn no_folder(code: &Path) -> Error {
    Error::conflict(format!("No name was free in {}. Choose a repository.", code.display()))
        .code("path-exists")
}

/// Whatever it is, also a link that leads nowhere.
async fn is_taken(path: &Path) -> bool {
    !matches!(tokio::fs::symlink_metadata(path).await,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound)
}
