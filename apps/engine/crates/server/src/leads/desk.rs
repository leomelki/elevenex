//! Bounded projections for Desk, orders independent of a task's Git activity.
use super::{Leads, model::*, repos::TEAM};
use base::{ProjectId, Result, TaskId};
use serde_json::{Value, json};
use store::rusqlite::types::Value as Parameter;

impl Leads {
    /// The top decisions have their own index. A quiet project's older question can
    /// outrank today's newest goal, even when its task is outside the visible page.
    pub async fn desk(
        &self,
        before: Option<TaskId>,
        task: Option<TaskId>,
        project: Option<ProjectId>,
        keep: Vec<TaskId>,
    ) -> Result<Value> {
        let active = self.sessions.active();
        let running = active
            .iter()
            .filter(|(_, _, state)| *state == session::Status::Running)
            .take(4096)
            .map(|(id, _, _)| *id)
            .collect::<Vec<_>>();
        let waiting = active
            .into_iter()
            .filter_map(|(id, _, state)| (state == session::Status::Waiting).then_some(id.get()))
            .collect::<Vec<_>>();
        let waiting = serde_json::to_string(&waiting)?;
        self.store
            .read(move |db| {
                let visible = "SELECT l.card, l.revision, t.name,
                           EXISTS(SELECT 1 FROM stopped_lead s WHERE s.lead_id=l.task_id), p.name
                           FROM lead l
                           JOIN task t ON t.id=l.task_id JOIN repo r ON r.id=t.repo_id
                           JOIN project p ON p.id=r.project_id
                           WHERE t.finished_at IS NULL AND p.archived_at IS NULL";
                let read = |tail: &str, parameter: Parameter| -> store::Outcome<Vec<Value>> {
                    let mut query = db.prepare_cached(&format!("{visible} {tail}"))?;
                    let mut rows = query.query([parameter])?;
                    let mut result = Vec::new();
                    while let Some(row) = rows.next()? {
                        let mut item: Value = serde_json::from_str(&row.get::<_, String>(0)?)?;
                        item["revision"] = row.get::<_, u32>(1)?.into();
                        item["title"] = row.get::<_, String>(2)?.into();
                        item["stopped"] = row.get::<_, bool>(3)?.into();
                        item["projectName"] = row.get::<_, String>(4)?.into();
                        result.push(item);
                    }
                    Ok(result)
                };
                let mut items = read(
                    "AND l.task_id<?1 ORDER BY l.task_id DESC LIMIT 33",
                    before.map_or(i64::MAX, TaskId::get).into(),
                )?;
                let more = items.len() > 32;
                items.truncate(32);
                let mut pinned = if before.is_none() {
                    read(
                        "AND l.priority>0 ORDER BY l.priority DESC,l.asked_at,l.task_id LIMIT ?1",
                        32.into(),
                    )?
                } else {
                    Vec::new()
                };
                if before.is_none() {
                    pinned.extend(read(
                        "AND l.task_id IN (SELECT DISTINCT a.lead_id FROM lead_reply a
                         JOIN task active ON active.id=a.lead_id JOIN repo repo ON repo.id=active.repo_id
                         JOIN project pr ON pr.id=repo.project_id
                         WHERE a.state IN ('answered','stopped') AND active.finished_at IS NULL
                         AND pr.archived_at IS NULL ORDER BY a.created LIMIT ?1)",
                        32.into(),
                    )?);
                    // Keep results and interrupted leads within reach even if newer
                    // work in another project fills the first page.
                    pinned.extend(read(
                        "AND json_extract(l.card,'$.review')=1 ORDER BY l.task_id DESC LIMIT ?1",
                        16.into(),
                    )?);
                    pinned.extend(read(
                        "AND l.task_id IN (SELECT s.lead_id FROM stopped_lead s
                         JOIN task active ON active.id=s.lead_id JOIN repo repo ON repo.id=active.repo_id
                         JOIN project pr ON pr.id=repo.project_id
                         WHERE active.finished_at IS NULL AND pr.archived_at IS NULL
                         ORDER BY s.updated_at DESC LIMIT ?1)",
                        16.into(),
                    )?);
                    if let Some(project) = project {
                        pinned.extend(read("AND p.id=?1 ORDER BY l.task_id DESC LIMIT 16", project.get().into())?);
                    }
                    if !keep.is_empty() {
                        pinned.extend(read(
                            "AND l.task_id IN (SELECT value FROM json_each(?1)) ORDER BY l.task_id DESC",
                            serde_json::to_string(&keep)?.into(),
                        )?);
                    }
                }
                if let Some(task) = task {
                    pinned.extend(read(
                        "AND l.task_id=(SELECT lead_id FROM lead_member WHERE task_id=?1)",
                        task.get().into(),
                    )?);
                }
                let mut seen = rustc_hash::FxHashSet::default();
                for item in &items { seen.insert(item["task"].as_i64()); }
                pinned.retain(|p| seen.insert(p["task"].as_i64()));
                for item in items.iter_mut().chain(&mut pinned) {
                    let id = item["task"].as_i64().unwrap_or_default();
                    item["talks"] = super::replies::talks(db, id, true)?;
                    still_open(db, item)?;
                }
                let mut requests = Vec::new();
                if waiting != "[]" {
                    // Names and destination only. The original conversation still
                    // owns the permission, question or plan review.
                    let mut query = db.prepare_cached(
                        "SELECT t.id, s.id, t.name, p.id, p.name FROM session s
                         JOIN task t ON t.id=s.task_id JOIN repo r ON r.id=t.repo_id
                         JOIN project p ON p.id=r.project_id
                         WHERE s.id IN (SELECT value FROM json_each(?1))
                           AND s.archived_at IS NULL AND p.archived_at IS NULL
                         ORDER BY s.running_since, s.id LIMIT 65")?;
                    let mut rows = query.query([waiting])?;
                    while let Some(row) = rows.next()? {
                        requests.push(json!({"task":row.get::<_,i64>(0)?, "session":row.get::<_,i64>(1)?,
                            "name":row.get::<_,String>(2)?, "project":row.get::<_,i64>(3)?, "projectName":row.get::<_,String>(4)?}));
                    }
                }
                let more_requests = requests.len() > 64;
                requests.truncate(64);
                let recent = if before.is_none() { super::lifecycle::recent(db)? } else { Vec::new() };
                Ok(json!({"items":items,"pinned":pinned,"more":more,"requests":requests,"moreRequests":more_requests,"running":running,"closed":recent,
                    "optionalLeadLimits":true,"started":super::replies::started(db, &running)?}))
            })
            .await
    }
}

