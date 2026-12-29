//! Changing how a conversation goes on: settings, its harness, its past.

use super::{Actor, Done, Reply, agent::Agent, guarded, queue::Waiting, within};
use crate::{
    PromptState, Receipt, Settings, SettingsChange, choice::UsedSettings, prompt::NewPrompt,
};
use base::{Error, Result, Topic};
use harness::{Cut, Fork, ItemId, Json, Saved, UNRESTRICTED};
use parking_lot::Mutex;
use std::{sync::Arc, time::Duration};
use store::{Outcome, Transaction, params};

/// Copying a long conversation.
const COPY: Duration = Duration::from_secs(60);

/// A change on its way to the running agent.
pub(super) struct Applying {
    /// What the agent uses so far. It takes a change in steps.
    used: Arc<Mutex<Settings>>,
    pub changes_modes: bool,
    reply: Option<Reply<Settings>>,
}

/// Replacing an earlier prompt, which cuts off everything after it.
pub(super) struct Rewrite {
    item: ItemId,
    new: NewPrompt,
    forking: bool,
    pub reply: Reply<Receipt>,
}

impl Actor {
    pub(super) async fn configure(
        &mut self,
        change: SettingsChange,
        expected: Option<i64>,
        reply: Reply<Settings>,
    ) {
        if self.change.is_some() {
            return self.changes.push_back((change, expected, reply));
        }
        let before = self.facts.settings.clone();
        if let Err(error) = self.writable().and_then(|()| current(&before, expected)) {
            return self.answer(reply, Err(error));
        }
        let after = before.with(&change);
        if after.same(&before) {
            return self.answer(reply, Ok(before));
        }
        if let Err(error) = self.save_settings(after.clone()).await {
            return self.answer(reply, Err(error));
        }
        if self.agent.is_ready() {
            self.apply(before, Some(reply));
        } else {
            // It starts with these, or gets them as soon as it runs.
            self.answer(reply, Ok(after));
        }
    }

    async fn save_settings(&mut self, settings: Settings) -> Result<()> {
        let (id, saved) = (self.id, settings.clone());
        self.hub.store.write(move |db| save(db, id.get(), &saved)).await?;
        self.facts.settings = settings;
        self.publisher.listed();
        Ok(())
    }

    /// Bring the running agent from `before` to the current settings. No turn
    /// starts until it is done.
    pub(super) fn apply(&mut self, before: Settings, reply: Option<Reply<Settings>>) {
        let Some(talk) = self.agent.talk().cloned() else { return };
        let (now, limit) = (self.facts.settings.clone(), self.hub.limits.send);
        let changes_modes =
            before.plan != now.plan || before.permission_mode != now.permission_mode;
        if before.permission_mode != now.permission_mode {
            // Both the chat stream and MCP read this first. Keep the confirmed
            // mode until acknowledgement, but revoke Full auto immediately.
            self.reported.permission_mode =
                before.permission_mode.clone().filter(|mode| mode != UNRESTRICTED);
        }
        let used = Arc::new(Mutex::new(before));
        self.change = Some(Applying { used: used.clone(), changes_modes, reply });
        self.calls.spawn(async move {
            let call = guarded(async {
                let before = used.lock().clone();
                if before.selection != now.selection {
                    talk.select(now.selection.clone()).await?;
                    used.lock().selection = now.selection;
                }
                if before.plan != now.plan {
                    talk.set_plan(now.plan).await?;
                    used.lock().plan = now.plan;
                }
                if let Some(mode) = now.permission_mode
                    && before.permission_mode.as_ref() != Some(&mode)
                {
                    talk.set_permission_mode(mode.clone()).await?;
                    used.lock().permission_mode = Some(mode);
                }
                Ok(())
            });
            Done::Applied(within(limit, call).await)
        });
    }

    /// The change is in effect, or will be when the agent starts again.
    pub(super) fn settled(&mut self, applying: Applying) {
        if let Some(reply) = applying.reply {
            self.answer(reply, Ok(self.facts.settings.clone()));
        }
    }

