//! Projects and the repositories linked to them.

mod appearance;
mod remove;
mod source;

pub use appearance::{Appearance, Hue, Image, Look};
pub use source::Source;
pub(crate) use source::absolute_in;

use crate::{Work, text};
use base::{Error, Millis, ProjectId, RepoId, Result, TaskId, Topic};
use serde::Serialize;
use source::Linked;
use store::{Connection, OptionalExtension, Outcome, Transaction, params};

/// `WorkspacePage` in `packages/shared`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
}

impl<T> Page<T> {
    /// From one more item than fits, so that a full page knows it is the last.
    pub(crate) fn cut(mut items: Vec<T>, limit: usize, cursor: impl Fn(&T) -> String) -> Self {
        let more = items.len() > limit;
        items.truncate(limit);
        let next_cursor = items.last().filter(|_| more).map(cursor);
        Self { items, next_cursor }
    }
    pub(crate) fn map<U>(self, change: impl Fn(T) -> U) -> Page<U> {
        Page { items: self.items.into_iter().map(change).collect(), next_cursor: self.next_cursor }
    }
}

/// `WorkspaceProject` in `packages/shared`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: ProjectId,
    pub name: String,
    /// Left out of lists, where it would only cost.
    pub agent_instructions: Option<String>,
    #[serde(skip_serializing_if = "Appearance::is_plain")]
    pub appearance: Appearance,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<Millis>,
}

/// `WorkspaceRepository` in `packages/shared`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Repository {
    pub id: RepoId,
    pub project_id: ProjectId,
    pub name: String,
    pub path: String,
    /// What new tasks start from, if somebody chose it.
    pub default_base: Option<String>,
}

/// `WorkspaceProjectDetail` in `packages/shared`.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ProjectDetail {
    pub project: Project,
    pub repositories: Page<Repository>,
}

pub struct NewProject {
    pub name: String,
    pub appearance: Appearance,
    /// 1 to 20.
    pub sources: Vec<Source>,
}

/// Fields that are `None` stay as they are.
#[derive(Clone, Debug, Default)]
pub struct ProjectChange {
    pub name: Option<String>,
    /// Empty removes them.
    pub instructions: Option<String>,
    /// Replaces all of it, except an image that is not mentioned.
    pub appearance: Option<Appearance>,
}

const LONGEST_NAME: usize = 100;
const LONGEST_INSTRUCTIONS: usize = 100_000;
const MOST_REPOSITORIES: usize = 20;
/// Of one project, over time. Far more than anybody links, but a page.
const MOST_LINKED: u32 = 100;

fn project_name(name: &str) -> Result<String> {
    text::line(name, LONGEST_NAME, "a project name")
}
fn name_taken(name: &str) -> Error {
    Error::conflict(format!("There already is a project named “{name}”.")).code("name-taken")
}

impl Work {
    /// Names are unique in any letter case, also among archived projects.
    pub async fn is_project_name_free(&self, name: &str) -> Result<bool> {
        let name = project_name(name)?;
        self.0.store.read(move |db| is_free(db, &name)).await
    }

    /// Make a project from folders, creating or cloning repositories first
    /// where that was asked for. If anything fails there is no project, clones
    /// made for it are removed again, and every folder that existed is kept.
    pub async fn create_project(&self, new: NewProject) -> Result<ProjectDetail> {
        let name = project_name(&new.name)?;
        new.appearance.check()?;
        if new.sources.is_empty() || new.sources.len() > MOST_REPOSITORIES {
            return Err(Error::invalid("Choose between 1 and 20 repositories.")
                .code("invalid-repositories"));
        }
        if !self.is_project_name_free(&name).await? {
            return Err(name_taken(&name));
        }
        // Not detached: cloning stops, and cleans up, when the caller goes away.
        let linked = source::prepare(self, new.sources).await?;
        self.save_linked(linked, move |db| {
            if !is_free(db, &name)? {
                return Err(name_taken(&name).into());
            }
            let now = Millis::now().0;
            db.execute(
                "INSERT INTO project (name, appearance, image, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?4)",
                params![
                    name,
                    new.appearance.to_stored()?,
                    new.appearance.image.as_ref().and_then(Option::as_ref).map(Image::bytes),
                    now
                ],
            )?;
            Ok(ProjectId::from_row(db.last_insert_rowid()))
        })
        .await
    }

