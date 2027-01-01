//! Closing tasks: stopping their work and giving back their checkouts.

mod preview;
mod release;
mod request;

pub use preview::{ClosePreview, Kept};

use crate::{
    Work,
    checkout::pool,
    held,
    task::{FinishRequest, Issue, Row, State, Task},
    work::Alone,
};
use base::{Error, Millis, ResourceKind, Result, SessionId, TaskId};
use futures_util::future::join_all;
use release::Fate;
use store::{OptionalExtension, params};
use tokio::sync::oneshot;

/// What a person agreed to lose by closing a task.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Consent {
    /// Whatever still runs may be stopped.
    pub stop: bool,
    /// How many running apps the person knew of. More than that is refused.
    pub apps: Option<usize>,
}

/// On whose word a task is closed.
#[derive(Clone, Debug)]
enum Because {
    Person(Consent),
    /// With its project, which may be archived.
    Deletion(Consent),
    /// The conversation that created it as a temporary one.
    Creator(SessionId),
    /// A conversation asked for its own task to be closed after it.
    Asked(FinishRequest),
}

impl Work {
    /// Close a task. Returns once that is certain to happen, or says why not;
    /// the task is then `finishing` until everything has stopped, which
    /// [`Work::settled`] waits for. Closing a closed task does nothing.
    ///
    /// Fails with `running-work` if something runs that `consent` does not
    /// cover. Uncommitted files need no consent, because they are kept.
    pub async fn finish_task(&self, id: TaskId, consent: Consent) -> Result<Task> {
        self.finish(id, Because::Person(consent)).await?;
        Ok(Task::from(&self.row(id).await?))
    }

    /// Close a temporary task for the conversation that created it. Refused if
    /// anything runs or is not committed, or if a person chose to keep it open.
    pub async fn finish_temporary(&self, id: TaskId, creator: SessionId) -> Result<Task> {
        self.finish(id, Because::Creator(creator)).await?;
        Ok(Task::from(&self.row(id).await?))
    }

    pub(crate) async fn close_for_deletion(&self, id: TaskId, consent: Consent) -> Result<()> {
        self.finish(id, Because::Deletion(consent)).await?;
        let row = self.wait_until_settled(id).await?;
        match row.issue {
            _ if row.state == State::Finished => Ok(()),
            Some(issue) => Err(Error::conflict(issue.message()).code("close-failed")),
            None => Err(Error::conflict("A task was opened again.").code("active-tasks")),
        }
    }

    /// The first part answers the caller, the second goes on without them.
    async fn finish(&self, id: TaskId, because: Because) -> Result<()> {
        let (reply, answer) = oneshot::channel();
        let work = self.clone();
        self.0.life.spawn(async move {
            let claimed = Box::pin(work.claim_to_finish(id, &because)).await;
            let (answer, alone) = match claimed {
                Ok(alone) => (Ok(()), alone),
                Err(error) => (Err(error), None),
            };
            // The caller may be gone. The task is closed all the same.
            let _ = reply.send(answer);
            if let Some(alone) = alone {
                Box::pin(work.clean_up(id, alone)).await;
            }
        });
        answer.await.map_err(|_| Error::unavailable("Elevenex is closing.").code("closing"))?
    }

    /// Decide whether the task may be closed, and make it so that nothing new
    /// begins in it. `None` if somebody else already did.
    async fn claim_to_finish(&self, id: TaskId, because: &Because) -> Result<Option<Alone>> {
        let row = self.row(id).await?;
        if matches!(row.state, State::Finished | State::Finishing) {
            return Ok(None);
        }
        if !matches!(because, Because::Deletion(_)) {
            row.check_project()?;
        }
        self.check_running(&row, because)?;
        if let Because::Creator(creator) = because
            && (!row.temporary || row.created_by != Some(*creator) || row.state != State::Ready)
        {
            return Err(needs_person());
        }
        let turn = self.0.turn(id);
        // Preparing stops where it is.
        turn.called_off.send_modify(|waiting| *waiting += 1);
        let alone = turn.clone().alone();
        let alone = tokio::time::timeout(self.0.limits.git_action, alone).await;
        turn.called_off.send_modify(|waiting| *waiting -= 1);
        let claimed = match alone {
            Ok(alone) => {
                self.claim_alone(id, because).await.map(|claimed| claimed.then_some(alone))
            }
            Err(_) => Err(Error::conflict("A commit or push is still running in this task.")
                .code("git-running")),
        };
        if !matches!(claimed, Ok(Some(_))) {
            self.begin(id);
        }
        claimed
    }

