//! The service that `chat`, `mcp` and `server` call.

use crate::{
    Draft, Limits, ListQuery, Live, NamedBy, Options, Origin, Outline, Page, Preferences, Presets,
    Receipt, Row, Settings, SettingsChange, Snapshot, Status,
    actor::{Command, saved},
    choice::{self, PRESETS, Start, UsedSettings},
    hub::Hub,
    ledger, prefs,
    prompt::{self, NewPrompt},
    recover, reminder,
    row::{self, NewRow},
    token,
};
use base::{Error, Millis, Result, SessionId, TaskId, Topic};
use harness::{Cut, Decision, Fork, ItemId, Saved, Selection};
use std::{sync::Arc, time::Duration};
use store::{Setting, params};
use tokio::sync::oneshot;

/// All conversations of this engine. Cheap to clone.
#[derive(Clone)]
pub struct Sessions(pub(crate) Arc<Hub>);

/// Who asks for something, where that makes a difference.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum By {
    Person,
    Agent(SessionId),
}

/// A conversation whose turn ended well and that has nothing else to do.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rest {
    pub session: SessionId,
    /// The turn began with a reminder of the engine and was about nothing else.
    pub reminded: bool,
}

/// A conversation to create.
#[derive(Clone, Debug)]
pub struct New {
    pub task: TaskId,
    /// `None` names it after the first prompt.
    pub name: Option<String>,
    /// `None` takes the default.
    pub harness: Option<String>,
    /// `None` takes the harness's default preset, or what was used last.
    pub selection: Option<Selection>,
    /// Nest it under this conversation.
    pub parent: Option<SessionId>,
}

impl Sessions {
    /// Open conversations as an earlier run left them. Nothing starts: what was
    /// running is marked as interrupted, a prompt in the middle of a handover
    /// as unconfirmed, and queues wait for a person to resume them.
    pub async fn open(mut options: Options) -> Result<Self> {
        options.life = options.life.child();
        let hub = Arc::new(Hub::new(options));
        recover::run(&hub).await?;
        Ok(Self(hub))
    }

    /// Let every agent save and exit, then end. False if `limit` passed first;
    /// agents are killed when their connections drop.
    pub async fn close(&self, limit: Duration) -> bool {
        self.0.end();
        self.0.life.close(limit).await
    }

    pub fn limits(&self) -> &Limits {
        &self.0.limits
    }

    // Rows.

    pub async fn create(&self, new: New) -> Result<Row> {
        let start = self.0.start_with(new.harness.as_deref()).await?;
        self.create_with(new, start).await
    }

    /// The same for one that an agent wants. It may do no more than the agent's own.
    pub async fn create_by(&self, caller: SessionId, new: New) -> Result<Row> {
        let start = self.start_by(caller, new.harness.as_deref()).await?;
        self.create_with(new, start).await
    }

    async fn create_with(&self, new: New, start: Start) -> Result<Row> {
        let hub = &self.0;
        // Refuse now what could not start later.
        hub.place(new.task).await?;
        if let Some(selection) = &new.selection {
            choice::check(hub.harness(&start.harness)?, selection).await?;
        }
        let row = NewRow {
            task: new.task,
            named_by: if new.name.is_some() { NamedBy::Person } else { NamedBy::Auto },
            name: new.name,
            harness: start.harness,
            selection: new.selection.unwrap_or(start.selection),
            permission_mode: start.permission_mode,
            plan: false,
            near: new.parent,
            delegated_by: None,
        };
        let id = hub.store.write(move |db| row::insert(db, &row)).await?;
        hub.listed(new.task, [id]);
        self.row(id).await
    }

    pub async fn row(&self, id: SessionId) -> Result<Row> {
        let live = self.0.pulses(None);
        self.0.store.read(move |db| row::one(db, id, &live)).await
    }

