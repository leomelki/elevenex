//! Conversations that work for each other. The tools agents call end here.
//!
//! A *delegate* is a conversation another one started. Work handed to it is an
//! assignment, and its outcome comes back by itself: through a waiting call
//! ([`crate::Sessions::wait`]) or else as a message at the next opportunity,
//! never both. A plain message asks for nothing back. Outcomes and messages
//! create no assignments, and a delegate cannot hand work to its delegator, so
//! nothing here can go round in circles by itself.

use crate::{
    Assignment, By, Draft, Envelope, Mention, Mode, NamedBy, Origin, Phase, PromptState, Purpose,
    Receipt, Row, Sender, Sessions,
    actor::Command,
    choice,
    hub::Hub,
    ledger,
    prompt::{self, NewPrompt, Request, derived_id},
    row::{self, Facts, NewRow},
};
use base::{Error, Result, SessionId, digest_hex};
use harness::{Catalog, Harness, Model, PlanUsage, QuotaStatus, Selection};
use rustc_hash::FxHashSet;
use std::{sync::Arc, time::Duration};

/// Delegates of delegates, counted from the person's conversation.
const DEPTH: usize = 4;
/// How long the start of a goal may wait for agents to list their models.
const ROSTER: Duration = Duration::from_millis(300);

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum GoalRole {
    Lead,
    Worker,
}

/// A conversation to start with work for it.
#[derive(Clone, Debug, Default)]
pub struct NewChild {
    /// Chosen by the caller. Repeating the call with it returns the same child.
    pub request: String,
    /// The brief. It has to stand on its own: the child sees nothing else.
    pub text: String,
    pub name: Option<String>,
    /// `None` takes the default.
    pub harness: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub mentions: Vec<Mention>,
}

#[derive(Clone, Debug, Default)]
pub struct Message {
    /// Chosen by the caller. Repeating the call with it sends nothing new.
    pub request: String,
    pub text: String,
    pub mode: Mode,
    pub mentions: Vec<Mention>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Address {
    /// Whoever delegated work to the sender, wherever that is nested.
    Delegator,
    Session(SessionId),
}

/// Work handed over, and how far its prompt has come.
#[derive(Clone, Debug)]
pub struct Handoff {
    pub assignment: Assignment,
    pub receipt: Receipt,
}

impl Sessions {
    /// Start a conversation in the caller's task and checkout and give it work.
    pub async fn delegate(&self, caller: SessionId, new: NewChild) -> Result<Handoff> {
        let hub = &self.0;
        check_request(&new.request)?;
        let digest = digest(&[
            &new.text,
            new.name.as_deref().unwrap_or_default(),
            new.harness.as_deref().unwrap_or_default(),
            new.model.as_deref().unwrap_or_default(),
            new.effort.as_deref().unwrap_or_default(),
            &mentioned(&new.mentions),
        ]);
        if let Some(earlier) = self.requested(caller, &new.request, &digest).await? {
            return Ok(earlier);
        }
        let (from, plan) = self.sender(caller).await?;
        not_cancelling(hub, &[caller])?;
        if plan {
            return Err(Error::conflict(
                "This conversation is in plan mode. Delegating needs an approved plan.",
            )
            .code("plan-mode"));
        }
        hub.place(from.task).await?;
        let mut start = self.start_by(caller, new.harness.as_deref()).await?;
        if new.model.is_some() {
            // Another model's effort says nothing about this one.
            start.selection = Selection { model: new.model, ..Selection::default() };
        }
        start.selection.effort = new.effort.or(start.selection.effort);
        choice::check(hub.harness(&start.harness)?, &start.selection).await?;
        let id = derived_id([&*caller.to_string(), "delegate", &new.request]);
        let mut prompt = self
            .compose(
                &from,
                caller,
                id,
                Purpose::Assignment,
                new.text,
                Mode::Queue,
                new.mentions,
                None,
            )
            .await?;
        let request = Request {
            caller,
            id: new.request.clone(),
            digest: digest.clone(),
            text: prompt_text(&prompt),
        };
        prompt.assignment = Some(request);
        let row = NewRow {
            task: from.task,
            named_by: if new.name.is_some() { NamedBy::Agent } else { NamedBy::Auto },
            name: new.name,
            harness: start.harness,
            selection: start.selection,
            permission_mode: start.permission_mode,
            plan: false,
            near: Some(caller),
            delegated_by: Some(caller),
        };
        let name = new.request.clone();
        let created = hub.store.write({
            let digest = digest.clone();
            move |db| {
                // Two calls at once: the second finds what the first made.
                if ledger::requested(db, caller, &name, &digest)?.is_some() {
                    return Ok(None);
                }
                check_depth(db, caller)?;
                let child = row::insert(db, &row)?;
                prompt.insert(db, child)?;
                Ok(Some(child))
            }
        });
        if let Some(child) = created.await? {
            hub.listed(from.task, [child]);
            // It reads its queue from the database and begins.
            hub.tell(child, Command::Wake).await?;
        }
        self.requested(caller, &new.request, &digest).await?.ok_or_else(lost)
    }

