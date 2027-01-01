//! One lead is a task, with one durable conversation and a private integration branch.
//! The journal serializes changes. Work owns checkouts, sessions own sends and outcomes.
mod choice;
mod journal;
mod model;
mod prompts;
mod team;
mod tools;

use base::{Bus, Error, Life, Result, SessionId, TaskId, digest_hex};
pub use model::Request;
use model::*;
use serde_json::{Value, json};
use session::{Draft, Message, Mode};

#[derive(Clone)]
pub struct Leads {
    pub store: store::Store,
    pub work: work::Work,
    pub git: git::Git,
    pub sessions: session::Sessions,
    pub bus: Bus,
    pub life: Life,
    pub terminals: term::Terminals,
    pub apps: apps::Apps,
    pub artefacts: files::Artefacts,
}

enum Delivery {
    None,
    User(String, Mode),
    /// What the person looked at while writing. The agent reads it, the bubble does not repeat it.
    About(String, String, Mode),
    Assignment {
        session: SessionId,
        ticket: String,
        text: String,
        mode: Mode,
        resume: bool,
    },
}

impl Leads {
    pub async fn run(&self, caller: Option<SessionId>, request: Request) -> Result<Value> {
        check(&request.request_id, 128)?;
        if let Some(id) = caller
            && self.membership(id).await? != request.task
        {
            return Err(Error::forbidden("This goal belongs to another session."));
        }
        let service = self.clone();
        let task = request.task;
        let key = digest_hex([
            caller.map_or_else(|| "person".into(), |id| id.to_string()).as_bytes(),
            request.request_id.as_bytes(),
        ]);
        self.life
            .spawn(async move {
                let previous = match service.claim(&request, key.clone()).await? {
                    journal::Claim::Replay(value) => return Ok(value),
                    journal::Claim::Latest(previous) => previous.map(|goal| *goal),
                };
                let result =
                    Box::pin(service.apply(caller, task, previous, request.command, &key)).await;
                service.complete(task, key, &result).await?;
                result
            })
            .await
            .map_err(|_| {
                Error::internal("This change stopped unexpectedly. Review the current plan.")
            })?
            .ok_or_else(|| Error::unavailable("The engine is closing."))?
    }

    async fn start(
        &self,
        task: TaskId,
        session: SessionId,
        brief: String,
        limits: Limits,
    ) -> Result<Goal> {
        check(&brief, 8000)?;
        limits.validate()?;
        let facts = self.work.task_facts(task).await?;
        let row = self.sessions.row(session).await?;
        if facts.external
            || facts.task.state != work::State::Ready
            || facts.task.branch_name.is_empty()
            || !self.work.private_branch(task, &facts.task.branch_name).await?
            || row.task != task
            || row.archived_at.is_some()
            || !self.sessions.is_idle(session)
        {
            return Err(Error::conflict(
                "Choose an idle session in an isolated task with its own branch.",
            ));
        }
        let branch = facts.task.branch_name;
        let candidate = self.clean(task, &branch).await?;
        if self.sessions.active().iter().any(|(_, t, _)| *t == task) {
            return Err(Error::conflict(
                "Let the other conversations finish before handing this task to a lead.",
            ));
        }
        Ok(Goal {
            task,
            session,
            project: facts.task.project_id,
            title: facts.task.name,
            branch,
            brief,
            revision: 1,
            summary: "Brief received".into(),
            next: "Inspect the project and propose checks".into(),
            criteria: vec![],
            limits,
            paused: false,
            used: 0,
            workers: vec![],
            question: None,
            proof: None,
            candidate,
            changes: vec![],
            dated: vec![],
            undo: None,
        })
    }