    async fn claim_alone(&self, id: TaskId, because: &Because) -> Result<bool> {
        // A writer holding the task open can still save changes while we wait.
        if let Because::Creator(creator) = because {
            self.check_temporary(&self.row(id).await?, *creator).await?;
        }
        let expected = because.clone();
        let write = self.0.store.write(move |db| {
            let row = Row::load(db, id)?;
            if matches!(row.state, State::Finished | State::Finishing) {
                return Ok(None);
            }
            match &expected {
                Because::Asked(request) => {
                    // Withdrawn, replaced, or the task needs a person now.
                    if row.finish_request.as_ref() != Some(request) || row.state != State::Ready {
                        return Ok(None);
                    }
                }
                Because::Creator(creator) => {
                    if !row.temporary
                        || row.created_by != Some(*creator)
                        || row.state != State::Ready
                        || row.finish_request.is_some()
                    {
                        return Err(needs_person().into());
                    }
                    // Idle sessions can have paused or undelivered prompts.
                    // Check in the same transaction that fences new activity.
                    if db
                        .prepare_cached(
                            "SELECT 1 FROM task WHERE id=?1 AND (draft<>'' OR EXISTS (
                            SELECT 1 FROM session s JOIN prompt p ON p.session_id=s.id
                            WHERE s.task_id=?1 AND s.archived_at IS NULL AND p.body IS NOT NULL))",
                        )?
                        .exists([id.get()])?
                    {
                        return Err(Error::conflict("There is unsent work in this task.")
                            .code("running-work")
                            .into());
                    }
                }
                _ => {}
            }
            // Only a release by the creator remains temporary. An explicit
            // close by the person must never be undone by automatic dispatch.
            db.execute(
                "UPDATE task SET state = 'finishing', issue = NULL, finish_request = NULL,
                        updated_at = ?2, step = NULL, temporary = ?3 WHERE id = ?1",
                params![id.get(), Millis::now().0, matches!(expected, Because::Creator(_))],
            )?;
            Ok(Some(row))
        });
        let Some(before) = write.await? else { return Ok(false) };
        // From here on nothing can start in the checkout. What did so in the
        // last moment was not part of what the person agreed to.
        if let Err(error) = self.check_running(&before, because) {
            self.undo_claim(before).await?;
            return Err(error);
        }
        self.0.announce(id);
        Ok(true)
    }

    async fn undo_claim(&self, before: Row) -> Result<()> {
        let write = self.0.store.write(move |db| {
            let issue = before.issue.map(|issue| serde_json::to_string(&issue)).transpose()?;
            let request = before.finish_request.map(|request| serde_json::to_string(&request));
            db.execute(
                "UPDATE task SET state = ?2, step = ?3, issue = ?4, finish_request = ?5, temporary = ?6
                 WHERE id = ?1 AND state = 'finishing'",
                params![
                    before.id.get(),
                    before.state.as_str(),
                    before.step.map(crate::Step::as_str),
                    issue,
                    request.transpose()?,
                    before.temporary,
                ],
            )?;
            Ok(())
        });
        write.await
    }

    /// Whether everything that runs now is covered.
    fn check_running(&self, row: &Row, because: &Because) -> Result<()> {
        let running = self.running(row.id);
        let consent = match because {
            Because::Person(consent) | Because::Deletion(consent) => *consent,
            Because::Creator(_) => {
                if self.0.resources().iter().any(|resource| {
                    matches!(resource.kind(), ResourceKind::Browser | ResourceKind::Background)
                        && resource.running(row.id) > 0
                }) {
                    return Err(
                        Error::conflict("This workspace is still in use.").code("running-work")
                    );
                }
                Consent::default()
            }
            Because::Asked(request) => {
                let session = SessionId::from_row(request.session);
                if self.0.hooks().is_some_and(|hooks| !hooks.conversations.is_idle(session)) {
                    // It has begun another turn. It will be idle again.
                    return Err(
                        Error::conflict("The conversation is still working.").code("still-working")
                    );
                }
                Consent { stop: request.stop, apps: None }
            }
        };
        if consent.stop && consent.apps.is_some_and(|known| running.apps > known) {
            return Err(
                Error::conflict("More apps are running than you were shown.").code("apps-changed")
            );
        }
        if running.any() && !consent.stop {
            return Err(Error::conflict(format!("{running} still running in this task."))
                .code("running-work"));
        }
        Ok(())
    }

    /// Everything after the decision. Repeated from the start after a crash,
    /// so each part first looks whether it is done.
    pub(crate) async fn clean_up(&self, id: TaskId, alone: Alone) {
        self.unfollow(id).await;
        if let Err(error) = self.stop_resources(id).await {
            tracing::warn!(?error, task = %id, "a task could not be closed");
            let issue = Issue::Close { reason: error.message().to_owned() };
            self.fail(id, State::Finishing, issue).await;
            return;
        }
        self.0.reach("stopped").await;
        match Box::pin(self.release(id)).await {
            Ok(fate) => {
                self.0.reach("released").await;
                if let Err(error) = self.record_finished(id, fate).await {
                    tracing::error!(?error, task = %id, "a closed task was not recorded");
                }
            }
            // Only the database can fail here. The next start tries again.
            Err(error) => tracing::error!(?error, task = %id, "a task is still being closed"),
        }
        drop(alone);
    }

    pub(crate) async fn stop_resources(&self, id: TaskId) -> Result<()> {
        let limit = self.0.limits.stop;
        let stops = self.0.resources().iter().map(|resource| async move {
            tokio::time::timeout(limit, resource.stop(id)).await.unwrap_or_else(|_| {
                let what = match resource.kind() {
                    ResourceKind::Conversations => "A conversation",
                    ResourceKind::Terminals => "A terminal",
                    ResourceKind::Apps => "An app",
                    ResourceKind::Browser => "The browser",
                    ResourceKind::Background => "Something in the background",
                };
                Err(Error::timeout(format!("{what} did not stop in time.")))
            })
        });
        // All of them, also when one fails: the person is told once.
        join_all(stops).await.into_iter().collect()
    }
    pub(crate) fn resume_resources(&self, id: TaskId) {
        self.0.resources().iter().for_each(|resource| resource.resume(id));
    }

    async fn record_finished(&self, id: TaskId, fate: Fate) -> Result<()> {
        let write = self.0.store.write(move |db| {
            let now = Millis::now().0;
            let row = Row::load(db, id)?;
            let last: Option<i64> = db.query_row(
                "SELECT max(finished_at) FROM task WHERE finished_at IS NOT NULL",
                [],
                |row| row.get(0),
            )?;
            let slot = row.worktree.map(base::WorktreeId::get);
            let (keep, issue) = match &fate {
                Fate::Kept(reason) if row.worktree.is_some() => {
                    (true, Some(Issue::Kept { reason: reason.clone() }))
                }
                _ => (false, None),
            };
            let issue = issue.map(|issue| serde_json::to_string(&issue)).transpose()?;
            let changed = db.execute(
                "UPDATE task SET state = 'finished', step = NULL, issue = ?2,
                        external = 0, finish_request = NULL, finished_at = ?3, updated_at = ?4,
                        worktree_id = CASE WHEN ?5 THEN worktree_id END
                 WHERE id = ?1 AND state = 'finishing'",
                // Unique, also when the clock was set back: pages end at one.
                params![id.get(), issue, now.max(last.map_or(0, |last| last + 1)), now, keep],
            )?;
            if changed == 0 {
                return Ok(false);
            }
            held::drop_with(db, id)?;
            match fate {
                Fate::Free(commit) => {
                    db.execute(
                        "UPDATE worktree SET rest_commit = ?2, building = 0, used_at = ?3
                         WHERE id = ?1",
                        params![slot, commit.to_string(), now],
                    )?;
                }
                Fate::Gone => {
                    db.execute("DELETE FROM worktree WHERE id = ?1", [slot])?;
                }
                Fate::Kept(_) | Fate::Nothing => {}
            }
            Ok(true)
        });
        if write.await? {
            self.0.announce(id);
        }
        Ok(())
    }

    /// Wait until a task is neither being prepared nor being closed. Returns it
    /// as it is then, or as it is when `limit` has passed.
    pub async fn settled(&self, id: TaskId, limit: std::time::Duration) -> Result<Task> {
        match tokio::time::timeout(limit, self.wait_until_settled(id)).await {
            Ok(row) => Ok(Task::from(&row?)),
            Err(_) => self.task(id).await,
        }
    }

    async fn wait_until_settled(&self, id: TaskId) -> Result<Row> {
        let mut feed = self.0.bus.subscribe();
        loop {
            let row = self.row(id).await?;
            if !matches!(row.state, State::Preparing | State::Finishing) {
                return Ok(row);
            }
            feed.wait(|topic| topic == base::Topic::Task(id)).await;
        }
    }

    /// Open a closed task again where it was: in the checkout it kept, or on
    /// its branch in another one. Its conversations are still there.
    pub async fn reopen_task(&self, id: TaskId) -> Result<Task> {
        self.reopen(id, None).await
    }

    /// Resume only a task its creator gave back. Keep the same ownership
    /// through repeated release and resume cycles, including after a restart.
    pub async fn reopen_temporary(&self, id: TaskId, creator: SessionId) -> Result<Task> {
        self.reopen(id, Some(creator)).await
    }

    async fn reopen(&self, id: TaskId, creator: Option<SessionId>) -> Result<Task> {
        let work = self.clone();
        self.detached(async move {
            let write = work.0.store.write(move |db| {
                let row = Row::load(db, id)?;
                row.check_project()?;
                if row.finished_at.is_none() {
                    return Ok(false);
                }
                if creator.is_some() && (!row.temporary || row.created_by != creator) {
                    return Err(needs_person().into());
                }
                let mut setup = row.setup.clone();
                setup.plan = None;
                if row.start_commit.is_some() {
                    setup.start = crate::setup::Start::back(&row);
                }
                // Another task may have the branch by now. Preparing tells.
                let branch = match &row.branch {
                    // Its own files say which branch they belong to.
                    Some(branch) if row.has_arrived() => {
                        pool::note_branch(db, id, &row.common_dir, Some(branch))?;
                        branch.as_str()
                    }
                    Some(branch) => {
                        let holder = pool::claimant(db, &row.common_dir, branch, Some(id))?;
                        if holder.is_some() { "" } else { branch }
                    }
                    None => "",
                };
                db.execute(
                    "UPDATE task SET state = 'preparing', step = 'queued', issue = NULL,
                            finished_at = NULL, setup = ?2, branch = ?3, updated_at = ?4, temporary = ?5
                     WHERE id = ?1",
                    params![id.get(), serde_json::to_string(&setup)?, branch, Millis::now().0, creator.is_some()],
                )?;
                Ok(true)
            });
            if write.await? {
                work.0.announce(id);
                work.begin(id);
            }
            Ok(())
        })
        .await?;
        Ok(Task::from(&self.row(id).await?))
    }

    /// Its creator can no longer close a temporary task.
    pub async fn keep_open(&self, id: TaskId) -> Result<Task> {
        let write = self.0.store.write(move |db| {
            let row = Row::load(db, id)?;
            if matches!(row.state, State::Finished | State::Finishing) {
                return Err(Error::conflict("This task is closing or already closed.")
                    .code("task-closed")
                    .into());
            }
            let changed: Option<i64> = db
                .query_row(
                    "UPDATE task SET temporary = 0, updated_at = ?2
                     WHERE id = ?1 AND temporary = 1 RETURNING id",
                    params![id.get(), Millis::now().0],
                    |row| row.get(0),
                )
                .optional()?;
            Ok((Row::load(db, id)?, changed.is_some()))
        });
        let (row, changed) = write.await?;
        if changed {
            self.0.announce(id);
        }
        Ok(Task::from(&row))
    }
}

fn needs_person() -> Error {
    Error::conflict(
        "Only the conversation that created a temporary task can close it without asking a person.",
    )
    .code("finish-needs-person")
}