    pub(super) async fn applied(&mut self, result: Result<()>) {
        let Some(applying) = self.change.take() else { return };
        let modes_applied = result.is_ok() && applying.changes_modes;
        match result {
            Ok(()) => {
                if applying.changes_modes {
                    // Adapters need not echo our own changes. A report from
                    // before the switch must no longer override the choice.
                    self.reported.permission_mode = None;
                    self.reported.plan = None;
                }
                self.settled(applying);
            }
            Err(error) => {
                tracing::warn!(session = %self.id, ?error, "the agent did not take new settings");
                if self.occupied() {
                    // It keeps working with what it has. Say so instead of
                    // showing a setting that is not in effect.
                    let revision = self.facts.settings.revision + 1;
                    let back = Settings { revision, ..applying.used.lock().clone() };
                    if let Err(error) = self.save_settings(back.clone()).await {
                        self.facts.settings = back;
                        tracing::error!(session = %self.id, ?error, "could not restore settings");
                    }
                    if let Some(reply) = applying.reply {
                        self.answer(reply, Err(error));
                    }
                } else {
                    // Nothing is lost by starting it again with them.
                    self.close_agent();
                    self.settled(applying);
                }
            }
        }
        // A no-op or a stale edit may complete immediately. Drain those too,
        // so a queued revocation takes effect before we answer any tools.
        while self.change.is_none()
            && let Some((change, expected, reply)) = self.changes.pop_front()
        {
            self.configure(change, expected, reply).await;
        }
        if modes_applied {
            self.approve_permissions().await;
        }
    }

    /// The agent says what it uses. A mode it left or entered by itself, like
    /// plan mode once the plan is approved, also holds for its next start.
    pub(super) async fn agent_uses(&mut self, news: SettingsChange) {
        let merge = &mut self.reported;
        merge.model = news.model.clone().or(merge.model.take());
        merge.effort = news.effort.clone().or(merge.effort.take());
        merge.fast = news.fast.or(merge.fast);
        if self.facts.managed.is_some() {
            // A provider report is never authority to alter a managed grant.
            return;
        }
        // Startup can still be reporting the old mode after a person has
        // changed it. The new choice will be applied when the agent is ready.
        let settings = &self.facts.settings;
        let starting = matches!(&self.agent, Agent::Starting { with, .. }
            if with.plan != settings.plan || with.permission_mode != settings.permission_mode);
        if !starting && !self.change.as_ref().is_some_and(|change| change.changes_modes) {
            merge.plan = news.plan.or(merge.plan);
            merge.permission_mode = news.permission_mode.clone().or(merge.permission_mode.take());
            let modes = SettingsChange {
                plan: news.plan,
                permission_mode: news.permission_mode,
                ..SettingsChange::default()
            };
            let after = self.facts.settings.with(&modes);
            if !after.same(&self.facts.settings)
                && let Err(error) = self.save_settings(after).await
            {
                tracing::error!(session = %self.id, ?error, "could not save the agent's mode");
            }
        }
    }

    /// Give a conversation that has not started to another harness.
    pub(super) async fn choose(
        &mut self,
        harness: String,
        start: UsedSettings,
    ) -> Result<Settings> {
        self.writable()?;
        if self.facts.started {
            return Err(Error::conflict(
                "This conversation has started. Choose another agent in a new one.",
            )
            .code("harness-locked"));
        }
        if self.sending.is_some() || self.turn.is_some() || !self.queue.is_empty() {
            return Err(Error::conflict("A message is already on its way.").code("session-busy"));
        }
        let chosen = self.hub.harness(&harness)?.clone();
        let settings = Settings {
            revision: self.facts.settings.revision + 1,
            selection: start.selection,
            permission_mode: start.permission_mode,
            plan: self.facts.settings.plan && chosen.info().can.plan,
        };
        let (id, saved) = (self.id, settings.clone());
        self.hub
            .store
            .write(move |db| {
                save(db, id.get(), &saved)?;
                db.prepare_cached(
                    "UPDATE session SET harness = ?2, native_id = NULL, native_state = NULL,
                            cwd = NULL WHERE id = ?1",
                )?
                .execute(params![id.get(), harness])?;
                Ok(())
            })
            .await?;
        // Nothing was said to it, so there is nothing to save.
        if !self.agent.is_off() {
            self.kill("The conversation moved to another agent.").await;
        }
        self.tail.reset();
        self.facts.harness = chosen.info().id.to_owned();
        self.harness = chosen;
        self.facts.native_id = None;
        self.facts.settings = settings.clone();
        self.reported = harness::Settings::default();
        self.quota = None;
        self.catalog = None;
        self.publisher.listed();
        Ok(settings)
    }

