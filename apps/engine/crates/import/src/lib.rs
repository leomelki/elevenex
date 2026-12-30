//! Taking over what the earlier, Node-based engine knew.
//!
//! Happens once, at the first start on a machine that has its `elevenex.db`.
//! That file and everything beside it is only read. All rows arrive in one
//! transaction together with the note that they did, so an interrupted attempt
//! leaves nothing and the next start tries again.
//!
//! ```text
//!  earlier   reads the rows, and makes sure that nobody else writes them
//!  places    looks at what is on disk of its repositories and checkouts
//!  tasks, talks, choices, papers    say the same in the words of this engine
//! ```
//!
//! Nobody else depends on this crate but the server, in two places. Once all
//! machines have had their first start it can be deleted with them, and with
//! `chat::Options::earlier_uploads`.

mod choices;
mod earlier;
mod papers;
mod places;
mod talks;
mod tasks;

use base::{Context, Error, Kind, Millis, Result};
use choices::Defaults;
use earlier::Earlier;
use git::Git;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use store::{Connection, Setting, Store};
use talks::ClaudeFolders;

const KEY: &str = "import";
const FILE: &str = "elevenex.db";
const UPLOADS: &str = "chat-attachments";

/// What came over, for the person to read.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Report {
    /// The folder of the earlier version, which is as it was.
    pub from: PathBuf,
    pub at: i64,
    /// Why nothing came over. It is tried again until there is a project.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed: Option<String>,
    pub projects: usize,
    pub repositories: usize,
    pub open_tasks: usize,
    pub closed_tasks: usize,
    pub conversations: usize,
    pub artefacts: usize,
    pub attachments: usize,
    pub presets: usize,
    /// What stayed behind, and how much of it.
    pub left: Vec<Left>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Left {
    pub what: String,
    pub count: usize,
}

impl Report {
    /// `None` on a machine that never had the earlier version.
    pub async fn read(store: &Store) -> Result<Option<Self>> {
        let report: Setting<Option<Self>> = store.setting(KEY).await?;
        Ok(report.value)
    }

    /// Where messages from before say that their attachments are.
    pub fn earlier_uploads(&self) -> Option<PathBuf> {
        self.failed.is_none().then(|| self.from.join(UPLOADS))
    }
}

/// Take everything over if this is the first start. Only an earlier engine that
/// is still running is an error; whatever else goes wrong is in the report, and
/// the engine starts with nothing in it.
pub async fn take_over(store: &Store, git: &Git, data: &Path) -> Result<()> {
    let Some(folder) = earlier_data(data) else { return Ok(()) };
    let known: Setting<Option<Report>> = store.setting(KEY).await?;
    let is_done = known.value.is_some_and(|report| report.failed.is_none());
    if is_done || !is_empty(store).await? {
        return Ok(());
    }
    let file = folder.join(FILE);
    let opened = blocking(move || earlier::open(&file)).await;
    let brought = match opened {
        Ok(db) => bring(db, store, git, data, &folder).await,
        Err(error) if error.has_code("earlier-engine-running") => return Err(error),
        Err(error) => Err(error),
    };
    match brought {
        Ok(report) => tracing::info!(?report, "took over the data of the earlier version"),
        Err(error) => {
            tracing::error!(?error, "the data of the earlier version was not taken over");
            let failed = Some(error.message().to_owned());
            let report = Report { from: folder, at: Millis::now().0, failed, ..Report::default() };
            store.write(move |db| Setting::save(db, KEY, &report, None)).await?;
        }
    }
    Ok(())
}

/// In the same folder, beside it, or where a computer that others work on kept
/// it: `desktop-remote` beside `server` under `~/.elevenex` or `%LOCALAPPDATA%\Elevenex`.
fn earlier_data(data: &Path) -> Option<PathBuf> {
    let home = data.parent();
    let shared = home
        .filter(|home| {
            home.ends_with(".elevenex/server") || cfg!(windows) && home.ends_with("Elevenex/server")
        })
        .and_then(Path::parent);
    let folders = [
        Some(data.to_owned()),
        home.map(|home| home.join("data")),
        shared.map(|all| all.join("desktop-remote").join("data")),
    ];
    folders.into_iter().flatten().find(|folder| folder.join(FILE).is_file())
}

async fn is_empty(store: &Store) -> Result<bool> {
    let sql = "SELECT NOT EXISTS (SELECT 1 FROM project)";
    store.read(move |db| Ok(db.query_row(sql, [], |row| row.get(0))?)).await
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    let done = tokio::task::spawn_blocking(work).await;
    done.map_err(|error| Error::internal("Reading earlier data stopped.").source_error(error))?
}

