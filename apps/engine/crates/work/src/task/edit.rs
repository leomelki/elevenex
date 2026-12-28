//! What people change about a task. None of it touches its checkout.

use super::{Row, Stage, Task};
use crate::{Work, text};
use base::{Error, Millis, Result, TaskId, Topic};
use store::{Connection, Outcome, Transaction, params};

const LONGEST_NAME: usize = 160;
const LONGEST_DRAFT: usize = 200_000;

pub(crate) fn name(name: &str) -> Result<String> {
    text::line(name, LONGEST_NAME, "a task name")
}
pub(crate) fn draft(draft: &str) -> Result<String> {
    text::limited(draft, LONGEST_DRAFT, "the draft")
}

impl Work {
    pub async fn rename_task(&self, id: TaskId, name: &str) -> Result<Task> {
        let name = self::name(name)?;
        self.edit(id, move |db, _| {
            db.prepare_cached("UPDATE task SET name = ?2, updated_at = ?3 WHERE id = ?1")?
                .execute(params![id.get(), name, Millis::now().0])?;
            Ok(())
        })
        .await
    }

    pub async fn set_stage(&self, id: TaskId, stage: Stage) -> Result<Task> {
        self.edit(id, move |db, _| {
            db.prepare_cached("UPDATE task SET stage = ?2, updated_at = ?3 WHERE id = ?1")?
                .execute(params![id.get(), stage.as_str(), Millis::now().0])?;
            Ok(())
        })
        .await
    }

    async fn edit(
        &self,
        id: TaskId,
        change: impl FnOnce(&Transaction<'_>, &Row) -> Outcome<()> + Send + 'static,
    ) -> Result<Task> {
        let row = self.0.store.write(move |db| {
            let row = Row::load(db, id)?;
            row.check_open()?;
            change(db, &row)?;
            Row::load(db, id)
        });
        let row = row.await?;
        self.0.announce(id);
        Ok(Task::from(&row))
    }

    /// What a person has typed for the task before it has a conversation.
    /// Nobody is told: only the window it is typed in shows it.
    pub async fn save_draft(&self, id: TaskId, draft: &str) -> Result<()> {
        let draft = self::draft(draft)?;
        let write = self.0.store.write(move |db| {
            Row::load(db, id)?.check_open()?;
            db.prepare_cached("UPDATE task SET draft = ?2 WHERE id = ?1")?
                .execute(params![id.get(), draft])?;
            Ok(())
        });
        write.await
    }
    pub async fn draft(&self, id: TaskId) -> Result<String> {
        let read = self.0.store.read(move |db| {
            Ok(db.query_row("SELECT draft FROM task WHERE id = ?1", [id.get()], |row| row.get(0))?)
        });
        read.await
    }

    /// Put an open task before another one of its project, or at the end.
    pub async fn move_task(&self, id: TaskId, before: Option<TaskId>) -> Result<()> {
        let write = self.0.store.write(move |db| {
            let row = Row::load(db, id)?;
            row.check_open()?;
            if before == Some(id) {
                return Ok(false);
            }
            let place = |db: &Connection| between(db, &row, before);
            let (position, all) = match place(db)? {
                Some(position) => (position, false),
                None => {
                    spread(db)?;
                    let spread = place(db)?;
                    (spread.ok_or_else(|| Error::internal("The task could not be moved."))?, true)
                }
            };
            db.execute("UPDATE task SET position = ?2 WHERE id = ?1", params![id.get(), position])?;
            Ok(all)
        });
        if write.await? {
            // Every task has a new number.
            self.0.bus.publish(Topic::Projects);
        }
        self.0.announce(id);
        Ok(())
    }
}

/// A position before the first open task: new ones appear at the top.
pub(crate) fn top(db: &Connection) -> Outcome<f64> {
    let sql = "SELECT min(position) FROM task WHERE finished_at IS NULL";
    let first: Option<f64> = db.prepare_cached(sql)?.query_row([], |row| row.get(0))?;
    Ok(first.map_or(0.0, |first| first - 1.0))
}

/// The middle between the neighbours in the project's list. `None` when there
/// is no number left between them.
fn between(db: &Connection, row: &Row, before: Option<TaskId>) -> Outcome<Option<f64>> {
    let mut select = db.prepare_cached(
        "SELECT t.id, t.position FROM task t JOIN repo r ON r.id = t.repo_id
         WHERE t.finished_at IS NULL AND r.project_id = ?1 AND t.id <> ?2
         ORDER BY t.position, t.id",
    )?;
    let list = select.query_map([row.project.get(), row.id.get()], |row| {
        Ok((TaskId::from_row(row.get(0)?), row.get::<_, f64>(1)?))
    })?;
    let list: Vec<_> = list.collect::<Result<_, _>>()?;
    let Some(before) = before else {
        return Ok(Some(list.last().map_or(0.0, |(_, last)| last + 1.0)));
    };
    let at = list.iter().position(|(id, _)| *id == before).ok_or_else(|| {
        Error::conflict("The task it should be placed before is no longer in the list.")
            .code("stale-order")
    })?;
    let next = list[at].1;
    let Some((_, previous)) = at.checked_sub(1).map(|at| list[at]) else {
        return Ok(Some(next - 1.0));
    };
    let middle = f64::midpoint(previous, next);
    Ok((previous < middle && middle < next).then_some(middle))
}

/// Whole numbers again, in the same order.
fn spread(db: &Transaction<'_>) -> Outcome<()> {
    db.execute(
        "UPDATE task SET position = place.number FROM (
           SELECT id, row_number() OVER (ORDER BY position, id) AS number
           FROM task WHERE finished_at IS NULL) AS place
         WHERE task.id = place.id",
        [],
    )?;
    Ok(())
}