    /// Give a delegate of the caller more work, with an outcome of its own.
    pub async fn assign(
        &self,
        caller: SessionId,
        child: SessionId,
        message: Message,
    ) -> Result<Handoff> {
        self.handoff(caller, child, message, None).await
    }

    /// A role preset may select a different harness. Never let a preset carry
    /// unrestricted execution into a goal whose lead still needs permissions.
    pub async fn check_worker(&self, caller: SessionId, child: SessionId) -> Result<()> {
        let (lead, worker) = tokio::try_join!(self.is_free(caller), self.is_free(child))?;
        if !lead && worker {
            return Err(Error::forbidden(
                "This worker has more access than its lead. Choose a restricted preset or review its permissions.",
            ));
        }
        Ok(())
    }

    // Agents a lead chooses for its workers.

    /// Complete and check what a lead chose, before anything is made for it. What is left out is
    /// as the person has it for that agent.
    pub async fn choose_agent(
        &self,
        lead: SessionId,
        harness: Option<String>,
        model: Option<String>,
        effort: Option<String>,
    ) -> Result<(String, Selection)> {
        let hub = &self.0;
        if let Some(id) = &harness
            && hub.harness(id).is_err()
        {
            return Err(Error::invalid(format!(
                "There is no agent “{id}”. Choose one of {}.",
                hub.harness_ids().join(", ")
            ))
            .code("unknown-agent"));
        }
        let (harness, usual) = match harness {
            Some(id) => {
                let usual = hub.start_with(Some(&id)).await?.selection;
                (id, usual)
            }
            None => self.usual_agent(lead).await?,
        };
        let mut selection = match model {
            // Another model's effort says nothing about this one.
            Some(model) => Selection { model: Some(model), ..Selection::default() },
            None => usual,
        };
        selection.effort = effort.or(selection.effort);
        let agent = hub.harness(&harness)?;
        offered(agent, &selection).await?;
        if agent.info().never_asks(None) && !self.is_free(lead).await? {
            return Err(Error::forbidden(format!(
                "{} never asks before it acts, and this lead has to. Choose another agent.",
                agent.info().label
            ))
            .code("more-access"));
        }
        Ok((harness, selection))
    }

    /// The agent of a worker whose lead chose none: the one the person set as their default, and
    /// without such a setting the lead's own, which they chose for this goal. What they used last
    /// somewhere else says nothing about it.
    pub async fn usual_agent(&self, lead: SessionId) -> Result<(String, Selection)> {
        let hub = &self.0;
        let own = hub.store.read(move |db| Facts::load(db, lead)).await?;
        let free = self.is_free(lead).await?;
        let presets = self.presets().await?.value;
        let allowed = |id: &&String| {
            hub.harness(id).is_ok_and(|agent| free || !agent.info().never_asks(None))
        };
        if let Some(id) = presets.harness.as_ref().filter(allowed).filter(|id| **id != own.harness)
        {
            return Ok((id.clone(), hub.start_with(Some(id)).await?.selection));
        }
        let preset = presets.defaults.get(&own.harness).and_then(|id| presets.get(id));
        let selection = preset.map_or(own.settings.selection, |preset| preset.selection.clone());
        Ok((own.harness, selection))
    }

