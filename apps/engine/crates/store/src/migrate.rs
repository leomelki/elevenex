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
    &[include_str!("../schema/3-inbox.sql")],
];

pub fn run(connection: &mut Connection) -> Result<()> {
    let failed = "The Elevenex database could not be updated.";
    let current: u32 = connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .context(Kind::Internal, failed)?;
    if current as usize > MIGRATIONS.len() {
        return Err(Error::conflict(
            "This data was written by a newer version of Elevenex. Update Elevenex to open it.",
        )
        .code("newer-data"));
    }
    for (version, scripts) in (1u32..).zip(MIGRATIONS).skip(current as usize) {
        let step = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .context(Kind::Internal, failed)?;
        for script in *scripts {
            step.execute_batch(script).context(Kind::Internal, failed)?;
        }
        step.pragma_update(None, "user_version", version).context(Kind::Internal, failed)?;
        step.commit().context(Kind::Internal, failed)?;
    }
    Ok(())
}