    pub async fn list(&self, query: ListQuery) -> Result<Page> {
        let live = self.0.pulses(Some(query.task));
        self.0.store.read(move |db| row::list(db, &query, &live)).await
    }

    /// Those of these conversations that exist, and the parents of the open ones.
    pub async fn rows(&self, ids: Vec<SessionId>) -> Result<Vec<Row>> {
        let live = self.0.pulses(None);
        self.0.store.read(move |db| row::several(db, &ids, &live)).await
    }

    /// What a sidebar shows of these tasks, in one read. `limit` is of the
    /// latest conversations of each, and `include` is there wherever it is.
    pub async fn outline(
        &self,
        tasks: Vec<TaskId>,
        limit: usize,
        include: Option<SessionId>,
    ) -> Result<Vec<Outline>> {
        let live = self.0.pulses(None);
        let read = move |db: &store::Connection| {
            let outline = |task| row::outline(db, task, limit, include, &live);
            tasks.into_iter().map(outline).collect()
        };
        self.0.store.read(read).await
    }

    /// Every conversation that is running or waiting for a decision, without
    /// touching the database. For counts beside projects and tasks.
    pub fn active(&self) -> Vec<(SessionId, TaskId, Status)> {
        let pulses = self.0.pulses(None).into_iter();
        pulses.filter_map(|(id, pulse)| Some((id, pulse.task, pulse.status?))).collect()
    }

    /// What each of these is doing, in a few words. Reads memory only, so a
    /// window may look again while it shows them.
    pub fn doing(&self, ids: &[SessionId]) -> Vec<(SessionId, String)> {
        let pulses = self.0.pulses(None);
        let said = |id: &SessionId| {
            let pulse = pulses.get(id).filter(|pulse| pulse.status == Some(Status::Running))?;
            Some((*id, pulse.activity.detail.clone()))
        };
        ids.iter().filter_map(said).filter(|(_, detail)| !detail.is_empty()).collect()
    }

    /// Conversations that have something left to do, including detached commands.
    pub fn busy(&self) -> Vec<SessionId> {
        self.0.pulses(None).into_keys().collect()
    }
    /// Also true for a conversation that does not exist.
    pub fn is_idle(&self, id: SessionId) -> bool {
        !self.0.pulses(None).contains_key(&id)
    }

    /// `None` returns to automatic names. An agent cannot replace a name that a
    /// person gave.
    pub async fn rename(&self, id: SessionId, name: Option<String>, by: NamedBy) -> Result<()> {
        let rename = move |db: &store::Transaction<'_>| row::rename(db, id, name.as_deref(), by);
        if let Some(task) = self.0.store.write(rename).await? {
            self.0.listed(task, [id]);
        }
        Ok(())
    }

    /// Nest under `parent`, in front of `before` or last; `None` moves it to
    /// the top level.
    pub async fn nest(
        &self,
        id: SessionId,
        parent: Option<SessionId>,
        before: Option<SessionId>,
    ) -> Result<()> {
        let nest = move |db: &store::Transaction<'_>| row::reparent(db, id, parent, before);
        if let Some((task, rows)) = self.0.store.write(nest).await? {
            self.0.listed(task, rows);
        }
        Ok(())
    }

    /// The person has seen the completion of this moment, and none after it.
    pub async fn mark_seen(&self, id: SessionId, completion: Millis) -> Result<()> {
        let changed = self
            .0
            .store
            .write(move |db| {
                let Some(task) = row::see(db, id, completion)? else { return Ok(None) };
                // Only the specific turn visible in a focused conversation was
                // read. It says nothing about earlier asks or a pending one.
                let replies = db.prepare_cached(
                "DELETE FROM lead_reply WHERE session_id=?1 AND state='answered' AND completed=?2"
            )?.execute([id.get(), completion.0])?;
                Ok(Some((task, replies)))
            })
            .await?;
        if let Some((task, replies)) = changed {
            if replies > 0 {
                self.0.bus.publish(base::Topic::Lead(task));
            }
            self.0.inform(id, |reply| Command::Seen { at: completion, reply }).await;
            self.0.listed(task, [id]);
        }
        Ok(())
    }