    /// Give a worker that has not started the agent its lead chose. It gets the permissions the
    /// person uses with that agent, but no more than the lead has.
    pub async fn staff(
        &self,
        lead: SessionId,
        worker: SessionId,
        harness: &str,
        selection: Selection,
    ) -> Result<()> {
        let hub = &self.0;
        let mut permission_mode = hub.start_with(Some(harness)).await?.permission_mode;
        let never_asks = hub.harness(harness)?.info().never_asks(permission_mode.as_deref());
        if never_asks && !self.is_free(lead).await? {
            permission_mode = choice::default_permission_mode(harness);
        }
        let start = choice::UsedSettings { selection, permission_mode };
        let harness = harness.to_owned();
        hub.ask(worker, |reply| Command::Choose { harness, start, reply }).await?;
        Ok(())
    }

    /// Another model or effort for a worker that has begun. Its agent stays.
    pub async fn choose_again(
        &self,
        worker: SessionId,
        model: Option<String>,
        effort: Option<String>,
    ) -> Result<Selection> {
        let now = self.snapshot(worker).await?;
        let agent = self.0.harness(&now.harness)?;
        let mut selection = now.settings.selection.clone();
        if model.is_some() {
            selection = choice::fit(agent, Selection { model, ..selection }).await;
        }
        selection.effort = effort.or(selection.effort);
        offered(agent, &selection).await?;
        Ok(selection)
    }

    pub async fn reselect(&self, worker: SessionId, selection: Selection) -> Result<()> {
        let Selection { model, effort, fast } = selection;
        let change = crate::SettingsChange {
            model: Some(model),
            effort: Some(effort),
            fast: Some(fast),
            ..Default::default()
        };
        self.configure(worker, change, None).await?;
        Ok(())
    }

    /// The installed agents with their main models and what is left of each quota, one in a line.
    /// Returns soon: an agent that has not listed its models by then goes on with that, and is
    /// named without them. Those the lead may not use are left out.
    pub async fn roster(&self, lead: SessionId) -> String {
        let hub = &self.0;
        let free = self.is_free(lead).await.unwrap_or_default();
        let until = tokio::time::Instant::now() + ROSTER;
        let asked: Vec<_> = hub
            .harnesses
            .iter()
            .filter(|agent| free || !agent.info().never_asks(None))
            .map(|agent| {
                let agent = agent.clone();
                (agent.clone(), hub.life.spawn(async move { agent.catalog(false).await }))
            })
            .collect();
        let mut lines = Vec::new();
        for (agent, catalog) in asked {
            let info = agent.info();
            let catalog = match tokio::time::timeout_at(until, catalog).await {
                Ok(Ok(Some(Ok(catalog)))) => Some(catalog),
                // Broken, which it would be for a worker as well.
                Ok(_) => continue,
                Err(_) => None,
            };
            if catalog.as_ref().is_some_and(|known| known.unavailable.is_some()) {
                continue;
            }
            let models = catalog.map_or_else(
                || "models not listed yet, see list_agent_harnesses".to_owned(),
                |catalog| main_models(&catalog),
            );
            let left = hub.plan_usage(info.id).map(|usage| left(&usage)).unwrap_or_default();
            lines.push(format!("- {}: {models}{left}", info.id));
        }
        lines.join("\n")
    }

    /// Whether this conversation does everything without asking.
    async fn is_free(&self, id: SessionId) -> Result<bool> {
        let now = self.snapshot(id).await?;
        let mode = now.settings.permission_mode.as_deref();
        Ok(self.0.harness(&now.harness)?.info().never_asks(mode))
    }