    /// In the order they were created. Instructions are left out.
    pub async fn projects(
        &self,
        archived: bool,
        limit: usize,
        cursor: Option<&str>,
    ) -> Result<Page<Project>> {
        let limit = limit.clamp(1, 100);
        let after: i64 = match cursor {
            None => 0,
            Some(cursor) => {
                cursor.parse().map_err(|_| Error::invalid("Invalid page.").code("stale-cursor"))?
            }
        };
        let rows = self.0.store.read(move |db| {
            let mut select = db.prepare_cached(
                "SELECT id, name, NULL, appearance, image, archived_at FROM project
                 WHERE id > ?1 AND (archived_at IS NOT NULL) = ?2 ORDER BY id LIMIT ?3",
            )?;
            let more = i64::try_from(limit + 1).unwrap_or(i64::MAX);
            let rows = select.query_map(params![after, archived, more], read_project)?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        });
        Ok(Page::cut(rows.await?, limit, |project| project.id.to_string()))
    }

    pub async fn project(&self, id: ProjectId) -> Result<ProjectDetail> {
        self.0.store.read(move |db| detail(db, id)).await
    }

    pub async fn update_project(
        &self,
        id: ProjectId,
        change: ProjectChange,
    ) -> Result<ProjectDetail> {
        let name = change.name.as_deref().map(project_name).transpose()?;
        let instructions = change.instructions.as_deref().map(|instructions| {
            text::limited(instructions, LONGEST_INSTRUCTIONS, "the instructions")
        });
        let instructions = instructions.transpose()?;
        if let Some(appearance) = &change.appearance {
            appearance.check()?;
        }
        let write = self.0.store.write(move |db| {
            check_active(db, id)?;
            let set = |column: &str, value: Option<&dyn store::rusqlite::ToSql>| {
                let sql = format!("UPDATE project SET {column} = ?2 WHERE id = ?1");
                db.prepare_cached(&sql)?.execute(params![id.get(), value])
            };
            if let Some(name) = &name {
                set("name", Some(name)).map_err(|error| match store::Fault::from(error) {
                    fault if fault.is_duplicate() => name_taken(name).into(),
                    fault => fault,
                })?;
            }
            if let Some(text) = &instructions {
                set(
                    "instructions",
                    Some(text).filter(|text| !text.trim().is_empty()).map(|t| t as _),
                )?;
            }
            if let Some(appearance) = &change.appearance {
                set("appearance", Some(&appearance.to_stored()?))?;
                if let Some(image) = &appearance.image {
                    set(
                        "image",
                        image.as_ref().map(Image::bytes).as_ref().map(|image| image as _),
                    )?;
                }
            }
            db.execute(
                "UPDATE project SET updated_at = ?2 WHERE id = ?1",
                [id.get(), Millis::now().0],
            )?;
            detail(db, id)
        });
        let detail = write.await?;
        self.0.bus.publish(Topic::Projects);
        Ok(detail)
    }

    /// Link another folder to a project.
    pub async fn add_repository(&self, id: ProjectId, source: Source) -> Result<ProjectDetail> {
        self.0.store.read(move |db| check_active(db, id)).await?;
        let linked = source::prepare(self, vec![source]).await?;
        self.save_linked(linked, move |db| {
            check_active(db, id)?;
            Ok(id)
        })
        .await
    }

