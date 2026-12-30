use crate::fault::blocking;
use base::Result;
use std::{collections::HashSet, path::Path};
use store::Store;

/// Delete the numbered folders in `folder` whose row in `table` is gone.
/// Returns the numbers that remain.
///
/// Ids are never used twice, so a folder without a row stays without one. That
/// makes this safe while others are working.
pub async fn prune(store: &Store, folder: &Path, table: &'static str) -> Result<HashSet<i64>> {
    let root = folder.to_owned();
    let numbers: Vec<i64> = blocking(move || {
        let entries = std::fs::read_dir(root).into_iter().flatten().filter_map(Result::ok);
        Ok(entries.filter_map(|entry| entry.file_name().to_str()?.parse().ok()).collect())
    })
    .await?;
    if numbers.is_empty() {
        return Ok(HashSet::new());
    }
    let asked = serde_json::to_string(&numbers)?;
    let kept: HashSet<i64> = store
        .read(move |db| {
            // The table is one of our own names, never input.
            let mut query = db.prepare(&format!(
                "SELECT id FROM {table} WHERE id IN (SELECT value FROM json_each(?1))"
            ))?;
            let rows = query.query_map([asked], |row| row.get(0))?;
            Ok(rows.collect::<store::rusqlite::Result<_>>()?)
        })
        .await?;
    let gone: Vec<_> =
        numbers.iter().filter(|n| !kept.contains(n)).map(|n| folder.join(n.to_string())).collect();
    blocking(move || {
        for folder in gone {
            if let Err(error) = std::fs::remove_dir_all(&folder) {
                // Someone may have a file open. The next call finds it again.
                tracing::warn!(%error, folder = %folder.display(), "could not delete leftover files");
            }
        }
        Ok(())
    })
    .await?;
    Ok(kept)
}