    /// Cross-checkout work uses the same durable outcome ledger, without
    /// conferring the authority to archive, cancel or approve for a delegate.
    pub async fn assign_linked(
        &self,
        caller: SessionId,
        child: SessionId,
        message: Message,
        instructions: String,
    ) -> Result<Handoff> {
        let linked = self
            .0
            .store
            .read(move |db| {
                Ok(db.query_row(
            "SELECT EXISTS(SELECT 1 FROM lead_member a JOIN lead_member b ON a.task_id=b.lead_id
             WHERE a.session_id=?1 AND b.session_id=?2 AND a.task_id=a.lead_id
               AND a.held=0 AND b.held=0 AND a.task_id!=b.task_id)",
            [caller.get(), child.get()], |row| row.get::<_,bool>(0))?)
            })
            .await?;
        if !linked {
            return Err(Error::forbidden("This worker is not available to this lead."));
        }
        self.check_worker(caller, child).await?;
        self.handoff(caller, child, message, Some(instructions)).await
    }

    /// Identify the goal for MCP discovery and prompt ordering. Actions still
    /// check ownership, permissions and the relevant task or ticket.
    pub async fn goal_membership(&self, id: SessionId) -> Result<Option<(base::TaskId, GoalRole)>> {
        self.0
            .store
            .read(move |db| {
                use store::OptionalExtension;
                Ok(db
                    .prepare_cached(
                        "SELECT lead_id,task_id=lead_id FROM lead_member WHERE session_id=?1",
                    )?
                    .query_row([id.get()], |r| {
                        let role =
                            if r.get::<_, bool>(1)? { GoalRole::Lead } else { GoalRole::Worker };
                        Ok((base::TaskId::from_row(r.get(0)?), role))
                    })
                    .optional()?)
            })
            .await
    }

