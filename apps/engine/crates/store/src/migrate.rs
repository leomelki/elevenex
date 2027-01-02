use base::{Context, Error, Kind, Result};
use rusqlite::{Connection, TransactionBehavior};

/// Applied in order, each exactly once, tracked by `PRAGMA user_version`.
/// Append only: a released entry never changes.
const MIGRATIONS: &[&[&str]] = &[
    &[
        include_str!("../schema/work.sql"),
        include_str!("../schema/session.sql"),
        include_str!("../schema/tools.sql"),
    ],
    &[include_str!("../schema/2-failure.sql")],
    &[include_str!("../schema/3-leads.sql")],
    &[include_str!("../schema/4-lead-replies.sql")],
    &[include_str!("../schema/5-start.sql")],
];

const FAILED: &str = "The Elevenex database could not be updated.";

/// Inbox and Desk both shipped a third migration after the same first two.
/// Only the first two apply to both layouts. Never synthesize an empty action
/// journal for a partial Desk schema, since that could allow duplicate actions.
fn applied_version(connection: &Connection) -> Result<u32> {
    let version = connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .context(Kind::Internal, FAILED)?;
    if version < 3 || version as usize > MIGRATIONS.len() {
        return Ok(version);
    }
    let has = |table: &str| connection.table_exists(None, table).context(Kind::Internal, FAILED);
    match (has("lead")?, has("lead_member")?, has("lead_action")?) {
        (true, true, true) if version == 3 || has("lead_reply")? => Ok(version),
        (false, false, false) if version == 3 && has("inbox_outcome")? => Ok(2),
        _ => Err(Error::conflict(
            "The Elevenex database has an incomplete or unknown layout. \
             Keep the database and its log files together and check which build created them.",
        )
        .code("incomplete-schema")),
    }
}

pub fn run(connection: &mut Connection) -> Result<()> {
    let current = applied_version(connection)?;
    if current as usize > MIGRATIONS.len() {
        return Err(Error::conflict(
            "This data was written by a newer version of Elevenex. Update Elevenex to open it.",
        )
        .code("newer-data"));
    }
    for (version, scripts) in (1u32..).zip(MIGRATIONS).skip(current as usize) {
        let step = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .context(Kind::Internal, FAILED)?;
        for script in *scripts {
            step.execute_batch(script).context(Kind::Internal, FAILED)?;
        }
        step.pragma_update(None, "user_version", version).context(Kind::Internal, FAILED)?;
        step.commit().context(Kind::Internal, FAILED)?;
    }
    Ok(())
}
