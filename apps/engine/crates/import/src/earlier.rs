//! The database of the earlier engine, as its last versions left it.

use base::{Context, Error, Kind, Millis, Result, uuid};
use serde_json::Value;
use std::{path::Path, time::Duration};
use store::{
    Connection, Row,
    rusqlite::{self, types::FromSql},
};

/// An engine that was told to stop is gone by then.
const PATIENCE: Duration = Duration::from_secs(8);

/// Open it for reading, and keep everybody else out until it is closed.
///
/// SQLite can only tell whether somebody has a database open by locking it, and
/// not every system locks a file that was opened for reading. So it is opened
/// for writing, and SQLite is told to refuse every write and to leave the log
/// where it is. The earlier version finds its files as it left them.
pub fn open(path: &Path) -> Result<Connection> {
    use rusqlite::{OpenFlags, config::DbConfig, ffi::ErrorCode};
    let failed = "The earlier database could not be opened.";
    let mut log = path.as_os_str().to_owned();
    log.push("-wal");
    let had_log = Path::new(&log).exists();
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let db = Connection::open_with_flags(path, flags).context(Kind::Unavailable, failed)?;
    let locked = (|| {
        // Without a log SQLite makes an empty one, and has to remove it again.
        db.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, had_log)?;
        db.busy_timeout(PATIENCE)?;
        db.execute_batch("PRAGMA locking_mode = EXCLUSIVE; PRAGMA query_only = ON;")?;
        db.query_row("SELECT count(*) FROM sqlite_schema", [], |_| Ok(()))
    })();
    match locked {
        Ok(()) => Ok(db),
        Err(error)
            if matches!(
                error.sqlite_error_code(),
                Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
            ) =>
        {
            Err(Error::conflict(
                "The earlier version of Elevenex is still running and uses your projects. \
                 Close it, then start Elevenex again.",
            )
            .code("earlier-engine-running")
            .source_error(error))
        }
        Err(error) => Err(error).context(Kind::Unavailable, failed),
    }
}

