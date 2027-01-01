//! Holding a message until the lead has it.
//!
//! There is one keeper for each message. It sleeps until the task, the files or
//! the person give it something to do.
//!
//! **At most once.** The exact request to the lead is saved before it is made.
//! The journal of leads answers the same request with the same receipt, and
//! refuses to run one again that was cut off. Everything after that is a
//! question to our own database: a prompt is saved before an agent can see it,
//! so a message without one was not sent, and one that has it belongs to the
//! conversation, which tells what became of it.

use super::{Starts, request::File, request::message};
use base::{Result, SessionId, TaskId, Topic};
use serde_json::{Value, json};
use std::{future::pending, time::Duration};
use store::OptionalExtension;
use tokio::time::Instant;
use work::HeldStart;

/// Without another file for this long, nobody uploads them any more.
const FILES: Duration = Duration::from_secs(600);
/// An agent that does not say what it offers is believed to offer it.
const CHOICE: Duration = Duration::from_secs(5);

enum Next {
    /// Look again at what is there now.
    Look,
    /// Nothing to do until something changes.
    Wait,
    /// The files are not there yet.
    Files,
}

impl Starts {
    /// Look after the message of this task, unless that is being done.
    pub(super) fn keep(&self, task: TaskId) {
        if !self.0.kept.lock().insert(task) {
            return;
        }
        let starts = self.clone();
        self.0.options.life.spawn(async move {
            let _kept = Kept(&starts, task);
            if let Err(error) = Box::pin(starts.look_after(task)).await {
                // Only the database fails like this. The next start goes on.
                tracing::error!(?error, %task, "a message is not looked after any more");
            }
        });
    }

    async fn look_after(&self, task: TaskId) -> Result<()> {
        let options = &self.0.options;
        // Before the first look, so that nothing is missed in between.
        let mut changes = options.bus.subscribe();
        let mut arrivals = options.attachments.arrivals();
        let mut patience = Instant::now() + FILES;
        loop {
            arrivals.mark_unchanged();
            let Some(held) = options.work.held_start(task).await? else { return Ok(()) };
            let next = match held.session {
                _ if held.failed => Next::Wait,
                None => {
                    if let Err(error) = self.converse(task).await {
                        options.work.fail_start(task, error.message()).await?;
                    }
                    Next::Look
                }
                Some(session) if held.ready => {
                    Box::pin(self.hand_over(task, session, held)).await?
                }
                Some(_) => Next::Wait,
            };
            let missing = match next {
                Next::Look => continue,
                Next::Wait => {
                    patience = Instant::now() + FILES;
                    false
                }
                Next::Files => true,
            };
            let give_up = async {
                if missing { tokio::time::sleep_until(patience).await } else { pending().await }
            };
            tokio::select! {
                // Its project can be archived and brought back meanwhile.
                _ = changes.wait(|topic| [Topic::Task(task), Topic::Projects].contains(&topic)) => {}
                _ = arrivals.changed(), if missing => patience = Instant::now() + FILES,
                () = give_up => {
                    let message = "Not every file arrived. Try again and attach them once more.";
                    options.work.fail_start(task, message).await?;
                }
            }
        }
    }

