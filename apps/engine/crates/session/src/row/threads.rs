//! Workspace-wide directory. Read one ordered window from SQLite and overlay
//! the same live facts as the sidebar, without opening conversations or tasks.

use super::{Pulse, Status, completion};
use crate::Sessions;
use base::{Error, Millis, ProjectId, Result, SessionId, TaskId, clip_utf16, digest_hex};
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;
use store::{Connection, Outcome, params};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ThreadView {
    All,
    Running,
    Attention,
    Unread,
    Archived,
}

impl ThreadView {
    fn includes(self, status: Status) -> bool {
        match self {
            Self::All => status != Status::Archived,
            // A new conversation is also shown as queued in WorkspaceSession.
            Self::Running => matches!(status, Status::Running | Status::Queued | Status::New),
            Self::Attention => matches!(status, Status::Waiting | Status::Failed),
            Self::Unread => matches!(status, Status::Unseen | Status::Waiting | Status::Failed),
            Self::Archived => status == Status::Archived,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThreadQuery {
    pub view: ThreadView,
    pub query: Option<String>,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}

pub struct ThreadPage {
    pub items: Vec<Thread>,
    pub next: Option<String>,
}

/// Only navigation metadata. Activity details may quote transcript text.
pub struct Thread {
    pub id: SessionId,
    pub task: ThreadTask,
    pub name: String,
    pub harness: String,
    pub status: Status,
    pub commands: usize,
    pub updated_at: Millis,
    pub archived_at: Option<Millis>,
    pub parent: Option<SessionId>,
    pub order: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTask {
    pub id: TaskId,
    pub project_id: ProjectId,
    pub name: String,
    pub project_name: String,
    pub branch_name: String,
}

// The boundary is a position, not a reference to a row that must still exist.
// The checksum detects damaged cursors and reuse with different filters.
#[derive(Clone, Copy)]
struct Position(i64, i64);

impl Position {
    fn read(row: &store::Row<'_>) -> Outcome<Self> {
        Ok(Self(row.get(0)?, row.get(1)?))
    }

    fn cursor(self, view: ThreadView, query: &str) -> String {
        let key = format!("{}.{}", self.0, self.1);
        let tag = digest_hex([
            format!("threads-1-{view:?}").as_bytes(),
            query.as_bytes(),
            key.as_bytes(),
        ]);
        format!("{key}.{tag}")
    }

    fn parse(cursor: &str, view: ThreadView, query: &str) -> Result<Self> {
        let invalid = || Error::invalid("Invalid conversation cursor.");
        let mut parts = cursor.split('.');
        let at = parts.next().and_then(|part| part.parse().ok()).ok_or_else(invalid)?;
        let id: SessionId = parts.next().ok_or_else(invalid)?.parse()?;
        let position = Self(at, id.get());
        if position.cursor(view, query) != cursor {
            return Err(invalid());
        }
        Ok(position)
    }
}

impl Sessions {
    pub async fn threads(&self, request: ThreadQuery) -> Result<ThreadPage> {
        let ThreadQuery { view, query, limit, cursor } = request;
        let limit = limit.unwrap_or(50);
        let query = query.unwrap_or_default();
        if !(1..=100).contains(&limit) || query.len() > 640 || query.contains('\0') {
            return Err(Error::invalid("Invalid conversation search."));
        }
        let query = query.trim().to_lowercase();
        let after = match cursor {
            Some(cursor) => Position::parse(&cursor, view, &query)?,
            None => Position(i64::MAX, i64::MAX),
        };
        let live = self.0.pulses(None);
        self.0.store.read(move |db| page(db, &live, view, &query, after, limit)).await
    }

    pub async fn threads_by_ids(&self, value: &str) -> Result<ThreadPage> {
        // NULL pads the fixed IN list so every lookup reuses the same statement.
        let mut ids = [None; 8];
        for (index, part) in value.split('.').enumerate() {
            let id = part.parse::<SessionId>()?.get();
            if index >= ids.len() || ids.contains(&Some(id)) {
                return Err(Error::invalid("Expected one to eight distinct conversation IDs."));
            }
            ids[index] = Some(id);
        }
        let live = self.0.pulses(None);
        self.0.store.read(move |db| lookup(db, &live, ids)).await
    }
}

// Bound work even for a sparse filter. Keep the joins in index order and
// count skipped rows too. Most reads stop as soon as one more match exists.
const WINDOW: i64 = 16_384;
pub(crate) const INDEX: &str =
    "CREATE INDEX IF NOT EXISTS session_recent ON session(updated_at, id)";
const SELECT: &str = "
    SELECT s.updated_at, s.id, p.archived_at IS NULL,
           s.archived_at, s.started_at IS NOT NULL,
           s.completed_at, s.completed_kind, s.seen_at,
           EXISTS (SELECT 1 FROM prompt q WHERE q.session_id = s.id
                   AND q.body IS NOT NULL AND q.state = 'queued'),
           coalesce(s.name, 'Session'), s.harness, t.name, t.branch, p.name,
           t.id, p.id, s.parent_id, s.nest_order, t.finished_at IS NOT NULL
    FROM session s";
const JOINS: &str = "
    CROSS JOIN task t ON t.id = s.task_id
    CROSS JOIN repo r ON r.id = t.repo_id
    CROSS JOIN project p ON p.id = r.project_id";
static DIRECTORY: LazyLock<String> = LazyLock::new(|| {
    format!(
        "{SELECT} INDEXED BY session_recent {JOINS}
    WHERE (s.updated_at, s.id) < (?1, ?2)
    ORDER BY s.updated_at DESC, s.id DESC LIMIT ?3"
    )
});
static LOOKUP: LazyLock<String> =
    LazyLock::new(|| format!("{SELECT} {JOINS} WHERE s.id IN (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"));

fn lookup(
    db: &Connection,
    live: &FxHashMap<SessionId, Pulse>,
    ids: [Option<i64>; 8],
) -> Outcome<ThreadPage> {
    let mut statement = db.prepare_cached(&LOOKUP)?;
    let mut rows = statement.query(ids)?;
    let mut items = Vec::with_capacity(ids.len());
    while let Some(row) = rows.next()? {
        if let Some(item) = thread(row, Position::read(row)?, live, ThreadView::All, &[])? {
            items.push(item);
        }
    }
    items.sort_by_key(|item| ids.iter().position(|id| *id == Some(item.id.get())));
    Ok(ThreadPage { items, next: None })
}

fn page(
    db: &Connection,
    live: &FxHashMap<SessionId, Pulse>,
    view: ThreadView,
    query: &str,
    after: Position,
    limit: usize,
) -> Outcome<ThreadPage> {
    let words: Vec<_> = query.split_whitespace().collect();
    let mut statement = db.prepare_cached(&DIRECTORY)?;
    let mut rows = statement.query(params![after.0, after.1, WINDOW + 1])?;
    let mut items = Vec::with_capacity(limit);
    let mut last = after;
    let mut scanned = 0;
    while let Some(row) = rows.next()? {
        if scanned == WINDOW {
            return Ok(ThreadPage { items, next: Some(last.cursor(view, query)) });
        }
        scanned += 1;
        let previous = last;
        last = Position::read(row)?;
        if let Some(item) = thread(row, last, live, view, &words)? {
            if items.len() == limit {
                return Ok(ThreadPage { items, next: Some(previous.cursor(view, query)) });
            }
            items.push(item);
        }
    }
    Ok(ThreadPage { items, next: None })
}

fn thread(
    row: &store::Row<'_>,
    position: Position,
    live: &FxHashMap<SessionId, Pulse>,
    view: ThreadView,
    words: &[&str],
) -> Outcome<Option<Thread>> {
    let archived_at = row.get::<_, Option<i64>>(3)?.map(Millis);
    // A finished task puts the conversation in the archive without
    // changing when (or whether) the session itself was archived.
    let archived = archived_at.is_some() || row.get::<_, bool>(18)?;
    if !row.get::<_, bool>(2)? || archived != (view == ThreadView::Archived) {
        return Ok(None);
    }
    let id = SessionId::from_row(position.1);
    let pulse = live.get(&id);
    let resting = if row.get(4)? { Status::Done } else { Status::New };
    let completion = completion(row.get(5)?, row.get(6)?, row.get(7)?);
    let status = resting.current(archived, pulse, completion, row.get(8)?);
    if !view.includes(status) {
        return Ok(None);
    }
    let name: String = row.get(9)?;
    let harness: String = row.get(10)?;
    let task: String = row.get(11)?;
    let branch: String = row.get(12)?;
    let project: String = row.get(13)?;
    if !words.is_empty() {
        let text = format!("{name} {harness} {task} {branch} {project}").to_lowercase();
        if !words.iter().all(|word| text.contains(word)) {
            return Ok(None);
        }
    }
    Ok(Some(Thread {
        id,
        task: ThreadTask {
            id: TaskId::from_row(row.get(14)?),
            project_id: ProjectId::from_row(row.get(15)?),
            name: task,
            project_name: project,
            branch_name: clip_utf16(&branch, 240).text.to_owned(),
        },
        name: clip_utf16(&name, 160).text.to_owned(),
        harness,
        status,
        commands: pulse.map_or(0, |pulse| pulse.commands),
        updated_at: Millis(position.0),
        archived_at,
        parent: row.get::<_, Option<i64>>(16)?.map(SessionId::from_row),
        order: row.get(17)?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn seek_by_update_or_id_without_sorting_or_scanning_prompts() {
        let dir = testkit::folder().unwrap();
        let store = store::Store::open(&dir.path().join("engine.db")).await.unwrap();
        store
            .write(|db| {
                db.execute(INDEX, [])?;
                for (sql, args, index) in [
                    (&*DIRECTORY, params![100, 1, WINDOW], "INDEX session_recent"),
                    (&*LOOKUP, params![1, 2, 3, 4, 5, 6, 7, 8], "INTEGER PRIMARY KEY"),
                ] {
                    let mut statement = db.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
                    let plan = statement
                        .query_map(args, |row| row.get::<_, String>(3))?
                        .collect::<Result<Vec<_>, _>>()?
                        .join("\n");
                    assert!(plan.contains(&format!("SEARCH s USING {index}")), "{plan}");
                    assert!(plan.contains("prompt_open"), "{plan}");
                    assert!(!plan.contains("SCAN ") && !plan.contains("TEMP B-TREE"), "{plan}");
                }
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn waiting_overrides_completion_but_detached_commands_do_not() {
        let dir = testkit::folder().unwrap();
        let store = store::Store::open(&dir.path().join("engine.db")).await.unwrap();
        store.write(|db| {
            db.execute(INDEX, [])?;
            db.execute_batch(
                "INSERT INTO project (name,created_at,updated_at) VALUES ('Project',0,0);
                 INSERT INTO repo (project_id,name,path,common_dir,created_at) VALUES (1,'r','','',0);
                 INSERT INTO task (repo_id,name,branch,state,setup,position,created_at,updated_at)
                 VALUES (1,'Task','','ready','{}',0,0,0);
                 INSERT INTO session (task_id,harness,started_at,completed_at,completed_kind,created_at,updated_at)
                 VALUES (1,'codex',1,5,'done',0,5),(1,'codex',1,6,'done',0,6);",
            )?;
            Ok(())
        }).await.unwrap();
        store
            .read(|db| {
                let mut live = FxHashMap::default();
                for (id, status) in [(1, Some(Status::Waiting)), (2, None)] {
                    live.insert(
                        SessionId::from_row(id),
                        Pulse {
                            task: TaskId::from_row(1),
                            status,
                            commands: 3,
                            activity: Default::default(),
                        },
                    );
                }
                let list = |view| page(db, &live, view, "", Position(100, 10), 50);
                let attention = list(ThreadView::Attention)?.items;
                assert_eq!(attention.len(), 1);
                assert_eq!(attention[0].status, Status::Waiting);
                let unread = list(ThreadView::Unread)?.items;
                assert_eq!(unread.len(), 2);
                assert_eq!(unread[0].status, Status::Unseen);
                assert!(unread.iter().all(|item| item.commands == 3));
                assert!(list(ThreadView::Running)?.items.is_empty());
                let found =
                    lookup(db, &live, [Some(1), Some(2), None, None, None, None, None, None])?;
                assert_eq!(found.items[0].status, Status::Waiting);
                assert_eq!(found.items[1].status, Status::Unseen);
                assert!(found.items.iter().all(|item| item.commands == 3));
                Ok(())
            })
            .await
            .unwrap();
    }
}
