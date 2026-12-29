use super::{Brief, Children, NamedBy, Pulse, Row, Status, completion, selection};
use crate::CompletionKind;
use base::{Error, Millis, Result, SessionId, TaskId};
use rustc_hash::{FxHashMap, FxHashSet};
use std::{collections::BTreeMap, str::FromStr};
use store::{Connection, Outcome, params};

const PAGE: usize = 200;

#[derive(Clone, Debug)]
pub struct ListQuery {
    pub task: TaskId,
    pub view: View,
    /// `next` of the page before this one.
    pub cursor: Option<String>,
    /// At most 200.
    pub limit: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum View {
    /// Every open conversation, whatever it is nested under.
    Open,
    /// Open conversations at the top level.
    Roots,
    /// Open conversations nested under this one, in the person's order.
    Children(SessionId),
    Archived,
    /// Running, waiting, failed, or finished and not seen, at any level.
    Priority,
}

#[derive(Clone, Debug, Default)]
pub struct Page {
    /// Newest first; children last first.
    pub rows: Vec<Row>,
    /// In [`View::Priority`], parents of these rows that are not among them.
    pub parents: Vec<Row>,
    pub next: Option<String>,
}

type Live = FxHashMap<SessionId, Pulse>;

/// A position in an order of two numbers, the second breaking ties.
#[derive(Clone, Copy)]
struct After(i64, i64);

impl FromStr for After {
    type Err = Error;
    fn from_str(text: &str) -> Result<Self> {
        text.split_once('.')
            .and_then(|(a, b)| Some(Self(a.parse().ok()?, b.parse().ok()?)))
            .ok_or_else(|| Error::invalid("Invalid page cursor."))
    }
}

const FROM: &str = "
  SELECT s.id, s.task_id, s.name, s.named_by, s.parent_id, s.nest_order, s.harness, s.selection,
         s.started_at IS NOT NULL, s.completed_at, s.completed_kind, s.seen_at, s.archived_at,
         s.created_at, s.updated_at,
         EXISTS (SELECT 1 FROM prompt p WHERE p.session_id = s.id AND p.body IS NOT NULL
                 AND p.state = 'queued'),
         EXISTS (SELECT 1 FROM prompt p WHERE p.session_id = s.id AND p.body IS NOT NULL
                 AND p.state = 'pending'),
         d.id, d.task_id, d.name, d.harness, d.selection, m.outcome_id
  FROM session s LEFT JOIN session d ON d.id = s.delegated_by
  LEFT JOIN inbox_member m ON m.session_id=s.id ";

/// `?1` task, `?2` id, `?3` how many, and what the view needs besides.
fn filter(view: View) -> &'static str {
    match view {
        View::Open => {
            "WHERE s.task_id = ?1 AND s.archived_at IS NULL AND s.id < ?2
             ORDER BY s.id DESC LIMIT ?3"
        }
        View::Roots => {
            "WHERE s.task_id = ?1 AND s.archived_at IS NULL AND s.parent_id IS NULL AND s.id < ?2
             ORDER BY s.id DESC LIMIT ?3"
        }
        View::Children(_) => {
            "WHERE s.parent_id = ?5 AND s.task_id = ?1 AND s.archived_at IS NULL
               AND (s.nest_order, s.id) < (?4, ?2)
             ORDER BY s.nest_order DESC, s.id DESC LIMIT ?3"
        }
        View::Archived => {
            "WHERE s.task_id = ?1 AND s.archived_at IS NOT NULL
               AND (s.archived_at, s.id) < (?4, ?2)
             ORDER BY s.archived_at DESC, s.id DESC LIMIT ?3"
        }
        // Two small sets found by index, whatever the size of the task.
        View::Priority => {
            "WHERE s.id IN (
               SELECT id FROM (
                 SELECT id FROM session
                 WHERE task_id = ?1 AND archived_at IS NULL AND completed_at IS NOT NULL
                   AND (seen_at IS NULL OR seen_at < completed_at) AND id < ?2
                 ORDER BY id DESC LIMIT ?3)
               UNION SELECT value FROM json_each(?4))
               AND s.task_id = ?1 AND s.archived_at IS NULL AND s.id < ?2
             ORDER BY s.id DESC LIMIT ?3"
        }
    }
}