    /// The workspace is there. Start the lead with the message.
    async fn hand_over(&self, task: TaskId, session: SessionId, held: HeldStart) -> Result<Next> {
        let options = &self.0.options;
        let request = match held.handover {
            Some(saved) => saved,
            None => {
                let text = match self.composed(session, &held).await {
                    Ok(Some(text)) => text,
                    Ok(None) => return Ok(Next::Files),
                    Err(error) => {
                        options.work.fail_start(task, error.message()).await?;
                        return Ok(Next::Look);
                    }
                };
                let checked = options.sessions.check_choice(session);
                if let Ok(Err(error)) = tokio::time::timeout(CHOICE, checked).await {
                    options.work.fail_start(task, error.message()).await?;
                    return Ok(Next::Look);
                }
                let request = self.request(task, session, &held, text).await?;
                match options.work.hand_over_start(task, request.to_string()).await? {
                    Some(request) => request,
                    None => return Ok(Next::Look),
                }
            }
        };
        let request: Value = serde_json::from_str(&request)?;
        let command = request["command"].clone();
        let Err(error) = options.leads.run(None, serde_json::from_value(request)?).await else {
            options.work.finish_start(task).await?;
            return Ok(Next::Look);
        };
        if options.life.ended() {
            // It goes on at the next start, with the same request.
            return Ok(Next::Wait);
        }
        tracing::warn!(?error, %task, "a message did not start its lead");
        if !error.has_code("stale-plan") && self.was_told(task, session, command).await? {
            options.work.finish_start(task).await?;
        } else if error.has_code("unconfirmed") {
            // An earlier run was cut off in the middle of it.
            options.work.renew_start(task).await?;
        } else {
            options.work.fail_start(task, error.message()).await?;
        }
        Ok(Next::Look)
    }

    /// The text with links to its files. `None` until all of them are there.
    async fn composed(&self, session: SessionId, held: &HeldStart) -> Result<Option<String>> {
        let files: Vec<File> = serde_json::from_str(&held.files)?;
        let wanted = files.iter().map(|file| (file.name.clone(), file.size)).collect();
        let paths = match files.is_empty() {
            true => vec![],
            false => self.0.options.attachments.find(session, wanted).await?,
        };
        let names = files.into_iter().map(|file| file.name);
        let files: Option<Vec<_>> =
            names.zip(paths).map(|(name, path)| Some((name, path?))).collect();
        Ok(files.map(|files| message(&held.text, &files)))
    }

    /// As `POST /leads` takes it. Each try is a request of its own.
    async fn request(
        &self,
        task: TaskId,
        session: SessionId,
        held: &HeldStart,
        text: String,
    ) -> Result<Value> {
        let lead = self.0.options.store.read(move |db| {
            let sql = "SELECT revision FROM lead WHERE task_id = ?1";
            Ok(db.query_row(sql, [task.get()], |row| row.get::<_, u32>(0)).optional()?)
        });
        // The task got its lead without the message: a try that failed half way,
        // or a person who did not wait.
        let lead = lead.await?.filter(|_| held.attempt > 1);
        let command = match lead {
            Some(_) => json!({ "action": "tell", "text": text, "mode": "auto" }),
            None => json!({
                "action": "start", "session": session, "brief": text,
                "limits": { "integrate": true },
            }),
        };
        Ok(json!({
            "requestId": format!("{}:start:{}", held.request, held.attempt),
            "task": task,
            "revision": lead.unwrap_or_default(),
            "command": command,
        }))
    }

    /// Whether the conversation has the message although its request failed.
    async fn was_told(&self, task: TaskId, session: SessionId, command: Value) -> Result<bool> {
        let read = self.0.options.store.read(move |db| {
            if let Some(text) = command["text"].as_str() {
                let sql = "SELECT EXISTS (SELECT 1 FROM lead_reply r JOIN start s ON s.task_id = r.lead_id
                           WHERE r.lead_id = ?1 AND r.created >= s.created_at
                             AND r.asked = substr(?2, 1, length(r.asked)))";
                return Ok(db.query_row(sql, (task.get(), text), |row| row.get(0))?);
            }
            // The first prompt of a person after the lead was made is this one:
            // others wait until the lead has been told.
            let sql = "SELECT EXISTS (SELECT 1 FROM lead l JOIN prompt p ON p.session_id = ?2
                       WHERE l.task_id = ?1 AND p.origin = 'person'
                         AND p.created_at >= json_extract(l.plan, '$.started'))";
            Ok(db.query_row(sql, [task.get(), session.get()], |row| row.get(0))?)
        });
        read.await
    }
}

/// However the keeper ends, another one may take its place.
struct Kept<'a>(&'a Starts, TaskId);
impl Drop for Kept<'_> {
    fn drop(&mut self) {
        self.0.0.kept.lock().remove(&self.1);
    }
}