    /// Used at the tool boundary to keep managed agents inside their assignment.
    pub async fn managed(
        &self,
        id: SessionId,
        task: Option<i64>,
        session: Option<i64>,
    ) -> Result<bool> {
        self.0
            .store
            .read(move |db| {
                use store::OptionalExtension;
                let source = db
                    .prepare_cached("SELECT lead_id, held FROM lead_member WHERE session_id=?1")?
                    .query_row([id.get()], |row| {
                        Ok((row.get::<_, i64>(0)?, row.get::<_, bool>(1)?))
                    })
                    .optional()?;
                let Some((lead, held)) = source else {
                    return Ok(false);
                };
                let allowed = !held
                    && match (task, session) {
                        (None, None) => true,
                        _ => db
                            .prepare_cached(
                                "SELECT EXISTS(SELECT 1 FROM lead_member WHERE lead_id=?1
                    AND (?2 IS NULL OR task_id=?2) AND (?3 IS NULL OR session_id=?3))",
                            )?
                            .query_row(store::params![lead, task, session], |row| row.get(0))?,
                    };
                if !allowed {
                    return Err(Error::forbidden(
                        "This resource is outside the active assignment.",
                    )
                    .into());
                }
                Ok(true)
            })
            .await
    }

    async fn handoff(
        &self,
        caller: SessionId,
        child: SessionId,
        message: Message,
        instructions: Option<String>,
    ) -> Result<Handoff> {
        check_request(&message.request)?;
        let mode = serde_json::to_string(&message.mode)?;
        let child_id = child.to_string();
        let mentions = mentioned(&message.mentions);
        let mut parts = vec![message.text.as_str(), &child_id, &mode, &mentions];
        parts.extend(instructions.as_deref());
        let digest = digest(&parts);
        if let Some(earlier) = self.requested(caller, &message.request, &digest).await? {
            return Ok(earlier);
        }
        if instructions.is_none() {
            self.own_delegate(caller, child).await?;
        }
        not_cancelling(&self.0, &[caller, child])?;
        let (from, _) = self.sender(caller).await?;
        let Message { request, text, mode, mentions } = message;
        let id = derived_id([&*caller.to_string(), "assign", &request]);
        let mut prompt = self
            .compose(&from, caller, id, Purpose::Assignment, text, mode, mentions, instructions)
            .await?;
        prompt.assignment = Some(Request {
            caller,
            id: request.clone(),
            digest: digest.clone(),
            text: prompt_text(&prompt),
        });
        self.submit(child, prompt).await?;
        self.requested(caller, &request, &digest).await?.ok_or_else(lost)
    }

    /// Say something to another conversation. Joins its running turn if it
    /// can, otherwise starts one or waits. Nothing is reported back.
    pub async fn message(
        &self,
        caller: SessionId,
        to: Address,
        message: Message,
    ) -> Result<Receipt> {
        check_request(&message.request)?;
        let (from, _) = self.sender(caller).await?;
        let to = match to {
            Address::Session(to) => to,
            Address::Delegator => from.delegated_by.as_ref().map(|by| by.id).ok_or_else(|| {
                Error::conflict("No conversation delegated this work. Name the recipient.")
                    .code("no-delegator")
            })?,
        };
        if to == caller {
            return Err(
                Error::invalid("Send messages to another conversation.").code("self-target")
            );
        }
        not_cancelling(&self.0, &[caller, to])?;
        let Message { request, text, mode, mentions } = message;
        let id = derived_id([&*caller.to_string(), &to.to_string(), &request]);
        let prompt =
            self.compose(&from, caller, id, Purpose::Message, text, mode, mentions, None).await?;
        self.submit(to, prompt).await
    }

    /// Stop a delegate and everything it delegated in turn, and withdraw what
    /// waits. Their conversations stay. The caller hears no more of this work.
    pub async fn cancel(&self, caller: SessionId, child: SessionId) -> Result<usize> {
        self.own_delegate(caller, child).await?;
        let hub = &self.0;
        let mut scope = Cancelling { hub, sessions: FxHashSet::default() };
        let mut failed = 0;
        loop {
            // Again after each round: one of them may just have delegated more.
            let tree = hub.store.read(move |db| descendants(db, child)).await?;
            let fresh: Vec<_> =
                tree.into_iter().filter(|(id, _)| scope.sessions.insert(*id)).collect();
            if fresh.is_empty() {
                break;
            }
            hub.cancelling.lock().extend(fresh.iter().map(|(id, _)| *id));
            for (session, by) in fresh {
                failed += usize::from(self.cancel_one(session, by).await.is_err());
            }
        }
        if failed > 0 {
            return Err(Error::conflict(format!(
                "{failed} of the conversations are still stopping. Cancel again to end them."
            ))
            .code("cancel-incomplete"));
        }
        Ok(scope.sessions.len())
    }

    async fn cancel_one(&self, session: SessionId, by: SessionId) -> Result<()> {
        let hub = &self.0;
        let by = By::Agent(by);
        let stopped = hub.ask(session, |reply| Command::Interrupt { by, clear: true, reply }).await;
        // Also what was finished and not collected: it is not wanted any more.
        hub.store.write(move |db| ledger::cancel(db, session)).await?;
        match stopped {
            // Archived or closing, so it has stopped already.
            Err(error) if !error.has_code("session-closing") => return Err(error),
            _ => {}
        }
        for work in self.snapshot(session).await?.work.iter().filter(|work| work.can_stop) {
            // It may end by itself at this moment.
            let _ = self.stop_work(session, &work.id).await;
        }
        Ok(())
    }

    /// Conversations this one started, newest first, at most 32.
    pub async fn delegates(&self, caller: SessionId) -> Result<Vec<Row>> {
        let live = self.0.pulses(None);
        self.0
            .store
            .read(move |db| {
                let ids: Vec<i64> = db
                    .prepare_cached(
                        "SELECT id FROM session WHERE delegated_by = ?1 AND archived_at IS NULL
                         ORDER BY id DESC LIMIT 32",
                    )?
                    .query_map([caller.get()], |row| row.get(0))?
                    .collect::<Result<_, _>>()?;
                ids.into_iter().map(|id| row::one(db, SessionId::from_row(id), &live)).collect()
            })
            .await
    }

    /// What a conversation was given to do, by anyone or by one caller. Newest
    /// first, at most 32.
    pub async fn assignments(
        &self,
        child: SessionId,
        caller: Option<SessionId>,
    ) -> Result<Vec<Assignment>> {
        self.0.store.read(move |db| ledger::assignments(db, child, caller)).await
    }

    // Parts.

    async fn requested(
        &self,
        caller: SessionId,
        request: &str,
        digest: &str,
    ) -> Result<Option<Handoff>> {
        let (request, digest) = (request.to_owned(), digest.to_owned());
        self.0
            .store
            .read(move |db| {
                let Some(found) = ledger::requested(db, caller, &request, &digest)? else {
                    return Ok(None);
                };
                // Receipts are pruned after a month; the outcome is not.
                let receipt = prompt::receipt(db, &found.prompt)?.unwrap_or_else(|| Receipt {
                    id: found.prompt.as_str().into(),
                    session: found.child,
                    state: PromptState::Accepted,
                    item: None,
                    error: None,
                });
                Ok(Some(Handoff { assignment: found, receipt }))
            })
            .await
    }

    /// What a conversation begins with that this one starts. The person decided
    /// how far this one may go, so it gets no further by starting another.
    pub(crate) async fn start_by(
        &self,
        caller: SessionId,
        harness: Option<&str>,
    ) -> Result<choice::Start> {
        let hub = &self.0;
        let own = hub.store.read(move |db| Facts::load(db, caller)).await?;
        let mode = own.settings.permission_mode;
        let never_asks = |harness: &str, mode: Option<&str>| {
            Ok::<_, Error>(hub.harness(harness)?.info().never_asks(mode))
        };
        let is_free = never_asks(&own.harness, mode.as_deref())?;
        let mut start = hub.start_with(harness).await?;
        if !is_free && harness.is_none() && never_asks(&start.harness, None)? {
            start = hub.start_with(Some(&own.harness)).await?;
        }
        if start.harness == own.harness {
            start.permission_mode = mode.or(start.permission_mode);
        }
        if !is_free && never_asks(&start.harness, start.permission_mode.as_deref())? {
            start.permission_mode = None;
        }
        Ok(start)
    }

    /// The caller, and whether it is only planning.
    async fn sender(&self, caller: SessionId) -> Result<(Row, bool)> {
        let row = self.row(caller).await?;
        if row.archived_at.is_some() {
            return Err(Error::conflict("This conversation is archived.").code("archived"));
        }
        let settings = self.0.store.read(move |db| Ok(Facts::load(db, caller)?.settings)).await?;
        Ok((row, settings.plan))
    }

    async fn own_delegate(&self, caller: SessionId, child: SessionId) -> Result<()> {
        let row = self.row(child).await?;
        if row.delegated_by.is_none_or(|by| by.id != caller) {
            return Err(Error::forbidden("This conversation is not a delegate of yours.")
                .code("not-your-delegate"));
        }
        Ok(())
    }

    #[expect(clippy::too_many_arguments, reason = "the parts of one message")]
    async fn compose(
        &self,
        from: &Row,
        scope: SessionId,
        id: Arc<str>,
        purpose: Purpose,
        text: String,
        mode: Mode,
        mentions: Vec<Mention>,
        note: Option<String>,
    ) -> Result<NewPrompt> {
        if text.trim().is_empty() {
            return Err(Error::invalid("Write what the other conversation should know or do."));
        }
        let envelope = Envelope {
            text,
            from: Some(Sender {
                session: from.id,
                task: Some(from.task),
                title: from.name.clone(),
                harness: from.harness.clone(),
                model: from.selection.model.clone(),
                effort: from.selection.effort.clone(),
                purpose,
                id: id.to_string(),
            }),
            mentions,
            note,
            ..Envelope::default()
        };
        // A linked assignment comes with role instructions. The ordinary
        // delegation guide would suggest messaging tools unavailable to it.
        let text = if purpose == Purpose::Assignment && envelope.note.is_some() {
            envelope.encode(&crate::Guidance::linked())
        } else {
            envelope.encode(&self.0.guidance)
        };
        let draft = Draft { id, envelope, images: vec![], mode };
        NewPrompt::prepare(&self.0.images, scope, draft, text, Origin::Agent, Some(from.id)).await
    }
}