    /// Once the write is queued it can outlive the caller. The same task must
    /// own the clones until SQLite confirms whether the project owns them.
    async fn save_linked(
        &self,
        linked: source::Prepared,
        project: impl FnOnce(&Transaction<'_>) -> Outcome<ProjectId> + Send + 'static,
    ) -> Result<ProjectDetail> {
        let (repositories, clones) = linked.into_parts();
        let work = self.clone();
        let saved = self.0.life.spawn_graceful(async move {
            let write = work.0.store.write(move |db| {
                let id = project(db)?;
                for repository in &repositories {
                    link(db, id, repository)?;
                }
                detail(db, id)
            });
            let detail = write.await?;
            clones.keep();
            work.0.bus.publish(Topic::Projects);
            Ok(detail)
        });
        self.0.reach("saving-project").await;
        saved
            .await
            .map_err(|error| Error::internal("Saving the project stopped.").source_error(error))?
    }

    /// The branch new tasks of a repository start from. `None` leaves it to the
    /// repository's own default.
    pub async fn set_default_base(&self, id: RepoId, base: Option<String>) -> Result<Repository> {
        let base = match base {
            Some(base) => {
                let repository = self.repository_of(id).await?;
                Some(crate::setup::full_name(&repository, &base).await?)
            }
            None => None,
        };
        let write = self.0.store.write(move |db| {
            db.execute("UPDATE repo SET base_ref = ?2 WHERE id = ?1", params![id.get(), base])?;
            repository(db, id)
        });
        let repository = write.await?;
        self.0.bus.publish(Topic::Projects);
        Ok(repository)
    }

    /// Open a linked repository, and notice if its folder is now another one.
    pub(crate) async fn repository_of(&self, id: RepoId) -> Result<git::Repository> {
        let (path, common_dir) = self.0.store.read(move |db| place(db, id)).await?;
        self.open_repository(path.as_ref(), &common_dir).await
    }

    pub(crate) async fn open_repository(
        &self,
        path: &std::path::Path,
        common_dir: &str,
    ) -> Result<git::Repository> {
        let opened = match self.0.git.open(path).await {
            // The folder a person chose was one checkout of several.
            Err(error) if error.has_code("missing-directory") => {
                self.0.git.open(common_dir).await.map_err(|_| {
                    Error::not_found(format!(
                        "The repository folder {} no longer exists.",
                        path.display()
                    ))
                    .code("missing-repository")
                    .source_error(error)
                })?
            }
            opened => opened?,
        };
        if opened.repository.common_dir().to_str() != Some(common_dir) {
            return Err(Error::conflict(format!(
                "{} is now a different repository. Add it to the project again.",
                path.display()
            ))
            .code("repository-changed"));
        }
        Ok(opened.repository)
    }
}

fn is_free(db: &Connection, name: &str) -> Outcome<bool> {
    let sql = "SELECT NOT EXISTS (SELECT 1 FROM project WHERE name = ?1)";
    Ok(db.prepare_cached(sql)?.query_row([name], |row| row.get(0))?)
}

/// The folder a person chose, and the repository's identity.
pub(crate) fn place(db: &Connection, id: RepoId) -> Outcome<(String, String)> {
    let found = db
        .prepare_cached("SELECT path, common_dir FROM repo WHERE id = ?1")?
        .query_row([id.get()], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?;
    Ok(found.ok_or_else(missing_repository)?)
}

fn missing_repository() -> Error {
    Error::not_found("That repository is no longer in a project.").code("missing-repository")
}

pub(crate) fn check_active(db: &Connection, id: ProjectId) -> Outcome<()> {
    let archived: Option<bool> = db
        .prepare_cached("SELECT archived_at IS NOT NULL FROM project WHERE id = ?1")?
        .query_row([id.get()], |row| row.get(0))
        .optional()?;
    match archived {
        Some(false) => Ok(()),
        Some(true) => Err(Error::conflict("This project is archived. Restore it to change it.")
            .code("project-archived")
            .into()),
        None => Err(missing_project().into()),
    }
}
fn missing_project() -> Error {
    Error::not_found("That project no longer exists.").code("missing-project")
}

fn read_project(row: &store::Row<'_>) -> store::rusqlite::Result<Project> {
    let look: Option<String> = row.get(3)?;
    let image: Option<Vec<u8>> = row.get(4)?;
    Ok(Project {
        id: ProjectId::from_row(row.get(0)?),
        name: row.get(1)?,
        agent_instructions: row.get(2)?,
        appearance: Appearance::stored(look.as_deref(), image),
        archived_at: row.get::<_, Option<i64>>(5)?.map(Millis),
    })
}

fn detail(db: &Connection, id: ProjectId) -> Outcome<ProjectDetail> {
    let project = db
        .prepare_cached(
            "SELECT id, name, instructions, appearance, image, archived_at FROM project WHERE id = ?1",
        )?
        .query_row([id.get()], read_project)
        .optional()?
        .ok_or_else(missing_project)?;
    let mut select = db.prepare_cached(&format!(
        "SELECT {REPOSITORY} FROM repo WHERE project_id = ?1 ORDER BY id LIMIT {MOST_LINKED}"
    ))?;
    let items = select.query_map([id.get()], read_repository)?.collect::<Result<_, _>>()?;
    Ok(ProjectDetail { project, repositories: Page { items, next_cursor: None } })
}

const REPOSITORY: &str = "id, project_id, name, path, base_ref";

fn read_repository(row: &store::Row<'_>) -> store::rusqlite::Result<Repository> {
    Ok(Repository {
        id: RepoId::from_row(row.get(0)?),
        project_id: ProjectId::from_row(row.get(1)?),
        name: row.get(2)?,
        path: row.get(3)?,
        default_base: row.get(4)?,
    })
}

fn repository(db: &Connection, id: RepoId) -> Outcome<Repository> {
    let found = db
        .prepare_cached(&format!("SELECT {REPOSITORY} FROM repo WHERE id = ?1"))?
        .query_row([id.get()], read_repository)
        .optional()?;
    Ok(found.ok_or_else(missing_repository)?)
}

fn link(db: &Transaction<'_>, project: ProjectId, linked: &Linked) -> Outcome<()> {
    // Its checkouts change what they are on whenever a task needs them.
    let ours = "SELECT EXISTS (SELECT 1 FROM worktree WHERE path = ?1)";
    if db.query_row(ours, [&linked.path], |row| row.get(0))? {
        return Err(Error::conflict(format!(
            "{} is the workspace of a task. Choose the repository itself.",
            linked.path
        ))
        .code("managed-checkout")
        .into());
    }
    let (known, count): (bool, u32) = db.query_row(
        "SELECT coalesce(max(common_dir = ?2), 0), count(*) FROM repo WHERE project_id = ?1",
        params![project.get(), linked.common_dir],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if known {
        return Err(Error::conflict(format!("“{}” is already in this project.", linked.name))
            .code("repository-linked")
            .into());
    }
    if count >= MOST_LINKED {
        return Err(Error::conflict("This project has too many repositories.")
            .code("too-many-repositories")
            .into());
    }
    db.execute(
        "INSERT INTO repo (project_id, name, path, common_dir, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![project.get(), linked.name, linked.path, linked.common_dir, Millis::now().0],
    )?;
    Ok(())
}

/// Open tasks of a project, or of one of its repositories.
fn open_tasks(db: &Connection, project: ProjectId, repo: Option<RepoId>) -> Outcome<Vec<TaskId>> {
    let mut select = db.prepare_cached(
        "SELECT t.id FROM repo r JOIN task t ON t.repo_id = r.id
         WHERE r.project_id = ?1 AND (?2 IS NULL OR r.id = ?2) AND t.finished_at IS NULL",
    )?;
    let ids = select.query_map(params![project.get(), repo.map(RepoId::get)], |row| {
        Ok(TaskId::from_row(row.get(0)?))
    })?;
    Ok(ids.collect::<Result<_, _>>()?)
}