/// A copy for a verifier goes after its report, which is no change of the plan. Cards from
/// before `support` was kept have none until the next one.
///
/// Nobody converses in these tasks, so the card also says which of them only a person can help:
/// the checkout could not be made, or it is still there although its verifier is done and put
/// away. That happens when there are files in it, or a person uses it.
fn still_open(db: &store::Connection, card: &mut Value) -> store::Outcome<()> {
    let Some(card) = card.as_object_mut() else { return Ok(()) };
    let Some(saved) = card.remove("support") else { return Ok(()) };
    let checkers = card.remove("checkers").unwrap_or_default();
    let mut select = db.prepare_cached(
        "SELECT t.id, r.name, t.state='failed', v.finished_at IS NOT NULL
         FROM json_each(?1) s JOIN task t ON t.id=s.value JOIN repo r ON r.id=t.repo_id
         LEFT JOIN task v ON v.id=json_extract(?2, '$['||s.key||']')
         WHERE t.finished_at IS NULL ORDER BY s.key",
    )?;
    let (mut support, mut troubles) = (Vec::new(), Vec::new());
    let mut rows = select.query([saved.to_string(), checkers.to_string()])?;
    while let Some(row) = rows.next()? {
        let (task, repo): (i64, String) = (row.get(0)?, row.get(1)?);
        support.push(task);
        let kind = match (row.get(2)?, row.get(3)?) {
            (true, _) => "setup",
            (false, true) => "left",
            (false, false) => continue,
        };
        troubles.push(json!({"task":task,"repo":repo,"kind":kind}));
    }
    for (key, rows) in [("support", json!(support)), ("troubles", troubles.into())] {
        if rows != json!([]) {
            card.insert(key.into(), rows);
        }
    }
    Ok(())
}