/// Refuse what an agent does not offer, and say what it does.
async fn offered(agent: &Arc<dyn Harness>, selection: &Selection) -> Result<()> {
    const SHOWN: usize = 24;
    let label = agent.info().label;
    let checked = choice::check(agent, selection).await;
    // Checking has just read it, so this only waits for an agent that does not answer.
    let catalog = tokio::time::timeout(ROSTER, agent.catalog(false)).await;
    let catalog = catalog.ok().and_then(Result::ok).unwrap_or_default();
    if let Some(reason) = catalog.unavailable.as_ref().filter(|_| catalog.models.is_empty()) {
        return Err(
            Error::unavailable(format!("{label} cannot be used. {reason}")).code("no-harness")
        );
    }
    let Err(error) = checked else { return Ok(()) };
    let wanted = selection.model.as_ref().or(catalog.default_model.as_ref());
    let (what, valid) = if error.has_code("unknown-model") {
        let ids = catalog.models.iter().map(|model| model.id.clone()).collect::<Vec<_>>();
        (format!("no model “{}”", wanted.map_or("", String::as_str)), ids)
    } else if error.has_code("unknown-effort") {
        let known = catalog
            .models
            .iter()
            .find(|model| Some(&model.id) == wanted || model.resolved.as_ref() == wanted);
        let efforts = known.and_then(|model| model.efforts.clone()).unwrap_or_default();
        let model = wanted.map_or("its model", String::as_str);
        let effort = selection.effort.as_deref().unwrap_or_default();
        (format!("no effort “{effort}” for {model}"), efforts)
    } else {
        return Err(error);
    };
    let code = error.code_str().unwrap_or_default().to_owned();
    let more = valid.len().saturating_sub(SHOWN);
    let rest =
        if more > 0 { format!(" and {more} more in list_agent_harnesses") } else { "".into() };
    let valid = match valid.as_slice() {
        [] => "Leave it out.".to_owned(),
        valid => format!("Choose one of {}{rest}.", valid[..valid.len().min(SHOWN)].join(", ")),
    };
    Err(Error::invalid(format!("{label} has {what}. {valid}")).code(code))
}