pub struct Earlier {
    pub projects: Vec<Project>,
    pub repos: Vec<Repo>,
    pub checkouts: Vec<Checkout>,
    pub tasks: Vec<Task>,
    pub talks: Vec<Talk>,
    pub settings: Settings,
    /// What there is no place for any more, as people knew it.
    pub dropped: Vec<(&'static str, usize)>,
    /// The highest id each table ever gave out, by the name it has now.
    pub last_ids: Vec<(&'static str, i64)>,
}

pub struct Project {
    pub id: i64,
    pub name: String,
    pub instructions: Option<String>,
    /// Made by Elevenex for itself, never shown.
    pub hidden: bool,
    pub archived: Option<i64>,
    pub created: i64,
    pub updated: i64,
    /// `appearance` and `projectImage`.
    pub looks: Value,
}

pub struct Repo {
    pub id: i64,
    pub project: i64,
    pub name: String,
    pub path: String,
    pub base: Option<String>,
    pub created: i64,
}

/// A worktree the earlier engine knew.
pub struct Checkout {
    pub id: i64,
    pub path: String,
    /// It was created by the engine. All others belong to the person.
    pub ours: bool,
    pub created: i64,
    pub updated: i64,
}

pub struct Task {
    pub id: i64,
    pub repo: i64,
    pub name: String,
    pub path: String,
    pub checkout: Option<i64>,
    /// The repository's own folder, which every repository had one of.
    pub is_main: bool,
    /// Not work on code: a folder for agents that led others, or without Git.
    pub is_other: bool,
    pub finished: Option<i64>,
    pub state: String,
    pub branch: Option<String>,
    pub snapshot: bool,
    pub start: Option<String>,
    pub end: Option<String>,
    /// How it was to be prepared.
    pub setup: Value,
    pub error: Value,
    pub finish: Value,
    pub draft: String,
    pub request: Option<String>,
    pub creator: Option<i64>,
    pub temporary: bool,
    /// `path` is still its own.
    pub linked: bool,
    pub created: i64,
    pub updated: i64,
    pub stage: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum TalkKind {
    /// Of a task.
    Coding,
    /// With the assistant that managed several tasks.
    Assistant,
    /// About one plan or one change, beside a conversation.
    Aside,
}

pub struct Talk {
    pub id: i64,
    pub task: Option<i64>,
    pub parent: Option<i64>,
    pub order: i64,
    pub delegated_by: Option<i64>,
    /// Where its saved history was started.
    pub cwd: Option<String>,
    pub name: Option<String>,
    pub kind: TalkKind,
    pub temporary: bool,
    pub archived: bool,
    /// Archived because its task was closed, or to come back when it is reopened.
    pub with_task: bool,
    pub plan: bool,
    pub harness: Option<String>,
    /// The id in each agent's own files, in the order of [`HARNESSES`].
    pub natives: [Option<String>; 5],
    pub claude: Value,
    pub agent: Value,
    pub antigravity: Value,
    pub completed: Option<i64>,
    pub unseen: bool,
    pub created: i64,
    pub updated: i64,
}

/// Rows of the first versions name Claude whatever was used, so an id that was
/// set for a later agent counts more.
pub const HARNESSES: [&str; 5] = ["antigravity", "opencode", "pi", "codex", "claude"];

#[derive(Default)]
pub struct Settings {
    pub harness: Option<String>,
    pub models: Value,
    pub efforts: Value,
    pub presets: Value,
    pub used: Value,
    pub claude_folders: Vec<String>,
    pub turn_hours: f64,
}

/// NULL for a column this database does not have because it is older: all of
/// them came with a default that says the same.
fn read<T: FromSql>(row: &Row<'_>, column: &str) -> rusqlite::Result<Option<T>> {
    match row.get(column) {
        Err(rusqlite::Error::InvalidColumnName(_)) => Ok(None),
        read => read,
    }
}
fn text(row: &Row<'_>, column: &str) -> rusqlite::Result<String> {
    Ok(read(row, column)?.unwrap_or_default())
}
fn filled(row: &Row<'_>, column: &str) -> rusqlite::Result<Option<String>> {
    Ok(read(row, column)?.filter(|text: &String| !text.trim().is_empty()))
}
fn is(row: &Row<'_>, column: &str) -> rusqlite::Result<bool> {
    Ok(read(row, column)?.is_some_and(|flag: i64| flag != 0))
}
/// `Null` for what is missing or damaged: none of it is worth losing the rest.
fn json(row: &Row<'_>, column: &str) -> rusqlite::Result<Value> {
    let text = filled(row, column)?;
    Ok(text.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default())
}
fn time(row: &Row<'_>, column: &str) -> rusqlite::Result<Option<i64>> {
    let at = filled(row, column)?.and_then(|text| {
        // `datetime('now')` of SQLite has neither a `T` nor a `Z`.
        Millis::parse(&text).or_else(|| Millis::parse(&format!("{}Z", text.replacen(' ', "T", 1))))
    });
    Ok(at.map(|at| at.0))
}

/// Every row of a table, or none if this database does not have it yet.
fn rows<T>(
    db: &Connection,
    table: &str,
    read: impl FnMut(&Row<'_>) -> rusqlite::Result<T>,
) -> rusqlite::Result<Vec<T>> {
    if !has(db, table)? {
        return Ok(Vec::new());
    }
    let mut select = db.prepare(&format!("SELECT * FROM {table} ORDER BY rowid"))?;
    select.query_map([], read)?.collect()
}
fn has(db: &Connection, table: &str) -> rusqlite::Result<bool> {
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?1")?.exists([table])
}
fn count(db: &Connection, table: &str, which: &str) -> rusqlite::Result<usize> {
    if !has(db, table)? {
        return Ok(0);
    }
    db.query_row(&format!("SELECT count(*) FROM {table} WHERE {which}"), [], |row| {
        row.get::<_, i64>(0).map(|count| usize::try_from(count).unwrap_or(0))
    })
}

impl Earlier {
    pub fn read(db: &Connection) -> rusqlite::Result<Self> {
        let now = Millis::now().0;
        let extra = rows(db, "desktop_workspace_metadata", |row| {
            Ok((text(row, "kind")?, row.get::<_, i64>("resource_id")?, json(row, "value")?))
        })?;
        let extra = |kind: &str, id: i64| {
            let found = extra.iter().find(|(of, resource, _)| of == kind && *resource == id);
            found.map(|(.., value)| value.clone()).unwrap_or_default()
        };
        let projects = rows(db, "projects", |row| {
            let id = row.get("id")?;
            let created = time(row, "created_at")?.unwrap_or(now);
            Ok(Project {
                id,
                name: text(row, "name")?,
                instructions: filled(row, "agent_instructions")?,
                hidden: is(row, "hidden")?,
                archived: time(row, "archived_at")?,
                created,
                updated: time(row, "updated_at")?.unwrap_or(created),
                looks: extra("project", id),
            })
        })?;
        let repos = rows(db, "repos", |row| {
            Ok(Repo {
                id: row.get("id")?,
                project: row.get("project_id")?,
                name: text(row, "name")?,
                path: text(row, "path")?,
                base: filled(row, "task_base_ref")?,
                created: time(row, "created_at")?.unwrap_or(now),
            })
        })?;
        let checkouts = rows(db, "repo_worktrees", |row| {
            let created = time(row, "created_at")?.unwrap_or(now);
            Ok(Checkout {
                id: row.get("id")?,
                path: text(row, "path")?,
                ours: is(row, "managed")?,
                created,
                updated: time(row, "updated_at")?.unwrap_or(created),
            })
        })?;
        let tasks = rows(db, "workspaces", |row| {
            let id = row.get("id")?;
            let (mode, role) = (filled(row, "checkout_mode")?, filled(row, "role")?);
            let created = time(row, "created_at")?.unwrap_or(now);
            let finished =
                filled(row, "archived_at")?.map(|_| time(row, "archived_at")).transpose()?;
            let updated = time(row, "updated_at")?.unwrap_or(created);
            let error = json(row, "task_error")?;
            Ok(Task {
                id,
                repo: row.get("repo_id")?,
                name: text(row, "name")?,
                path: text(row, "path")?,
                checkout: read(row, "pool_worktree_id")?,
                is_main: is(row, "is_default")?,
                is_other: mode.as_deref().is_some_and(|m| m != "branch" && m != "snapshot")
                    || role.is_some_and(|role| role != "task"),
                finished: finished.map(|at| at.unwrap_or(updated)),
                state: filled(row, "task_state")?.unwrap_or_else(|| "ready".to_owned()),
                branch: match (filled(row, "task_branch")?, filled(row, "desired_branch")?) {
                    (Some(branch), _) | (None, Some(branch)) => Some(branch),
                    (None, None) if mode.as_deref() == Some("snapshot") => None,
                    (None, None) => filled(row, "created_from_ref")?,
                },
                snapshot: mode.as_deref() == Some("snapshot"),
                start: filled(row, "starting_commit")?,
                end: filled(row, "final_commit")?,
                setup: json(row, "task_config")?,
                error: if error.is_null() { text(row, "task_error")?.into() } else { error },
                finish: json(row, "task_finish_request")?,
                draft: text(row, "task_draft")?,
                request: filled(row, "task_request_id")?,
                creator: read(row, "task_created_by_session_id")?,
                temporary: is(row, "task_temporary")?,
                linked: filled(row, "link_status")?.is_none_or(|status| status == "linked"),
                created,
                updated,
                stage: extra("task", id)["stage"].as_str().map(str::to_owned),
            })
        })?;
        let talks = rows(db, "sessions", |row| {
            let native =
                |column| Ok::<_, rusqlite::Error>(filled(row, column)?.filter(|id| id != "-1"));
            let created = time(row, "created_at")?.unwrap_or(now);
            Ok(Talk {
                id: row.get("id")?,
                task: read(row, "workspace_id")?,
                parent: read(row, "parent_session_id")?,
                order: read::<i64>(row, "nesting_order")?.unwrap_or(0),
                delegated_by: read(row, "delegated_by_session_id")?,
                cwd: filled(row, "transcript_worktree_path")?
                    .map_or_else(|| filled(row, "worktree_path"), |cwd| Ok(Some(cwd)))?,
                with_task: is(row, "archived_by_task")?,
                name: filled(row, "name")?,
                kind: match filled(row, "surface")?.as_deref() {
                    None | Some("session") => TalkKind::Coding,
                    Some("agent" | "agent_query") => TalkKind::Assistant,
                    Some(_) => TalkKind::Aside,
                },
                temporary: is(row, "is_temporary")?,
                archived: text(row, "status")? == "archived",
                plan: is(row, "plan_mode")?,
                harness: filled(row, "active_agent_provider")?,
                natives: [
                    native("antigravity_session_id")?,
                    native("opencode_session_id")?,
                    native("pi_session_path")?,
                    native("codex_session_id")?,
                    native("claude_session_id")?,
                ],
                claude: json(row, "claude_model_selection")?,
                agent: json(row, "agent_selection")?,
                antigravity: json(row, "antigravity_selection")?,
                unseen: is(row, "has_unreviewed_completion")?,
                completed: time(row, "last_completion_at")?,
                created,
                updated: time(row, "updated_at")?.unwrap_or(created),
            })
        })?;
        let settings = rows(db, "app_settings", |row| {
            Ok(Settings {
                harness: filled(row, "default_agent_provider")?,
                models: json(row, "default_model_by_provider")?,
                efforts: json(row, "default_reasoning_effort_by_provider")?,
                presets: json(row, "agent_model_presets")?,
                used: json(row, "last_used_agent_config")?,
                claude_folders: serde_json::from_value(json(row, "claude_config_directories")?)
                    .unwrap_or_default(),
                turn_hours: read::<f64>(row, "run_time_limit_hours")?.unwrap_or(0.0),
            })
        })?;
        let dropped = [
            ("folders for conversations (what was in them is here)", "session_folders", "1"),
            ("change summaries of earlier turns", "turn_changes", "1"),
            ("project notes", "scratchpad_sections", "content <> ''"),
            ("to-do items", "todo_items", "1"),
            ("saved commands", "actions", "1"),
            ("messages that were typed but not sent", "composer_drafts", "text <> ''"),
        ];
        let dropped = dropped
            .into_iter()
            .map(|(what, table, which)| count(db, table, which).map(|count| (what, count)));
        let last_ids = [
            ("project", "projects"),
            ("repo", "repos"),
            ("worktree", "repo_worktrees"),
            ("task", "workspaces"),
            ("session", "sessions"),
        ];
        let last_ids = last_ids.into_iter().map(|(now, table)| {
            let last = rows(db, "sqlite_sequence", |row| {
                Ok((text(row, "name")?, read(row, "seq")?.unwrap_or(0)))
            })?;
            Ok((now, last.into_iter().find(|(name, _)| name == table).map_or(0, |(_, id)| id)))
        });
        Ok(Self {
            last_ids: last_ids.collect::<rusqlite::Result<_>>()?,
            projects,
            repos,
            checkouts,
            tasks,
            talks,
            settings: settings.into_iter().next().unwrap_or_default(),
            dropped: dropped.collect::<Result<_, _>>()?,
        })
    }
}

/// One revision of a document an agent had published.
pub struct Paper {
    pub seq: i64,
    pub task: i64,
    pub id: String,
    pub talk: Option<i64>,
    pub title: String,
    pub folder: Value,
    pub entry: bool,
    pub format: String,
    pub parts: Value,
    pub at: i64,
    /// Text, or a data URL of a picture.
    pub content: String,
    pub digest: String,
    pub label: Option<String>,
    pub bundle: Value,
}

/// One after the other: together they can be larger than memory should be.
pub fn papers(db: &Connection, mut each: impl FnMut(Paper) -> Result<()>) -> Result<()> {
    let failed = "The earlier artefacts could not be read.";
    let mut outcome = Ok(());
    let read = rows(db, "task_artefacts", |row| {
        if outcome.is_ok() {
            outcome = each(Paper {
                seq: row.get("revision")?,
                task: row.get("task_id")?,
                id: text(row, "artefact_id")?,
                talk: read(row, "session_id")?,
                title: text(row, "title")?,
                folder: json(row, "folder")?,
                entry: is(row, "entry")?,
                format: text(row, "format")?,
                parts: json(row, "parts")?,
                at: time(row, "published_at")?.unwrap_or_else(|| Millis::now().0),
                content: text(row, "content")?,
                digest: filled(row, "fingerprint")?.unwrap_or_else(uuid),
                label: filled(row, "version_label")?,
                bundle: json(row, "bundle")?,
            });
        }
        Ok(())
    });
    read.context(Kind::Internal, failed)?;
    outcome
}