/// `live` holds the conversations of this task that are doing something.
pub(crate) fn list(db: &Connection, query: &ListQuery, live: &Live) -> Outcome<Page> {
    let limit = query.limit.clamp(1, PAGE);
    let after = query.cursor.as_deref().map(After::from_str).transpose()?;
    let After(rank, id) = after.unwrap_or(After(i64::MAX, i64::MAX));
    let (task, fetch) = (query.task.get(), limit as i64 + 1);
    let filter = filter(query.view);
    let mut found = match query.view {
        View::Open | View::Roots => select(db, filter, params![task, id, fetch])?,
        View::Children(parent) => select(db, filter, params![task, id, fetch, rank, parent.get()])?,
        View::Archived => select(db, filter, params![task, id, fetch, rank])?,
        View::Priority => {
            let busy = live.iter().filter(|(_, pulse)| pulse.status.is_some()).map(|(id, _)| *id);
            select(db, filter, params![task, id, fetch, ids(busy)])?
        }
    };
    let more = found.len() > limit;
    found.truncate(limit);
    let next = found.last().filter(|_| more).map(|last| {
        let rank = match query.view {
            View::Open | View::Roots | View::Priority => 0,
            View::Children(_) => last.row.order,
            View::Archived => last.row.archived_at.map_or(0, |at| at.0),
        };
        format!("{rank}.{}", last.row.id)
    });
    let rows = complete(db, found, live)?;
    let parents = match query.view {
        View::Priority => {
            let present: FxHashSet<_> = rows.iter().map(|row| row.id).collect();
            let absent =
                rows.iter().filter_map(|row| row.parent).filter(|id| !present.contains(id));
            let found = select(
                db,
                "WHERE s.id IN (SELECT value FROM json_each(?1)) ORDER BY s.id DESC",
                params![ids(absent)],
            )?;
            complete(db, found, live)?
        }
        _ => vec![],
    };
    Ok(Page { rows, parents, next })
}

pub(crate) fn one(db: &Connection, id: SessionId, live: &Live) -> Outcome<Row> {
    let found = select(db, "WHERE s.id = ?1", [id.get()])?;
    complete(db, found, live)?.pop().ok_or_else(|| {
        Error::not_found("This conversation no longer exists.").code("session-gone").into()
    })
}

/// Those of these conversations that exist, and the parents of the open ones: a
/// parent shows how its children are.
pub(crate) fn several(db: &Connection, wanted: &[SessionId], live: &Live) -> Outcome<Vec<Row>> {
    let found = select(
        db,
        "WHERE s.id IN (
           SELECT value FROM json_each(?1)
           UNION SELECT parent_id FROM session
           WHERE id IN (SELECT value FROM json_each(?1)) AND archived_at IS NULL)
         ORDER BY s.id",
        params![ids(wanted.iter().copied())],
    )?;
    complete(db, found, live)
}

/// What a sidebar shows of a task before anybody asks for more.
#[derive(Clone, Debug)]
pub struct Outline {
    pub task: TaskId,
    /// The latest at the top level, whatever needs a person at any level, the
    /// one that was asked for, and the parents of all these. By id.
    pub rows: Vec<Row>,
    /// Where [`View::Roots`] goes on.
    pub next: Option<String>,
    /// There are archived ones.
    pub archived: bool,
}