    /// Give a conversation that has not started to another agent. `None` takes
    /// that agent's defaults.
    pub async fn choose_harness(
        &self,
        id: SessionId,
        harness: &str,
        selection: Option<Selection>,
    ) -> Result<Settings> {
        let start = self.0.start_with(Some(harness)).await?;
        let selection = selection.unwrap_or(start.selection);
        choice::check(self.0.harness(harness)?, &selection).await?;
        let start = UsedSettings { selection, permission_mode: start.permission_mode };
        let harness = harness.to_owned();
        self.0.ask(id, |reply| Command::Choose { harness, start, reply }).await
    }

    /// Copy a conversation, or its beginning, into a new one of the same task.
    pub async fn fork(&self, id: SessionId, cut: Cut, name: Option<String>) -> Result<Row> {
        let hub = &self.0;
        let from = self.row(id).await?;
        let (harness, saved) = saved(hub, id).await?;
        let harness = hub.harness(&harness)?;
        if !harness.info().can.fork {
            return Err(choice::unsupported(harness.info()));
        }
        let Some(saved) = saved else {
            return Err(Error::conflict("There is nothing to copy yet.").code("not-started"));
        };
        let cwd = hub.place(from.task).await?.cwd;
        let copy = harness.fork(Fork { from: saved, cut, cwd }).await?;
        let task = from.task;
        let row = NewRow {
            task,
            named_by: if name.is_some() { NamedBy::Person } else { from.named_by },
            name: name.or(from.name),
            harness: from.harness,
            selection: from.selection,
            permission_mode: None,
            plan: false,
            near: None,
            delegated_by: None,
        };
        let new = hub.store.write(move |db| {
            let new = row::insert(db, &row)?;
            db.execute(
                "UPDATE session SET native_id = ?2, native_state = ?3, cwd = ?4, started_at = created_at,
                        permission_mode = (SELECT permission_mode FROM session WHERE id = ?5)
                 WHERE id = ?1",
                params![
                    new.get(),
                    copy.native_id,
                    copy.state.as_ref().map(harness::Json::as_str),
                    copy.cwd.to_string_lossy(),
                    id.get(),
                ],
            )?;
            Ok(new)
        });
        let new = new.await?;
        hub.listed(task, [new]);
        self.row(new).await
    }

    // One conversation, live.

    /// Follow a conversation. Loads it if needed; starts nothing.
    pub async fn watch(&self, id: SessionId) -> Result<Live> {
        let mut live = self.0.watch(id)?;
        live.ready().await?;
        Ok(live)
    }

    pub async fn snapshot(&self, id: SessionId) -> Result<Arc<Snapshot>> {
        self.0.watch(id)?.ready().await
    }

    /// The agent's name and where it keeps this conversation. `None` before
    /// anything was said.
    pub async fn saved(&self, id: SessionId) -> Result<(String, Option<Saved>)> {
        saved(&self.0, id).await
    }

    /// A person opened the conversation or began to type. Starts the agent if
    /// they will probably need it: when nothing was said yet or it was used
    /// lately, and no other idle agent would have to go for it.
    pub async fn prewarm(&self, id: SessionId) -> Result<()> {
        self.0.tell(id, Command::Prewarm).await
    }