/// The default first, then in the order of the agent, which lists its best at the top.
fn main_models(catalog: &Catalog) -> String {
    const MAIN: usize = 6;
    let is_default = |model: &&Model| Some(&model.id) == catalog.default_model.as_ref();
    let (first, others): (Vec<_>, Vec<_>) = catalog.models.iter().partition(is_default);
    let models = first.into_iter().chain(others);
    let shown = models.take(MAIN).map(|model| match model.efforts.as_deref() {
        None | Some([]) => model.id.clone(),
        Some(efforts) => format!("{} ({})", model.id, efforts.join(" ")),
    });
    let mut shown = shown.collect::<Vec<_>>().join(", ");
    if catalog.models.len() > MAIN {
        shown.push_str(&format!(" and {} more", catalog.models.len() - MAIN));
    }
    shown
}

fn left(usage: &PlanUsage) -> String {
    let windows = usage.windows.iter().take(4);
    let windows = windows.map(|window| format!("{} {:.0}%", window.label, window.remaining));
    let windows = windows.collect::<Vec<_>>().join(", ");
    match usage.status {
        QuotaStatus::Exhausted if windows.is_empty() => ". Quota used up".into(),
        QuotaStatus::Exhausted => format!(". Quota used up ({windows} left)"),
        _ if windows.is_empty() => String::new(),
        _ => format!(". Quota left: {windows}"),
    }
}

/// Conversations whose work is being cancelled take and give no more.
struct Cancelling<'a> {
    hub: &'a Hub,
    sessions: FxHashSet<SessionId>,
}
impl Drop for Cancelling<'_> {
    fn drop(&mut self) {
        self.hub.cancelling.lock().retain(|id| !self.sessions.contains(id));
    }
}

fn not_cancelling(hub: &Hub, sessions: &[SessionId]) -> Result<()> {
    let cancelling = hub.cancelling.lock();
    if sessions.iter().any(|session| cancelling.contains(session)) {
        return Err(Error::conflict("This work is being cancelled.").code("cancelling"));
    }
    Ok(())
}