    async fn apply(
        &self,
        caller: Option<SessionId>,
        task: TaskId,
        previous: Option<Goal>,
        command: Command,
        key: &str,
    ) -> Result<Value> {
        let mut goal;
        let mut child = None;
        let mut send = Delivery::None;
        let resuming = matches!(command, Command::Pause { paused: false });
        let deciding = matches!(command, Command::Decide { .. });
        if let Some(previous) = previous {
            goal = previous;
            if goal.paused
                && !matches!(
                    command,
                    Command::Pause { paused: false }
                        | Command::Limits { .. }
                        | Command::Take { .. }
                )
            {
                return Err(Error::conflict("Resume this lead before changing its work."));
            }
            if let Some(id) = caller {
                let allowed = if id == goal.session {
                    matches!(
                        command,
                        Command::Plan { .. }
                            | Command::Question { .. }
                            | Command::Dispatch { .. }
                            | Command::Hold { .. }
                            | Command::Add { mine: false, .. }
                            | Command::Result { .. }
                            | Command::Integrate { .. }
                    )
                } else {
                    matches!(command, Command::Report { .. })
                };
                if !allowed {
                    return Err(Error::forbidden("This action requires a different owner."));
                }
            }
            goal.revision += 1;
            // The lead acts on an answer within seconds. That does not take the
            // person's way back; their own next change does.
            if caller.is_none() && !matches!(command, Command::Undo) {
                goal.undo = None;
            }
            match command {
                Command::Start { .. } => return Err(stale()),
                Command::Plan { summary, next, criteria } => {
                    check(&summary, 600)?;
                    check(&next, 500)?;
                    lines(&criteria, 8)?;
                    let tip = self.clean(goal.task, &goal.branch).await?;
                    if goal.candidate != tip || goal.criteria != criteria {
                        goal.invalidate();
                    }
                    goal.summary = summary;
                    goal.next = next;
                    goal.criteria = criteria;
                    goal.candidate = tip;
                }
                Command::Limits { limits } => {
                    limits.validate()?;
                    goal.limits = limits;
                }
                Command::Pause { paused } => {
                    if goal.paused == paused {
                        return Err(stale());
                    }
                    goal.paused = paused;
                    goal.log(if paused { "Paused work".into() } else { "Resumed work".into() });
                    if paused {
                        self.stop(task).await?;
                        for w in &mut goal.workers {
                            if w.state == State::Assigned {
                                self.stop(w.task).await?;
                                w.state = State::Planned;
                                w.note = "Paused · review checkpoint before resuming".into();
                            }
                        }
                    } else {
                        send=Delivery::User("Resume this goal. Inspect paused checkpoints and queues before reassigning. Never repeat an uncertain operation.".into(),Mode::Queue);
                    }
                }
                Command::Add { .. } => {
                    let id = self.add(&mut goal, command, key).await?;
                    child = Some(id);
                    if caller.is_none() && goal.worker(id)?.state != State::Held {
                        send = Delivery::User(
                            format!(
                                "I added task {id}. Read lead_brief and schedule it when ready."
                            ),
                            Mode::Auto,
                        );
                    }
                }
                Command::Dispatch { child, instruction } => {
                    send = self.dispatch(&mut goal, child, instruction, false).await?
                }
                Command::Hold { child, reason } => {
                    check(&reason, 400)?;
                    let w = goal.change(child)?;
                    if w.state == State::Held || w.finished() {
                        return Err(stale());
                    }
                    self.stop(child).await?;
                    w.state = State::Blocked;
                    w.note = reason;
                }
                Command::Take { child } => {
                    let w = goal.change(child)?;
                    if w.state == State::Held || w.role != Role::Builder {
                        return Err(Error::conflict(
                            "Only active builder checkouts can be handed over.",
                        ));
                    }
                    self.stop(child).await?;
                    w.state = State::Held;
                    w.tip = None;
                    w.note = "Yours · dispatch stopped".into();
                    goal.invalidate();
                }
                Command::Handback { child, note } => {
                    send = self
                        .dispatch(
                            &mut goal,
                            child,
                            if note.trim().is_empty() {
                                "Continue from this checkout.".into()
                            } else {
                                note
                            },
                            true,
                        )
                        .await?;
                }
                Command::Report { .. } => {
                    self.report(
                        &mut goal,
                        caller.ok_or_else(|| {
                            Error::forbidden("A report needs the assigned session.")
                        })?,
                        command,
                    )
                    .await?
                }
                Command::Integrate { child, tip, candidate } => {
                    self.integrate(&mut goal, child, tip, candidate).await?
                }
                Command::Question { choice } => goal.propose(choice)?,
                Command::Defer { question } => {
                    goal.asking(&question)?;
                    if let Some(q) = &mut goal.question {
                        q.deferred = !q.deferred;
                    }
                }
                Command::Decide { question, answer } => {
                    send =
                        Delivery::User(self.decide(&mut goal, question, answer).await?, Mode::Auto)
                }
                Command::Undo => send = Delivery::User(self.undo(&mut goal).await?, Mode::Auto),
                Command::Result { candidate, id, version } => {
                    let proof = goal.proof.as_mut().ok_or_else(stale)?;
                    if proof.stale
                        || proof.accepted
                        || proof.candidate != candidate
                        || version == 0
                        || self.clean(goal.task, &goal.branch).await? != candidate
                    {
                        return Err(stale());
                    }
                    let file = self.artefacts.find(task, &id, Some(version)).await?;
                    if file.session_id != Some(goal.session) {
                        return Err(Error::forbidden("Save the result from this lead session."));
                    }
                    proof.result = Some(Trial { id, version, title: file.title });
                }
                Command::Accept { candidate } => {
                    let proof = goal.proof.as_mut().ok_or_else(stale)?;
                    if proof.stale
                        || proof.accepted
                        || proof.candidate != candidate
                        || goal.candidate != candidate
                        || proof.checks.iter().any(|c| c.verdict != Verdict::Passed)
                        || self.clean(goal.task, &goal.branch).await? != candidate
                    {
                        return Err(Error::conflict(
                            "Check the exact current candidate before accepting it.",
                        ));
                    }
                    proof.accepted = true;
                    goal.log(format!(
                        "Accepted {} for local review. Nothing was published.",
                        &candidate[..10]
                    ));
                }
                Command::Tell { text, mode, question, candidate } => {
                    check(&text, 16000)?;
                    let mut context = String::new();
                    if let Some(id) = question {
                        context = format!(
                            "This is about the open question “{}”. No option is chosen yet.",
                            goal.asking(&id)?.choice.title
                        );
                    }
                    if let Some(tip) = candidate {
                        if goal.proof.as_ref().is_none_or(|p| p.candidate != tip) {
                            return Err(stale());
                        }
                        context.push_str(&format!("This is feedback on candidate {tip}."));
                    }
                    goal.log(format!("You · {text}"));
                    send = if context.is_empty() {
                        Delivery::User(text, mode)
                    } else {
                        Delivery::About(context, text, mode)
                    };
                }
            }
        } else {
            let Command::Start { session, brief, limits } = command else { return Err(stale()) };
            if caller.is_some() {
                return Err(Error::forbidden("Only a person can start a goal."));
            }
            goal = self.start(task, session, brief, limits).await?;
            send = Delivery::User(goal.brief.clone(), Mode::Auto);
        }
        goal.settle_undo();
        self.record(&goal, key.into()).await?;
        if let Some(worker) =
            goal.workers.iter().find(|w| Some(w.session) == caller && w.state != State::Assigned)
        {
            self.sessions.hold_after_report(worker.task);
        }
        if !goal.paused {
            self.sessions.reserve_checkout(task, Some(goal.session)).await?;
        }
        let receipt = match send {
            Delivery::None => None,
            Delivery::About(note, text, mode) => {
                let mut draft = Draft::text(text);
                draft.mode = mode;
                draft.envelope.note = Some(note);
                Some(self.sessions.send_recorded(goal.session, draft).await?)
            }
            Delivery::User(text, mode) => {
                let mut draft = Draft::text(text);
                draft.mode = mode;
                if goal.revision == 1 {
                    draft.envelope.note = Some(prompts::start(&goal));
                } else if deciding {
                    draft.envelope.note = Some("This answer grants no permission to publish, spend, approve access or take irreversible action. Read lead_brief and dispatch only affected tasks.".into());
                }
                let sent = self.sessions.send_recorded(goal.session, draft).await?;
                if resuming {
                    self.sessions.resume(goal.session).await?;
                }
                Some(sent)
            }
            Delivery::Assignment { session, ticket, text, mode, resume } => {
                let task = self.sessions.row(session).await?.task;
                self.sessions.reserve_checkout(task, Some(session)).await?;
                let assignment = goal.worker(task)?;
                let message = Message {
                    request: ticket,
                    text: format!("{}\n\n{}", assignment.brief, assignment.note),
                    mode,
                    mentions: vec![],
                };
                let sent =
                    self.sessions.assign_linked(goal.session, session, message, text).await?;
                let snapshot = self.sessions.snapshot(session).await?;
                if snapshot.paused {
                    // The handback checkpoint must arrive before anything left in the queue.
                    let mut order: Vec<_> = snapshot.queue.iter().map(|p| p.id.clone()).collect();
                    if resume
                        && let Some(at) = order.iter().position(|id| id == &sent.receipt.id)
                        && at != 0
                    {
                        let checkpoint = order.remove(at);
                        order.insert(0, checkpoint);
                        self.sessions.reorder(session, order).await?;
                    }
                    self.sessions.resume(session).await?;
                }
                Some(sent.receipt)
            }
        };
        Ok(
            json!({"task":task,"session":goal.session,"revision":goal.revision,"child":child,"prompt":receipt.as_ref().map(|r|&r.id),"delivery":receipt.as_ref().map(|r|r.state.as_str())}),
        )
    }
}