async fn bring(
    db: Connection,
    store: &Store,
    git: &Git,
    data: &Path,
    folder: &Path,
) -> Result<Report> {
    let (db, earlier) = blocking(move || {
        let earlier = Earlier::read(&db)
            .context(Kind::Internal, "The earlier database could not be read.")?;
        Ok((db, earlier))
    })
    .await?;
    let places = places::look(git, &earlier).await?;

    // Files first. If the rest fails they are found again, or cleaned up.
    let (from, artefacts, uploads) =
        (folder.join(UPLOADS), data.join("artefacts"), data.join("attachments"));
    let home = proc::Environment::current().home();
    let (db, earlier, papers, attachments, claude) = blocking(move || {
        let tasks = earlier.tasks.iter().map(|task| task.id).collect();
        let papers = papers::save(&db, &tasks, &artefacts)?;
        let kept = talks::sort(&earlier).kept.iter().map(|talk| talk.id).collect();
        let attachments = papers::attachments(&from, &uploads, &kept)?;
        let usual = home.map(|home| home.join(".claude"));
        let claude = ClaudeFolders::read(&earlier.settings.claude_folders, usual.as_deref());
        Ok((db, earlier, papers, attachments, claude))
    })
    .await?;

    let mut report = Report {
        from: folder.to_owned(),
        at: Millis::now().0,
        attachments: attachments.copied,
        ..Report::default()
    };
    let write = store.write(move |new| {
        let sorted = talks::sort(&earlier);
        let mut talked_in: FxHashMap<i64, i64> = FxHashMap::default();
        for talk in &sorted.kept {
            let last = talked_in.entry(talk.task.unwrap_or_default()).or_default();
            *last = (*last).max(talk.updated);
        }
        report.projects = tasks::projects(new, &earlier)?;
        let became = tasks::repositories(new, &earlier, &places)?;
        report.repositories = became.values().collect::<FxHashSet<_>>().len();
        let entered = tasks::checkouts(new, &earlier, &places, &became)?;
        let tasks = tasks::tasks(new, &earlier, &places, &became, &entered, &talked_in)?;
        (report.open_tasks, report.closed_tasks) = (tasks.open.len(), tasks.closed.len());
        let all: FxHashSet<i64> = tasks.open.union(&tasks.closed).copied().collect();
        let defaults = Defaults::read(&earlier.settings);
        report.conversations =
            talks::insert(new, &sorted.kept, &all, &tasks.closed, &defaults, &claude)?;
        report.presets = defaults.insert(new, &earlier.settings)?;
        tasks::go_on_counting(new, &earlier)?;
        let damaged = papers.damaged;
        report.artefacts = papers::insert(new, papers.saved, &all)?;

        let of_other = sorted.kept.len() - report.conversations;
        let left = [
            ("conversations with the earlier assistant for several tasks", sorted.of_assistant),
            ("side discussions of plans and changes", sorted.asides),
            ("conversations whose task was deleted", sorted.without_task + of_other),
            ("temporary conversations", sorted.temporary),
            ("conversations with agents that are not supported any more", sorted.unknown_agent),
            ("artefacts whose contents are damaged", damaged),
            ("attachments that could not be read", attachments.unreadable),
        ];
        let left = left.into_iter().chain(earlier.dropped.iter().copied());
        report.left = left
            .filter(|(_, count)| *count > 0)
            .map(|(what, count)| Left { what: what.to_owned(), count })
            .collect();
        Setting::save(new, KEY, &report, None)?;
        Ok(report)
    });
    let report = write.await;
    // Until here nobody else could change what was read.
    blocking(move || {
        drop(db);
        Ok(())
    })
    .await?;
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_what_belongs_to_the_same_kind_of_engine() {
        let folder = testkit::folder().unwrap();
        let all = folder.path().join(".elevenex");
        let put = |of: &str| {
            std::fs::create_dir_all(all.join(of)).unwrap();
            std::fs::write(all.join(of).join(FILE), "").unwrap();
        };
        put("desktop-remote/data");
        assert_eq!(earlier_data(&all.join("desktop/engine")), None, "that is another engine's");
        assert_eq!(earlier_data(&all.join("server/data")), Some(all.join("desktop-remote/data")));
        put("desktop/data");
        assert_eq!(earlier_data(&all.join("desktop/engine")), Some(all.join("desktop/data")));
    }
}