fn check_request(request: &str) -> Result<()> {
    if request.trim().is_empty() || request.len() > 128 {
        return Err(Error::invalid("Pass a requestId of 1 to 128 characters.").code("request-id"));
    }
    Ok(())
}

fn check_depth(db: &store::Connection, caller: SessionId) -> store::Outcome<()> {
    let depth: i64 = db
        .prepare_cached(
            "WITH RECURSIVE above(id, depth) AS (
               SELECT delegated_by, 1 FROM session WHERE id = ?1
               UNION ALL
               SELECT s.delegated_by, depth + 1 FROM session s JOIN above ON s.id = above.id
               WHERE depth < 100)
             SELECT count(*) FROM above WHERE id IS NOT NULL",
        )?
        .query_row([caller.get()], |row| row.get(0))?;
    if depth >= DEPTH as i64 {
        return Err(Error::conflict("This work was delegated too many times. Do it directly.")
            .code("too-deep")
            .into());
    }
    Ok(())
}

/// A delegate and its own, each with the conversation that delegated to it,
/// nearest first.
fn descendants(
    db: &store::Connection,
    root: SessionId,
) -> store::Outcome<Vec<(SessionId, SessionId)>> {
    let mut statement = db.prepare_cached(
        "WITH RECURSIVE below(id, by, depth) AS (
           SELECT id, delegated_by, 0 FROM session WHERE id = ?1
           UNION ALL
           SELECT s.id, s.delegated_by, depth + 1 FROM session s JOIN below ON s.delegated_by = below.id
           WHERE depth < 100)
         SELECT id, by FROM below WHERE by IS NOT NULL ORDER BY depth, id",
    )?;
    let rows = statement.query_map([root.get()], |row| {
        Ok((SessionId::from_row(row.get(0)?), SessionId::from_row(row.get(1)?)))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn digest(parts: &[&str]) -> String {
    digest_hex(parts.iter().map(|part| part.as_bytes()))
}
fn mentioned(mentions: &[Mention]) -> String {
    mentions.iter().map(|mention| format!("{} ", mention.session)).collect()
}
fn prompt_text(prompt: &NewPrompt) -> String {
    Envelope::decode(&prompt.queued.text).text
}
fn lost() -> Error {
    Error::internal("The assignment was not recorded.")
}

impl crate::Snapshot {
    /// Why this conversation is not finished, for whoever waits for it.
    pub fn unfinished(&self) -> bool {
        self.turn.phase != Phase::Idle
            || !self.work.is_empty()
            || !self.sent.is_empty()
            || (!self.queue.is_empty() && !self.paused)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base::Millis;
    use harness::UsageWindow;

    #[test]
    fn a_roster_shows_the_main_models_and_what_is_left() {
        let model = |id: &str, efforts: &[&str]| Model {
            id: id.into(),
            efforts: Some(efforts.iter().map(|effort| (*effort).to_owned()).collect()),
            ..Model::default()
        };
        let mut models = vec![model("large", &["low", "high"]), model("plain", &[])];
        models.extend((0..6).map(|n| model(&format!("m{n}"), &[])));
        let catalog = Catalog { models, default_model: Some("plain".into()), ..Catalog::default() };
        assert_eq!(main_models(&catalog), "plain, large (low high), m0, m1, m2, m3 and 2 more");

        let window = |label: &str, remaining| UsageWindow {
            id: label.into(),
            label: label.into(),
            remaining,
            resets_at: None,
        };
        let mut usage = PlanUsage {
            plan: None,
            status: QuotaStatus::Available,
            windows: vec![window("5 hours", 80.4), window("Week", 12.0)],
            at: Millis(0),
        };
        assert_eq!(left(&usage), ". Quota left: 5 hours 80%, Week 12%");
        usage.status = QuotaStatus::Exhausted;
        assert_eq!(left(&usage), ". Quota used up (5 hours 80%, Week 12% left)");
        usage.windows.clear();
        assert_eq!(left(&usage), ". Quota used up");
        usage.status = QuotaStatus::Available;
        assert_eq!(left(&usage), "");
    }
}