    pub(super) async fn edit(&mut self, item: ItemId, new: NewPrompt, reply: Reply<Receipt>) {
        let early = self.hub.store.read({
            let new = new.clone();
            move |db| new.earlier(db)
        });
        let idle = !self.occupied()
            && self.sending.is_none()
            && self.queue.is_empty()
            && self.rewrite.is_none();
        let refusal = match early.await {
            Ok(Some(receipt)) => return self.answer(reply, Ok(receipt)),
            Err(error) => Err(error),
            Ok(None) if !self.harness.info().can.fork => {
                Err(crate::choice::unsupported(self.harness.info()))
            }
            Ok(None) if !idle => Err(Error::conflict(
                "Wait until the agent has finished and nothing is queued before editing.",
            )
            .code("session-busy")),
            Ok(None) if self.facts.saved().is_none() || !self.facts.started => {
                Err(Error::conflict("There is nothing to edit yet.").code("not-started"))
            }
            Ok(None) => self.writable(),
        };
        if let Err(error) = refusal {
            return self.answer(reply, Err(error));
        }
        // The agent holds the history that is about to change.
        self.close_agent();
        self.rewrite = Some(Rewrite { item, new, forking: false, reply });
    }

    pub(super) fn step_rewrite(&mut self) -> bool {
        let Some(rewrite) = self.rewrite.as_mut().filter(|rewrite| !rewrite.forking) else {
            return false;
        };
        let Some(from) = self.facts.saved().filter(|_| self.agent.is_off()) else { return false };
        rewrite.forking = true;
        let (hub, harness, task) = (self.hub.clone(), self.harness.clone(), self.facts.task);
        let cut = Cut::Before(rewrite.item.clone());
        self.chores.spawn(async move {
            let fork = guarded(async {
                let cwd = hub.place(task).await?.cwd;
                harness.fork(Fork { from, cut, cwd }).await
            });
            Done::Forked(within(COPY, fork).await)
        });
        false
    }

    pub(super) async fn forked(&mut self, saved: Result<Saved>) {
        let Some(Rewrite { new, reply, .. }) = self.rewrite.take() else { return };
        let saved = match saved {
            Ok(saved) => saved,
            Err(error) => return self.answer(reply, Err(error)),
        };
        let (id, prompt) = (self.id, Arc::new(new.queued.clone()));
        let (native_id, state) = (saved.native_id.clone(), saved.state.clone());
        let cwd = saved.cwd.to_string_lossy().into_owned();
        let stored = cwd.clone();
        // The cut and the new prompt become true together.
        let written = self.hub.store.write(move |db| {
            db.prepare_cached(
                "UPDATE session SET native_id = ?2, native_state = ?3, cwd = ?4 WHERE id = ?1",
            )?
            .execute(params![
                id.get(),
                native_id,
                state.as_ref().map(Json::as_str),
                stored
            ])?;
            new.insert(db, id)
        });
        if let Err(error) = written.await {
            return self.answer(reply, Err(error));
        }
        self.facts.native_id = Some(saved.native_id);
        self.facts.native_state = saved.state;
        self.facts.cwd = Some(cwd);
        self.tail.reset();
        self.hub.set_context(self.id, None);
        self.hub.bus.publish(Topic::History(self.id));
        let receipt = Receipt {
            id: prompt.id.clone(),
            session: self.id,
            state: PromptState::Queued,
            item: None,
            error: None,
        };
        self.queue.push_front(Waiting { now: true, ..Waiting::new(prompt) });
        self.answer(reply, Ok(receipt));
    }
}

fn current(settings: &Settings, expected: Option<i64>) -> Result<()> {
    if expected.is_some_and(|expected| expected != settings.revision) {
        return Err(Error::conflict("These settings changed. Review them and try again.")
            .code("stale-settings"));
    }
    Ok(())
}

fn save(db: &Transaction<'_>, id: i64, settings: &Settings) -> Outcome<()> {
    db.prepare_cached(
        "UPDATE session SET selection = ?2, permission_mode = ?3, plan = ?4,
                settings_revision = ?5 WHERE id = ?1",
    )?
    .execute(params![
        id,
        serde_json::to_string(&settings.selection)?,
        settings.permission_mode,
        settings.plan,
        settings.revision,
    ])?;
    Ok(())
}