impl Goal {
    /// The tasks nobody converses in: where the work of the other repositories comes together,
    /// and the copies for verifiers, those that are not done first and then the latest. Each
    /// copy with its verifier.
    fn support(&self) -> (Vec<TaskId>, Vec<Option<TaskId>>) {
        let (done, due): (Vec<_>, Vec<_>) =
            self.workers.iter().rev().partition(|w| w.finished() || w.state == State::Failed);
        let copies = due.into_iter().chain(done).flat_map(|w| {
            w.pins.iter().filter_map(|pin| pin.task).map(|copy| (copy, Some(w.task)))
        });
        self.others().iter().map(|repo| (repo.task, None)).chain(copies).take(TEAM).unzip()
    }

    pub(super) fn card(&self) -> (Value, i64, i64) {
        let children: Vec<_> = self
            .workers
            .iter()
            .map(|w| {
                json!({"task":w.task,"session":w.session,"name":w.name,
                "state":w.state,"finished":w.finished(),"replaces":w.replaces})
            })
            .collect();
        let (mut priority, mut asked) = (0, 0);
        let question=self.question.as_ref().map(|q| {
            let blocked=self.workers.iter().filter(|w| {
                q.choice.options.iter().any(|o|o.impacts.iter().any(|i|i.task==w.task))
            }).count();
            if !self.paused && !q.deferred {
                // The team is bounded to 64 workers, below the urgency weight.
                priority = 1 + blocked as i64 + i64::from(q.choice.urgent) * 100;
                asked=q.created;
            }
            json!({"id":q.id,"title":q.choice.title,"reason":q.choice.reason,"urgent":q.choice.urgent,
                "blocked":blocked,"created":q.created,"deferred":q.deferred})
        });
        let proof = self.proof.as_ref().filter(|p| !p.stale);
        let checks: Vec<_> = self
            .criteria
            .iter()
            .enumerate()
            .map(|(index, _)| {
                proof.and_then(|p| p.checks.get(index)).map_or(json!("open"), |c| json!(c.verdict))
            })
            .collect();
        let mut card = json!({"task":self.task,"session":self.session,"project":self.project,
            "closed":self.closed.as_ref().map(|c|c.at),"published":self.closed.as_ref().is_some_and(Closure::published),
            "review":self.closed.is_some() || !self.paused && self.question.is_none()
                && self.proof.as_ref().is_some_and(|p| !p.accepted || p.stale),
            "stale":self.proof.as_ref().is_some_and(|p| p.stale),
            "checks":checks,"accepted":proof.is_some_and(|p|p.accepted),
            "headline":proof.map(|p|p.headline.as_str()).unwrap_or_default(),
            "checking":self.workers.iter().any(|w| w.state==State::Assigned && w.role==Role::Verifier),
            "next":self.next,"paused":self.paused,"children":children,"question":question,
            "done":self.workers.iter().filter(|w|w.finished()).count()});
        if !self.repos.is_empty() {
            card["repos"] = self.repos.iter().map(|repo| repo.name.as_str()).collect();
        }
        let (support, checkers) = self.support();
        if !support.is_empty() {
            card["support"] = json!(support);
            card["checkers"] = json!(checkers);
        }
        (card, priority, asked)
    }
}
