//! How much goes on in each project.

use base::{ProjectId, Result};
use serde::Serialize;
use session::{Sessions, Status};
use std::collections::BTreeMap;
use store::Store;

/// `WorkspaceActivity` in `packages/shared`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Activity {
    /// In all projects that are not archived.
    #[serde(flatten)]
    total: Counts,
    /// Those in which something goes on.
    projects: BTreeMap<ProjectId, Counts>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
struct Counts {
    pub running: u32,
    /// Conversations that need a decision, or failed and nobody has looked.
    pub attention: u32,
}

/// Running and waiting conversations are known without asking the database,
/// which only has to say which project each belongs to. Failed ones come from
/// an index of what nobody has seen.
pub async fn activity(store: &Store, sessions: &Sessions) -> Result<Activity> {
    let live: Vec<(i64, bool)> = sessions
        .active()
        .into_iter()
        .filter_map(|(id, _, status)| match status {
            Status::Running => Some((id.get(), false)),
            Status::Waiting | Status::Failed => Some((id.get(), true)),
            _ => None,
        })
        .collect();
    let live = serde_json::to_string(&live)?;
    let rows = store.read(move |db| {
        let mut select = db.prepare_cached(
            "WITH busy(id, attention) AS (
               SELECT value ->> 0, value ->> 1 FROM json_each(?1)
               UNION
               SELECT id, 1 FROM session
               WHERE archived_at IS NULL AND completed_at IS NOT NULL
                 AND (seen_at IS NULL OR seen_at < completed_at) AND completed_kind = 'failed'
                 AND running_since IS NULL
             )
             SELECT r.project_id, busy.attention, count(DISTINCT s.id)
             FROM busy CROSS JOIN session s ON s.id = busy.id
               CROSS JOIN task t ON t.id = s.task_id CROSS JOIN repo r ON r.id = t.repo_id
               CROSS JOIN project p ON p.id = r.project_id
             WHERE s.archived_at IS NULL AND t.finished_at IS NULL AND p.archived_at IS NULL
             GROUP BY r.project_id, busy.attention",
        )?;
        let rows = select.query_map([live], |row| {
            Ok((ProjectId::from_row(row.get(0)?), row.get::<_, bool>(1)?, row.get::<_, u32>(2)?))
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    });
    let mut activity = Activity::default();
    for (project, attention, count) in rows.await? {
        let one = activity.projects.entry(project).or_default();
        for counts in [&mut activity.total, one] {
            *if attention { &mut counts.attention } else { &mut counts.running } += count;
        }
    }
    Ok(activity)
}