    /// Something changed that an agent learns only when it starts. Let this one
    /// start again with its next prompt: it ends when it has nothing to do, so
    /// nothing is cut off, and no prompt is refused or lost meanwhile. Those
    /// sent after this returns are for the new one. What is returned ends when
    /// the old one is gone, and may be dropped.
    pub async fn renew(
        &self,
        id: SessionId,
    ) -> Result<impl Future<Output = ()> + Send + 'static + use<>> {
        let (reply, gone) = oneshot::channel();
        self.0.tell(id, Command::Renew { reply }).await?;
        Ok(async move { drop(gone.await) })
    }

    // Prompts.

    /// Send a person's prompt. Returns once it is recorded, which is a promise:
    /// it is sent at most once, and shown until it is delivered or withdrawn.
    /// Repeating a call with the same id returns the receipt as it is now.
    pub async fn send(&self, id: SessionId, draft: Draft) -> Result<Receipt> {
        let mut new = self.prepare(id, draft).await?;
        new.direction = true;
        self.submit(id, new).await
    }

    /// The goal journal already recorded this human instruction before dispatch.
    pub async fn send_recorded(&self, id: SessionId, draft: Draft) -> Result<Receipt> {
        let new = self.prepare(id, draft).await?;
        self.submit(id, new).await
    }

    /// Save the person's question together with its delivery ID, before a
    /// fast agent can return an answer.
    pub async fn ask_lead(
        &self,
        id: SessionId,
        draft: Draft,
        reply_to: Option<String>,
    ) -> Result<Receipt> {
        let text = draft.envelope.text.clone();
        let mut new = self.prepare(id, draft).await?;
        new.desk = Some(prompt::DeskAsk { text, reply_to });
        self.submit(id, new).await
    }

    /// Conversations that come to rest, each time once. One listener at a time.
    pub fn resting(&self) -> tokio::sync::mpsc::UnboundedReceiver<Rest> {
        self.0.resting()
    }

    /// Conversations whose work may be over, however it ended. [`crate::ended`] says whether it
    /// is. One listener at a time.
    pub fn settling(&self) -> tokio::sync::mpsc::UnboundedReceiver<SessionId> {
        self.0.settling()
    }

    /// Say something in the engine's own name to a conversation at rest. `about` names the
    /// state it is about, for which it is said once, also across restarts. False if it was said
    /// before, or if there is something else to do by now.
    pub async fn remind(&self, id: SessionId, about: &[&str], text: String) -> Result<bool> {
        let new = Box::new(reminder::compose(id, about, text)?);
        self.0.ask(id, |reply| Command::Remind { new, reply }).await
    }

    /// Work that was settled as done is taken up again in the turn that runs: a report that
    /// comes late. The end of that turn settles it, so whoever gave it hears of that.
    pub async fn take_up_again(&self, worker: SessionId, request: &str) -> Result<()> {
        let request = request.to_owned();
        let write = move |db: &store::Transaction<'_>| {
            let running = "SELECT running_since IS NOT NULL FROM session WHERE id = ?1";
            if db.query_row(running, [worker.get()], |row| row.get(0))? {
                ledger::reopen(db, worker, &request)?;
            }
            Ok(())
        };
        self.0.store.write(write).await
    }

    /// Replace an earlier prompt of a person and everything after it.
    pub async fn edit(&self, id: SessionId, item: ItemId, draft: Draft) -> Result<Receipt> {
        let new = Box::new(self.prepare(id, draft).await?);
        self.0.ask(id, |reply| Command::Edit { item, new, reply }).await
    }

    async fn prepare(&self, id: SessionId, mut draft: Draft) -> Result<NewPrompt> {
        // Nobody writes in another's name through here.
        draft.envelope.from = None;
        draft.envelope.updates.clear();
        let text = draft.envelope.encode(&self.0.guidance);
        NewPrompt::prepare(&self.0.images, id, draft, text, Origin::Person, None).await
    }

    pub(crate) async fn submit(&self, id: SessionId, new: NewPrompt) -> Result<Receipt> {
        let new = Box::new(new);
        self.0.ask(id, |reply| Command::Send { new, reply }).await
    }

    /// What became of a prompt. Receipts are kept for 30 days.
    pub async fn receipt(&self, prompt: &str) -> Result<Option<Receipt>> {
        let prompt = prompt.to_owned();
        self.0.store.read(move |db| prompt::receipt(db, &prompt)).await
    }

    /// Wait until a prompt is settled, at most `limit`. Returns the receipt
    /// either way.
    pub async fn delivered(
        &self,
        id: SessionId,
        prompt: &str,
        limit: Duration,
    ) -> Result<Option<Receipt>> {
        let mut live = self.watch(id).await?;
        let settled = async {
            loop {
                let now = live.snapshot()?;
                let on_the_way = now.queue.iter().chain(now.sent.iter());
                if !on_the_way.map(|queued| &*queued.id).any(|id| id == prompt)
                    || self.receipt(prompt).await?.is_none_or(|receipt| receipt.state.settled())
                {
                    return Ok(());
                }
                live.changed().await?;
            }
        };
        match tokio::time::timeout(limit, settled).await {
            Ok(Err(error)) => Err(error),
            Ok(Ok(())) | Err(_) => self.receipt(prompt).await,
        }
    }

    /// Withdraw a prompt that waits, or dismiss one that was not delivered.
    pub async fn discard(&self, id: SessionId, prompt: &str) -> Result<()> {
        let prompt = prompt.into();
        self.0.ask(id, |reply| Command::Discard { id: prompt, reply }).await
    }
    /// Send a prompt that was not delivered again, under its own id. The agent
    /// may have an unconfirmed one, so that needs a person who says `anyway`.
    pub async fn retry(&self, id: SessionId, prompt: &str, anyway: bool) -> Result<()> {
        let prompt = prompt.into();
        self.0.ask(id, |reply| Command::Retry { id: prompt, anyway, reply }).await
    }
    /// Send a waiting prompt now: into the running turn if possible, otherwise
    /// right after it. Interrupts nothing.
    pub async fn promote(&self, id: SessionId, prompt: &str) -> Result<()> {
        let prompt = prompt.into();
        self.0.ask(id, |reply| Command::Promote { id: prompt, reply }).await
    }
    /// `prompts` names everything that waits, in the wanted order.
    pub async fn reorder(&self, id: SessionId, prompts: Vec<Arc<str>>) -> Result<()> {
        self.0.ask(id, |reply| Command::Reorder { ids: prompts, reply }).await
    }
    /// Go on with the queue after a stop, a failure or a restart.
    pub async fn resume(&self, id: SessionId) -> Result<()> {
        self.0.ask(id, |reply| Command::Resume { reply }).await
    }

    /// Stop the running turn and hold the queue. Returns when the turn is over.
    /// `still-stopping` means that it is not; calling again then ends the
    /// agent's process.
    pub async fn interrupt(&self, id: SessionId, by: By) -> Result<()> {
        self.0.ask(id, |reply| Command::Interrupt { by, clear: false, reply }).await
    }

    /// Answer one of [`Snapshot::asks`]. `decision-gone` means that the agent
    /// no longer waits for it.
    pub async fn decide(&self, id: SessionId, ask: &str, decision: Decision) -> Result<()> {
        let ask = ask.into();
        self.0.ask(id, |reply| Command::Decide { id: ask, decision, reply }).await
    }

    pub async fn stop_work(&self, id: SessionId, work: &str) -> Result<()> {
        let work = work.into();
        self.0.ask(id, |reply| Command::StopWork { id: work, reply }).await
    }
    /// Let the turn go on without waiting for this work.
    pub async fn background(&self, id: SessionId, work: &str) -> Result<()> {
        let work = work.into();
        self.0.ask(id, |reply| Command::Background { id: work, reply }).await
    }

    // Settings.

    /// Change how a conversation goes on. A running agent is told at once, and
    /// if it refuses, the error says so and the settings are what they were.
    /// With `expected`, a change that the caller has not seen is not overwritten.
    pub async fn configure(
        &self,
        id: SessionId,
        change: SettingsChange,
        expected: Option<i64>,
    ) -> Result<Settings> {
        let now = self.snapshot(id).await?;
        let change = self.sensible(&now, change).await?;
        self.0.ask(id, |reply| Command::Configure { change, expected, reply }).await
    }

    /// Refuse what the agent cannot do, and complete a change of model with
    /// what follows from it.
    async fn sensible(&self, now: &Snapshot, mut change: SettingsChange) -> Result<SettingsChange> {
        let harness = self.0.harness(&now.harness)?;
        let info = harness.info();
        let modes = &info.permission_modes;
        if change.permission_mode.as_ref().is_some_and(|mode| !modes.contains(&&**mode))
            || (change.plan == Some(true) && !info.can.plan)
        {
            return Err(choice::unsupported(info));
        }
        if change.model.is_some() || change.effort.is_some() || change.fast.is_some() {
            let mut wanted = now.settings.with(&change).selection;
            if change.model.is_some() {
                let fitting = choice::fit(harness, wanted.clone()).await;
                // Only what the person did not ask for just now gives way.
                if change.effort.is_none() && fitting.effort != wanted.effort {
                    change.effort = Some(None);
                    wanted.effort = None;
                }
                if change.fast.is_none() && fitting.fast != wanted.fast {
                    change.fast = Some(false);
                    wanted.fast = false;
                }
            }
            choice::check(harness, &wanted).await?;
        }
        Ok(change)
    }

    /// Use a saved preset. One of another agent needs a conversation that has
    /// not started.
    pub async fn apply_preset(&self, id: SessionId, preset: &str) -> Result<Settings> {
        let presets = self.presets().await?.value;
        let Some(preset) = presets.get(preset).cloned() else {
            return Err(Error::not_found("This preset no longer exists.").code("no-preset"));
        };
        let now = self.snapshot(id).await?;
        if *now.harness != *preset.harness {
            return self.choose_harness(id, &preset.harness, Some(preset.selection)).await;
        }
        let Selection { model, effort, fast } = preset.selection;
        let change = SettingsChange {
            model: Some(model),
            effort: Some(effort),
            fast: Some(fast),
            ..SettingsChange::default()
        };
        self.configure(id, change, None).await
    }

    pub async fn presets(&self) -> Result<Setting<Presets>> {
        self.0.store.setting(PRESETS).await
    }

    /// Replace all presets and defaults. `expected` is the revision they were
    /// edited from. Saving the document from before an edit undoes it.
    pub async fn save_presets(&self, presets: Presets, expected: i64) -> Result<Setting<Presets>> {
        let before = self.presets().await?;
        presets.check(&before.value, &self.0.harness_ids())?;
        for preset in &presets.presets {
            let known = before.value.get(&preset.id);
            if known.is_none_or(|known| known.selection != preset.selection)
                && let Ok(harness) = self.0.harness(&preset.harness)
            {
                choice::check(harness, &preset.selection).await?;
            }
        }
        let value = presets.clone();
        let save =
            move |db: &store::Transaction<'_>| Setting::save(db, PRESETS, &presets, Some(expected));
        let revision = self.0.store.write(save).await?;
        self.0.bus.publish(Topic::Settings);
        Ok(Setting { value, revision })
    }

    pub async fn preferences(&self) -> Result<Setting<Preferences>> {
        self.0.store.setting(prefs::KEY).await
    }
    pub async fn save_preferences(&self, value: Preferences, expected: i64) -> Result<i64> {
        value.check()?;
        let save = move |db: &store::Transaction<'_>| {
            Setting::save(db, prefs::KEY, &value, Some(expected))
        };
        let revision = self.0.store.write(save).await?;
        self.0.bus.publish(Topic::Settings);
        Ok(revision)
    }

    // Agents.

    /// The conversation an agent's bearer token belongs to.
    pub async fn authenticate(&self, token: &str) -> Result<Option<SessionId>> {
        Ok(token::resolve(&self.0, token))
    }
}
