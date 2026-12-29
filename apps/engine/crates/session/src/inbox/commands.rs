//! Workspace-only commands. Preparing a checkout may take time. Revalidate the
//! target in the transaction, including on the far side of that wait.
use super::{
    actions, check_text, dispatch, invalid_state,
    ledger::{self, Operation, Work, event, queue, work},
};
use crate::{Sessions, prompt};
use base::{Error, ProjectId, RepoId, Result, SessionId, TaskId, Topic, clip_utf16};
use harness::Selection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;
use store::{Connection, OptionalExtension, Outcome, Transaction, params};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub request_id: String,
    #[serde(flatten)]
    pub command: Command,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Control {
    Message,
    Steer,
    Pause,
    Resume,
    Stop,
    Prioritize,
    Answer,
    Accept,
    Handoff,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Command {
    Start(Start),
    Change(Change),
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Start {
    Main { text: String },
    New { project_id: ProjectId, repo_id: Option<RepoId>, title: Option<String>, text: String },
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Change {
    kind: Control,
    outcome_id: i64,
    revision: i64,
    generation: i64,
    text: Option<String>,
    result_id: Option<i64>,
    recipient_id: Option<SessionId>,
    decision_id: Option<i64>,
    #[serde(default)]
    project_wide: bool,
}

impl Sessions {
    /// Task teardown closes the grant together with all delegated work. An
    /// archived project keeps its resumable obligations. No action on an
    /// ordinary checkout may turn a former owner into an ordinary writer.
    pub(crate) async fn retire_inbox_task(&self, task: TaskId) -> Result<()> {
        let effects = self
            .0
            .store
            .write(move |db| {
                let mut query = db.prepare_cached(
                    "SELECT o.id FROM inbox_outcome o JOIN task t ON t.id=o.task_id
                WHERE t.id=?1 AND t.state='finishing' AND o.state<>'stopped'",
                )?;
                let ids = query
                    .query_map([task.get()], |r| r.get(0))?
                    .collect::<Result<Vec<i64>, _>>()?;
                let mut effects = Effects::default();
                for id in &ids {
                    let w = work(db, *id)?;
                    let stop = Change {
                        kind: Control::Stop,
                        outcome_id: w.id,
                        revision: w.revision,
                        generation: w.generation,
                        text: None,
                        result_id: None,
                        recipient_id: None,
                        decision_id: None,
                        project_wide: false,
                    };
                    stop.apply(db, &mut effects)?;
                    effects.stop.retain(|(session, _)| *session != w.owner);
                }
                Ok((!ids.is_empty()).then_some(effects))
            })
            .await?;
        if let Some(effects) = effects {
            effects.publish(self);
        }
        Ok(())
    }

    pub async fn inbox_command(&self, request: Request) -> Result<Value> {
        prompt::check_id(&request.request_id)?;
        let sessions = self.clone();
        // Keep the commit, notification and stop request together even when the
        // window goes away during a mutation. Clients reconcile by operation id.
        let job = self.0.life.spawn(async move { sessions.command(request).await });
        job.await
            .ok()
            .flatten()
            .ok_or_else(|| Error::unavailable("Inbox closed. Check the request receipt."))?
    }

    async fn command(&self, request: Request) -> Result<Value> {
        let op = Operation::new(0, request.request_id, &request.command)?;
        let store = &self.0.store;
        let (op, prior) = store
            .read(move |db| {
                let prior = op.prior(db)?;
                Ok((op, prior))
            })
            .await?;
        if let Some(prior) = prior {
            return Ok(prior);
        }
        let prepared = match &request.command {
            Command::Start(start) => {
                let selection = self.0.start_with(Some("codex")).await?.selection;
                let spec = match start {
                    Start::Main { text } => {
                        check_text(text, 16384)?;
                        let task = store.read(main_host).await?.ok_or_else(|| Error::conflict("Start a project goal first. Main needs a ready task to host its private session."))?;
                        NewWork {
                            task,
                            project: None,
                            title: "Main".into(),
                            goal: text.clone(),
                            parent: None,
                            selection,
                        }
                    }
                    Start::New { project_id, repo_id, title, text } => {
                        check_text(text, 16384)?;
                        let title = title.clone().unwrap_or_else(|| {
                            clip_utf16(text.trim().lines().next().unwrap_or_default(), 70)
                                .text
                                .to_owned()
                        });
                        check_text(&title, 100)?;
                        let project = *project_id;
                        store.read(move |db| capacity(db, project, None)).await?;
                        let task = self
                            .0
                            .workplace
                            .managed_task(project, *repo_id, None, title.clone(), op.allocation())
                            .await?;
                        NewWork {
                            task,
                            project: Some(project),
                            title,
                            goal: text.clone(),
                            parent: None,
                            selection,
                        }
                    }
                };
                Some(spec)
            }
            Command::Change(change) => {
                change.validate()?;
                if change.kind == Control::Accept {
                    let id = change.outcome_id;
                    let expected = (change.generation, change.revision, change.result_id);
                    let (task, tree) = store
                        .read(move |db| {
                            let w = work(db, id)?;
                            if expected != (w.generation, w.revision, w.result) || w.state != "ready" || !matches!(super::access(db, w.owner)?, Some(super::Access::Lead | super::Access::Worker)) || in_flight(db, &w)? || ledger::open_decisions(db, w.id)? != 0 {
                                return Err(invalid_state().into());
                            }
                            let tree: String = db.query_row("SELECT candidate FROM inbox_event WHERE id=?1 AND stale=0 AND candidate IS NOT NULL", [w.result], |r| r.get(0)).optional()?.ok_or_else(invalid_state)?;
                            Ok((w.task, tree))
                        })
                        .await?;
                    if tree != self.0.workplace.current_tree(task).await? {
                        return Err(Error::conflict("The checkout changed since that result. Ask the owner for a new snapshot.").code("candidate-changed"));
                    }
                }
                None
            }
        };
        let allocation = prepared.as_ref().filter(|s| s.project.is_some()).map(|s| s.task);
        let result = store
            .write(move |db| {
                let mut effects = Effects::default();
                if let Some(prior) = op.prior(db)? {
                    return Ok((prior, effects));
                }
                let (w, source) = match (request.command, prepared) {
                    (Command::Start(_), Some(spec)) => create(db, spec, &mut effects)?,
                    (Command::Change(change), _) => change.apply(db, &mut effects)?,
                    _ => return Err(Error::internal("Inbox setup was incomplete.").into()),
                };
                let receipt = json!({"requestId":op.key,"outcomeId":w.id,"eventId":source,"generation":w.generation,"revision":w.revision});
                op.save(db, w.id, &receipt)?;
                Ok((receipt, effects))
            })
            .await;
        if result.is_err()
            && let Some(task) = allocation
        {
            self.0.workplace.release_managed_task(task).await?;
        }
        let (receipt, effects) = result?;
        effects.publish(self);
        Ok(receipt)
    }
}

#[derive(Default)]
pub(super) struct Effects {
    pub listed: Vec<(TaskId, SessionId)>,
    pub stop: Vec<(SessionId, Arc<str>)>,
}

impl Effects {
    pub fn publish(self, sessions: &Sessions) {
        for (task, owner) in self.listed {
            sessions.0.listed(task, [owner]);
        }
        sessions.0.bus.publish(Topic::Inbox);
        for (id, prompt) in self.stop {
            let client = sessions.clone();
            sessions.0.life.spawn(async move {
                if let Err(e) = client.interrupt_managed(id, prompt.clone()).await
                    && e.has_code("still-stopping")
                {
                    let _ = client.interrupt_managed(id, prompt).await;
                }
            });
        }
        dispatch::wake(&sessions.0);
    }
}

pub(super) fn main_host(db: &Connection) -> Outcome<Option<TaskId>> {
    Ok(db
        .query_row(
            "SELECT t.id FROM task t JOIN repo r ON t.repo_id=r.id
        JOIN project p ON p.id=r.project_id WHERE t.state='ready' AND t.finished_at IS NULL AND p.archived_at IS NULL
        AND (coalesce(json_extract(t.setup,'$.managed'),0)=0 OR EXISTS (SELECT 1 FROM session WHERE task_id=t.id))
        ORDER BY t.id DESC LIMIT 1",
            [],
            |r| Ok(TaskId::from_row(r.get(0)?)),
        )
        .optional()?)
}

pub(super) struct NewWork {
    pub task: TaskId,
    pub project: Option<ProjectId>,
    pub parent: Option<i64>,
    pub title: String,
    pub goal: String,
    pub selection: Selection,
}

pub(super) fn capacity(db: &Connection, project: ProjectId, parent: Option<i64>) -> Outcome<()> {
    let count: i64 = db.query_row(
        "SELECT count(*) FROM inbox_outcome WHERE project_id=?1 AND state<>'stopped'",
        [project.get()],
        |r| r.get(0),
    )?;
    if count >= 128 || (parent.is_some() && count >= 32) {
        return Err(Error::conflict(
            "No free managed checkout slots. Reuse an existing owner or stop retired work.",
        )
        .code("inbox-capacity")
        .into());
    }
    Ok(())
}

pub(super) fn create(
    db: &Transaction<'_>,
    spec: NewWork,
    effects: &mut Effects,
) -> Outcome<(Work, i64)> {
    let NewWork { task, project, parent, title, goal, selection } = spec;
    let host: i64 = db
        .query_row(
            "SELECT r.project_id FROM task t JOIN repo r ON r.id=t.repo_id
        JOIN project p ON p.id=r.project_id WHERE t.id=?1 AND t.state='ready' AND p.archived_at IS NULL",
            [task.get()],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(invalid_state)?;
    let role = if let Some(project) = project {
        if host != project.get() {
            return Err(invalid_state().into());
        }
        capacity(db, project, parent)?;
        let lead: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM inbox_outcome WHERE project_id=?1 AND role='lead' AND state<>'stopped')", [host], |r| r.get(0))?;
        if lead || parent.is_some() { "worker" } else { "lead" }
    } else {
        let prior: Option<i64> = db
            .query_row(
                "SELECT o.id FROM inbox_outcome o JOIN task t ON t.id=o.task_id
            JOIN repo r ON r.id=t.repo_id JOIN project p ON p.id=r.project_id JOIN session s ON s.id=o.owner_id
            JOIN inbox_member m ON m.session_id=s.id AND m.active=1
            WHERE o.role='main' AND o.state<>'stopped' AND t.state='ready' AND s.archived_at IS NULL
            AND p.archived_at IS NULL ORDER BY o.id DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(id) = prior {
            let w = work(db, id)?;
            w.require_live()?;
            let source = event(db, &w, "message", None, &goal, None)?;
            queue(db, &w, source, "user")?;
            return Ok((w, source));
        }
        "main"
    };
    let owner = ledger::create_owner(db, task, role, &title, selection)?;
    db.execute(
        "INSERT INTO inbox_outcome(project_id,task_id,owner_id,role,parent_id,title,goal)
        VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![project.map(ProjectId::get), task.get(), owner.get(), role, parent, title, goal],
    )?;
    let w = work(db, db.last_insert_rowid())?;
    ledger::bind(db, &w)?;
    let author = parent.map(|p| work(db, p).map(|p| p.owner)).transpose()?;
    let source = event(db, &w, "goal", author, &goal, None)?;
    queue(db, &w, source, if parent.is_some() { "assignment" } else { "user" })?;
    effects.listed.push((task, owner));
    Ok((w, source))
}

impl Change {
    fn validate(&self) -> Result<()> {
        use Control::*;
        let message = matches!(self.kind, Message | Steer);
        if self.outcome_id <= 0
            || self.generation <= 0
            || self.revision <= 0
            || self.text.is_some() != (message || self.kind == Answer)
            || self.decision_id.is_some() != (self.kind == Answer)
            || (self.recipient_id.is_some() && !message)
            || (!message && self.result_id.is_some() != (self.kind == Accept))
            || (self.project_wide
                && !matches!(self.kind, Steer | Pause | Resume | Stop | Prioritize))
        {
            return Err(Error::invalid("Check the Inbox destination and action."));
        }
        if let Some(text) = &self.text {
            check_text(text, 16384)?;
        }
        Ok(())
    }

    fn apply(&self, db: &Transaction<'_>, effects: &mut Effects) -> Outcome<(Work, i64)> {
        let mut w = work(db, self.outcome_id)?;
        if self.kind != Control::Stop
            && !db.query_row(
                "SELECT EXISTS(SELECT 1 FROM task t JOIN repo r ON t.repo_id=r.id
            JOIN project p ON p.id=r.project_id WHERE t.id=?1 AND t.state='ready' AND p.archived_at IS NULL)",
                [w.task.get()],
                |r| r.get::<_, bool>(0),
            )?
        {
            return Err(invalid_state().into());
        }
        if self.generation != w.generation
            || self.revision != w.revision
            || self.recipient_id.is_some_and(|id| id != w.owner)
            || (self.project_wide && w.role != "lead")
            || (w.role == "main" && self.kind == Control::Steer)
            || w.state == "stopped"
        {
            return Err(invalid_state().into());
        }
        if let Some(result) = self.result_id
            && (w.result != Some(result) || !db.query_row("SELECT EXISTS(SELECT 1 FROM inbox_event WHERE id=?1 AND outcome_id=?2 AND kind='result' AND stale=0)", params![result, w.id], |r| r.get::<_, bool>(0))?)
        {
            return Err(invalid_state().into());
        }
        let source = self.one(db, &mut w, effects)?;
        if self.project_wide
            || matches!(self.kind, Control::Pause | Control::Resume | Control::Stop)
        {
            // A feature owns its delegated work, not its peers. A project
            // resume must respect a feature that was already paused separately.
            let mut query = db.prepare(
                "WITH RECURSIVE team(id) AS (
                VALUES(?2) UNION SELECT o.id FROM inbox_outcome o JOIN team ON o.parent_id=team.id LIMIT 129)
                SELECT id FROM inbox_outcome WHERE project_id=?1 AND id<>?2 AND state<>'stopped'
                  AND (?3 OR id IN team) AND (?4=0 OR paused_by=?2) ORDER BY id LIMIT 128",
            )?;
            let others = query
                .query_map(
                    params![w.project, w.id, self.project_wide, self.kind == Control::Resume],
                    |r| r.get(0),
                )?
                .collect::<Result<Vec<_>, _>>()?;
            for id in others {
                let mut other = work(db, id)?;
                if (self.kind == Control::Resume && other.state != "paused")
                    || (self.kind == Control::Pause && !other.live())
                {
                    continue;
                }
                self.one(db, &mut other, effects)?;
            }
        }
        Ok((w, source))
    }

    fn one(&self, db: &Transaction<'_>, w: &mut Work, effects: &mut Effects) -> Outcome<i64> {
        use Control::*;
        let text = self.text.as_deref().unwrap_or_default();
        match self.kind {
            Message => {
                if w.state == "accepted" {
                    set_state(db, w, "active")?;
                }
                w.require_live()?;
                let e = event(db, w, "message", None, text, self.result_id)?;
                queue(db, w, e, "user")?;
                Ok(e)
            }
            Accept => {
                if w.state != "ready"
                    || !matches!(super::access(db, w.owner)?, Some(super::Access::Lead | super::Access::Worker))
                    || ledger::open_decisions(db, w.id)? != 0
                    || in_flight(db, w)?
                    || db.query_row("SELECT EXISTS(SELECT 1 FROM inbox_delivery WHERE outcome_id=?1 AND state='waiting')", [w.id], |r| r.get::<_, bool>(0))?
                {
                    return Err(invalid_state().into());
                }
                set_state(db, w, "accepted")?;
                event(
                    db,
                    w,
                    "control",
                    None,
                    "Result accepted. No publication or release was authorized.",
                    w.result,
                )
            }
            Prioritize => {
                db.execute(
                    "UPDATE inbox_outcome SET priority=CASE WHEN id=?2 THEN 1-priority
                    ELSE (SELECT priority FROM inbox_outcome WHERE id=?2) END WHERE id=?1",
                    params![w.id, self.outcome_id],
                )?;
                event(db, w, "control", None, "Scheduling priority changed.", None)
            }
            Handoff => {
                if in_flight(db, w)? {
                    return Err(Error::conflict(
                        "Pause this work and wait for its current turn to stop before handing off.",
                    )
                    .into());
                }
                let e = ledger::replace(
                    db,
                    w,
                    "Fresh owner requested. Reconcile the current files, commitments and latest decisions before continuing.",
                )?;
                effects.listed.push((w.task, w.owner));
                Ok(e)
            }
            Pause | Stop => {
                if self.kind == Pause {
                    w.require_live()?;
                }
                let running = effects.interrupt(db, w)?;
                let stopped = self.kind == Stop;
                set_state(db, w, if stopped { "stopped" } else { "paused" })?;
                if stopped {
                    db.execute("UPDATE inbox_delivery SET state='cancelled' WHERE outcome_id=?1 AND state='waiting'", [w.id])?;
                    db.execute("UPDATE inbox_member SET active=0 WHERE outcome_id=?1", [w.id])?;
                    db.execute("DELETE FROM inbox_watch WHERE watcher=?1 OR target=?1", [w.id])?;
                    db.execute("DELETE FROM inbox_question_link WHERE (sender=?1 OR recipient=?1) AND reply IS NULL", [w.id])?;
                    db.execute("UPDATE inbox_decision SET superseded=1 WHERE outcome_id=?1 AND answer_id IS NULL", [w.id])?;
                } else {
                    db.execute(
                        "UPDATE inbox_outcome SET paused_by=?2,resume_turn=?3 WHERE id=?1",
                        params![w.id, self.outcome_id, running],
                    )?;
                }
                event(
                    db,
                    w,
                    "control",
                    None,
                    if stopped {
                        "Stopped. Existing files and prior effects remain."
                    } else {
                        "Paused. No new work will start."
                    },
                    None,
                )
            }
            Resume => {
                if !matches!(w.state.as_str(), "paused" | "recovery") || in_flight(db, w)? {
                    return Err(invalid_state().into());
                }
                let (held, interrupted, ready): (Option<i64>, bool, bool) = db.query_row(
                    "SELECT paused_by,resume_turn,EXISTS(SELECT 1 FROM inbox_event WHERE id=o.result_id AND stale=0)
                     FROM inbox_outcome o WHERE o.id=?1",
                    [w.id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )?;
                if held.is_some_and(|id| id != self.outcome_id) {
                    return Err(Error::conflict(
                        "Resume the goal or project that paused this work first.",
                    )
                    .into());
                }
                let needs_turn = interrupted || w.state == "recovery";
                set_state(db, w, if ready && !needs_turn { "ready" } else { "active" })?;
                db.execute(
                    "UPDATE inbox_outcome SET paused_by=NULL,resume_turn=0 WHERE id=?1",
                    [w.id],
                )?;
                db.execute(
                    "UPDATE inbox_delivery SET revision=?2 WHERE outcome_id=?1 AND state='waiting'",
                    params![w.id, w.revision],
                )?;
                let e = event(
                    db,
                    w,
                    "control",
                    None,
                    "Resume from the current checkpoint. Inspect prior effects and any interrupted work before proceeding.",
                    None,
                )?;
                if needs_turn {
                    queue(db, w, e, "resume")?;
                }
                Ok(e)
            }
            Steer | Answer => {
                if self.kind == Answer {
                    w.require_live()?;
                } else if w.state == "accepted" {
                    w.state = "active".into();
                }
                effects.interrupt(db, w)?;
                let state = if w.live() { "active".to_owned() } else { w.state.clone() };
                set_state(db, w, &state)?;
                db.execute(
                    "UPDATE inbox_delivery SET revision=?2 WHERE outcome_id=?1 AND state='waiting'",
                    params![w.id, w.revision],
                )?;
                if w.state == "paused" {
                    db.execute("UPDATE inbox_outcome SET resume_turn=1 WHERE id=?1", [w.id])?;
                }
                let answer = self.kind == Answer;
                let source = if answer { self.decision_id } else { self.result_id };
                let e =
                    event(db, w, if answer { "answer" } else { "correction" }, None, text, source)?;
                if answer && db.execute("UPDATE inbox_decision SET answer_id=?3 WHERE outcome_id=?1 AND event_id=?2 AND answer_id IS NULL AND superseded=0", params![w.id, self.decision_id, e])? != 1 {
                    return Err(invalid_state().into());
                }
                actions::invalidate(db, w, e, true, effects)?;
                actions::notify(db, w, e, false)?;
                if w.live() {
                    queue(
                        db,
                        w,
                        e,
                        if self.project_wide && w.id != self.outcome_id { "wake" } else { "user" },
                    )?;
                }
                Ok(e)
            }
        }
    }
}

fn in_flight(db: &Connection, w: &Work) -> Outcome<bool> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM inbox_delivery WHERE outcome_id=?1 AND state IN ('sending','accepted'))", [w.id], |r| r.get(0))?)
}

impl Effects {
    pub fn interrupt(&mut self, db: &Connection, w: &Work) -> Outcome<bool> {
        let current: Option<String> = db
            .query_row(
                "SELECT id FROM inbox_delivery WHERE outcome_id=?1
            AND session_id=?2 AND state IN ('sending','accepted')",
                params![w.id, w.owner.get()],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(prompt) = current {
            if !self.stop.iter().any(|(id, attempt)| *id == w.owner && attempt.as_ref() == prompt) {
                self.stop.push((w.owner, prompt.into()));
            }
            return Ok(true);
        }
        Ok(false)
    }
}

fn set_state(db: &Transaction<'_>, w: &mut Work, state: &str) -> Outcome<()> {
    db.execute(
        "UPDATE inbox_outcome SET revision=revision+1,state=?2 WHERE id=?1",
        params![w.id, state],
    )?;
    w.state = state.to_owned();
    w.revision += 1;
    Ok(())
}
