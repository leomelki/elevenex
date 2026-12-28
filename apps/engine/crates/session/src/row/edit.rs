use super::NamedBy;
use base::{Error, Millis, Result, SessionId, TaskId};
use harness::Selection;
use store::{OptionalExtension, Outcome, Transaction, params};

pub(crate) struct NewRow {
    pub task: TaskId,
    pub name: Option<String>,
    pub named_by: NamedBy,
    pub harness: String,
    pub selection: Selection,
    pub permission_mode: Option<String>,
    pub plan: bool,
    /// Nest it under this conversation, or beside it if that is nested itself.
    pub near: Option<SessionId>,
    pub delegated_by: Option<SessionId>,
}

pub(crate) fn insert(db: &Transaction<'_>, new: &NewRow) -> Outcome<SessionId> {
    let parent = match new.near {
        Some(near) => {
            let place = place(db, near)?;
            if place.task != new.task {
                return Err(Error::invalid("Both conversations have to belong to one task.").into());
            }
            Some(place.parent.unwrap_or(near))
        }
        None => None,
    };
    let now = Millis::now().0;
    db.prepare_cached(
        "INSERT INTO session (task_id, name, named_by, parent_id, nest_order, delegated_by, harness,
                              selection, permission_mode, plan, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, (SELECT coalesce(max(nest_order), 0) + 1 FROM session
                                  WHERE parent_id = ?4), ?5, ?6, ?7, ?8, ?9, ?10, ?10)",
    )?
    .execute(params![
        new.task.get(),
        new.name.as_deref().map(clean_name).transpose()?,
        new.named_by.as_str(),
        parent.map(SessionId::get),
        new.delegated_by.map(SessionId::get),
        new.harness,
        serde_json::to_string(&new.selection)?,
        new.permission_mode,
        new.plan,
        now,
    ])?;
    Ok(SessionId::from_row(db.last_insert_rowid()))
}

fn clean_name(name: &str) -> Result<String> {
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() || name.chars().count() > 160 {
        return Err(Error::invalid("Use a name of 1 to 160 characters."));
    }
    Ok(name)
}

/// Returns its task if the name changed. A person's choice outlives every
/// automatic one; removing it lets the next automatic name in.
pub(crate) fn rename(
    db: &Transaction<'_>,
    id: SessionId,
    name: Option<&str>,
    by: NamedBy,
) -> Outcome<Option<TaskId>> {
    let name = name.map(clean_name).transpose()?;
    let (task, current, owner): (i64, Option<String>, String) = db
        .prepare_cached("SELECT task_id, name, named_by FROM session WHERE id = ?1")?
        .query_row([id.get()], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
    let theirs = match by {
        NamedBy::Person => false,
        NamedBy::Agent => owner == "person",
        NamedBy::Auto => owner != "auto",
    };
    if theirs && by == NamedBy::Auto {
        return Ok(None);
    }
    if theirs {
        return Err(Error::conflict("The user named this conversation. Leave the name as it is.")
            .code("named-by-person")
            .into());
    }
    let by = if name.is_none() { NamedBy::Auto } else { by };
    db.prepare_cached(
        "UPDATE session SET name = ?2, named_by = ?3, updated_at = ?4 WHERE id = ?1",
    )?
    .execute(params![id.get(), name, by.as_str(), Millis::now().0])?;
    Ok((name != current).then_some(TaskId::from_row(task)))
}

/// Acknowledge one completion. A slow viewer never acknowledges a newer one.
pub(crate) fn see(db: &Transaction<'_>, id: SessionId, at: Millis) -> Outcome<Option<TaskId>> {
    Ok(db
        .prepare_cached(
            "UPDATE session SET seen_at = completed_at
             WHERE id = ?1 AND completed_at = ?2 AND (seen_at IS NULL OR seen_at < completed_at)
             RETURNING task_id",
        )?
        .query_row([id.get(), at.0], |row| Ok(TaskId::from_row(row.get(0)?)))
        .optional()?)
}

struct Place {
    task: TaskId,
    parent: Option<SessionId>,
    order: i64,
}

/// Where an open conversation is.
fn place(db: &Transaction<'_>, id: SessionId) -> Outcome<Place> {
    let found = db
        .prepare_cached(
            "SELECT task_id, parent_id, nest_order FROM session WHERE id = ?1 AND archived_at IS NULL",
        )?
        .query_row([id.get()], |row| {
            Ok(Place {
                task: TaskId::from_row(row.get(0)?),
                parent: row.get::<_, Option<i64>>(1)?.map(SessionId::from_row),
                order: row.get(2)?,
            })
        })
        .optional()?;
    found.ok_or_else(|| Error::conflict("This conversation is archived.").code("archived").into())
}

/// Nest a conversation, or move it to the top level. Two levels keep the
/// sidebar navigable. `before` names a sibling it goes in front of; without one
/// it goes last, unless it is already there. Returns the rows that changed.
pub(crate) fn reparent(
    db: &Transaction<'_>,
    id: SessionId,
    parent: Option<SessionId>,
    before: Option<SessionId>,
) -> Outcome<Option<(TaskId, Vec<SessionId>)>> {
    let here = place(db, id)?;
    let refuse = |message: &'static str| Err(Error::conflict(message).code("cannot-nest").into());
    let Some(parent) = parent else {
        if here.parent.is_none() {
            return Ok(None);
        }
        db.prepare_cached("UPDATE session SET parent_id = NULL, updated_at = ?2 WHERE id = ?1")?
            .execute([id.get(), Millis::now().0])?;
        return Ok(Some((here.task, here.parent.into_iter().chain([id]).collect())));
    };
    let target = place(db, parent)?;
    if parent == id || target.task != here.task {
        return refuse("Choose another conversation of this task.");
    }
    let has_children = "SELECT 1 FROM session WHERE parent_id = ?1 AND archived_at IS NULL LIMIT 1";
    if target.parent.is_some() || db.prepare_cached(has_children)?.exists([id.get()])? {
        return refuse("Conversations nest one level deep. Move the nested ones out first.");
    }
    if here.parent == Some(parent) && before.is_none() {
        // A repeated request must not move it to the end again.
        return Ok(None);
    }
    let mut changed: Vec<_> = here.parent.into_iter().chain([id]).collect();
    let order = match before {
        Some(sibling) => {
            let sibling = place(db, sibling)?;
            if sibling.parent != Some(parent) {
                return refuse("That conversation moved in the meantime.");
            }
            let mut shift = db.prepare_cached(
                "UPDATE session SET nest_order = nest_order + 1
                 WHERE parent_id = ?1 AND nest_order >= ?2 RETURNING id",
            )?;
            for shifted in shift.query_map([parent.get(), sibling.order], |row| row.get(0))? {
                changed.push(SessionId::from_row(shifted?));
            }
            sibling.order
        }
        None => db
            .prepare_cached(
                "SELECT coalesce(max(nest_order), 0) + 1 FROM session WHERE parent_id = ?1",
            )?
            .query_row([parent.get()], |row| row.get(0))?,
    };
    // Its archived children would end up on a third level.
    db.prepare_cached("UPDATE session SET parent_id = NULL WHERE parent_id = ?1")?
        .execute([id.get()])?;
    db.prepare_cached(
        "UPDATE session SET parent_id = ?2, nest_order = ?3, updated_at = ?4 WHERE id = ?1",
    )?
    .execute([id.get(), parent.get(), order, Millis::now().0])?;
    Ok(Some((here.task, changed)))
}