pub(crate) fn outline(
    db: &Connection,
    task: TaskId,
    limit: usize,
    include: Option<SessionId>,
    live: &Live,
) -> Outcome<Outline> {
    let read = |view, limit| list(db, &ListQuery { task, view, cursor: None, limit }, live);
    let roots = read(View::Roots, limit)?;
    let urgent = read(View::Priority, PAGE)?;
    let asked = match include {
        Some(id) => several(db, &[id], live)?.into_iter().filter(|row| row.task == task).collect(),
        None => vec![],
    };
    let all = [roots.rows, urgent.rows, urgent.parents, asked].into_iter().flatten();
    let rows: BTreeMap<_, _> = all.map(|row| (row.id, row)).collect();
    let archived = db
        .prepare_cached(
            "SELECT 1 FROM session WHERE task_id = ?1 AND archived_at IS NOT NULL LIMIT 1",
        )?
        .exists([task.get()])?;
    Ok(Outline { task, rows: rows.into_values().collect(), next: roots.next, archived })
}

fn ids(ids: impl Iterator<Item = SessionId>) -> String {
    let ids: Vec<_> = ids.map(|id| id.to_string()).collect();
    format!("[{}]", ids.join(","))
}

struct Found {
    row: Row,
    queued: bool,
}

fn select(
    db: &Connection,
    filter: &str,
    params: impl store::rusqlite::Params,
) -> Outcome<Vec<Found>> {
    let mut statement = db.prepare_cached(&format!("{FROM}{filter}"))?;
    let rows = statement.query_map(params, |row| {
        let started: bool = row.get(8)?;
        let delegator = row.get::<_, Option<i64>>(17)?;
        let inbox_outcome_id = row.get::<_, Option<i64>>(22)?;
        Ok(Found {
            queued: row.get(15)?,
            row: Row {
                id: SessionId::from_row(row.get(0)?),
                task: TaskId::from_row(row.get(1)?),
                inbox_outcome_id,
                name: row.get(2)?,
                named_by: match row.get::<_, String>(3)?.as_str() {
                    "person" => NamedBy::Person,
                    "agent" => NamedBy::Agent,
                    _ => NamedBy::Auto,
                },
                parent: row.get::<_, Option<i64>>(4)?.map(SessionId::from_row),
                order: row.get(5)?,
                delegated_by: match delegator {
                    Some(id) => Some(Brief {
                        id: SessionId::from_row(id),
                        task: TaskId::from_row(row.get(18)?),
                        name: row.get(19)?,
                        harness: row.get(20)?,
                        selection: selection(&row.get::<_, String>(21)?),
                    }),
                    None => None,
                },
                harness: row.get(6)?,
                selection: selection(&row.get::<_, String>(7)?),
                // At rest until `complete` knows better.
                status: if started { Status::Done } else { Status::New },
                commands: 0,
                activity: None,
                can_delete: inbox_outcome_id.is_none() && !started && !row.get::<_, bool>(16)?,
                children: Children::default(),
                completion: completion(row.get(9)?, row.get(10)?, row.get(11)?),
                archived_at: row.get::<_, Option<i64>>(12)?.map(Millis),
                created_at: Millis(row.get(13)?),
                updated_at: Millis(row.get(14)?),
            },
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Add live status and children to a page of rows.
fn complete(db: &Connection, found: Vec<Found>, live: &Live) -> Outcome<Vec<Row>> {
    let mut children = children(db, &found, live)?;
    let status = |found: &Found| {
        let row = &found.row;
        let pulse = live.get(&row.id);
        let missed = row.completion.filter(|completion| !completion.seen);
        match (pulse.and_then(|pulse| pulse.status), missed.map(|completion| completion.kind)) {
            _ if row.archived_at.is_some() => Status::Archived,
            (Some(status), _) => status,
            (None, Some(CompletionKind::Failed | CompletionKind::Interrupted)) => Status::Failed,
            _ if found.queued => Status::Queued,
            (None, Some(CompletionKind::Done)) => Status::Unseen,
            (None, None) => row.status,
        }
    };
    let complete = |found: Found| {
        let pulse = live.get(&found.row.id);
        Row {
            status: status(&found),
            commands: pulse.map_or(0, |pulse| pulse.commands),
            activity: pulse.map(|pulse| pulse.activity.clone()),
            can_delete: found.row.can_delete && pulse.is_none(),
            children: children.remove(&found.row.id).unwrap_or_default(),
            ..found.row
        }
    };
    Ok(found.into_iter().map(complete).collect())
}

fn children(
    db: &Connection,
    parents: &[Found],
    live: &Live,
) -> Outcome<FxHashMap<SessionId, Children>> {
    let mut all: FxHashMap<SessionId, Children> = FxHashMap::default();
    if parents.is_empty() {
        return Ok(all);
    }
    let parents = ids(parents.iter().map(|found| found.row.id));
    let active = ids(live.keys().copied());
    // Live children are counted by what they do now, not by how they last ended.
    let mut resting = db.prepare_cached(
        "SELECT parent_id, count(*),
                total(completed_at > coalesce(seen_at, 0) AND completed_kind <> 'done'),
                total(completed_at > coalesce(seen_at, 0) AND completed_kind = 'done')
         FROM session
         WHERE parent_id IN (SELECT value FROM json_each(?1)) AND archived_at IS NULL
           AND id NOT IN (SELECT value FROM json_each(?2))
         GROUP BY parent_id",
    )?;
    let mut rows = resting.query([&parents, &active])?;
    while let Some(row) = rows.next()? {
        let entry = all.entry(SessionId::from_row(row.get(0)?)).or_default();
        entry.total = row.get::<_, i64>(1)? as usize;
        entry.failed = row.get::<_, f64>(2)? as usize;
        entry.unseen = row.get::<_, f64>(3)? as usize;
    }
    let mut busy = db.prepare_cached(
        "SELECT id, parent_id FROM session
         WHERE id IN (SELECT value FROM json_each(?2)) AND archived_at IS NULL
           AND parent_id IN (SELECT value FROM json_each(?1)) ORDER BY id",
    )?;
    let mut rows = busy.query([&parents, &active])?;
    while let Some(row) = rows.next()? {
        let id = SessionId::from_row(row.get(0)?);
        let entry = all.entry(SessionId::from_row(row.get(1)?)).or_default();
        entry.total += 1;
        entry.live.push(id);
        match live.get(&id).and_then(|pulse| pulse.status) {
            Some(Status::Waiting) => entry.waiting += 1,
            Some(Status::Running) => entry.running += 1,
            _ => {}
        }
    }
    Ok(all)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Lists are read on every change, so they must not read whole tasks.
    #[tokio::test]
    async fn every_view_is_answered_from_an_index() {
        let dir = testkit::folder().unwrap();
        let store = store::Store::open(&dir.path().join("engine.db")).await.unwrap();
        let views = [
            (View::Open, "session_task"),
            (View::Roots, "session_roots"),
            (View::Children(SessionId::from_row(1)), "session_children"),
            (View::Archived, "session_archived"),
            (View::Priority, "session_unseen"),
        ];
        for (view, index) in views {
            let plan = store.read(move |db| {
                let mut statement =
                    db.prepare(&format!("EXPLAIN QUERY PLAN {FROM}{}", filter(view)))?;
                let unbound = std::iter::repeat_n(None::<i64>, statement.parameter_count());
                let rows = statement
                    .query_map(store::rusqlite::params_from_iter(unbound), |row| {
                        row.get::<_, String>(3)
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            });
            let plan = plan.await.unwrap();
            assert!(plan.iter().any(|step| step.contains(index)), "{view:?}: {plan:#?}");
            let scan = |step: &&String| step.starts_with("SCAN") && !step.contains("json_each");
            let scans: Vec<_> = plan.iter().filter(scan).collect();
            assert!(scans.iter().all(|step| step.contains("(subquery")), "{view:?}: {plan:#?}");
        }
    }
}
