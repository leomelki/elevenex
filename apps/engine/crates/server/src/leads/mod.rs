//! One lead is a task, with one durable conversation and a private integration branch.
//! The journal serializes changes. Work owns checkouts, sessions own sends and outcomes.
mod choice;
mod coordination;
mod desk;
mod evidence;
mod journal;
mod lengths;
mod lifecycle;
mod model;
mod naming;
mod prompts;
mod reminders;
mod replies;
mod repos;
mod team;
mod tools;
mod workspaces;

use base::{Bus, Error, Life, Result, SessionId, TaskId, digest_hex};
pub use model::Request;
use model::*;
use serde_json::{Value, json};
use session::{Draft, Message, Mode};
use team::Raise;
pub use workspaces::folders;

#[derive(Clone)]
pub struct Leads {
    pub coordination: std::sync::Arc<coordination::Coordination>,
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
    About {
        note: String,
        text: String,
        mode: Mode,
        reply_to: Option<String>,
    },
    Assignment {
        session: SessionId,
        ticket: String,
        text: String,
        mode: Mode,
        resume: bool,
        beside: Vec<repos::Beside>,
    },
}

/// What a person may write at once, as their client counts it.
const MESSAGE: usize = 64_000;
/// A message can have as many, each as a link at its end.
const FILES: usize = 8;
/// What the plan keeps of it. The conversation has all.
const BRIEF: usize = 8_000;

fn check_message(text: &str) -> Result<()> {
    check(text, session::PROMPT_BYTES)?;
    // Nobody typed the links to the files.
    let mut typed = text;
    for _ in 0..FILES {
        match typed.rsplit_once("\n\n") {
            Some((rest, link))
                if link.starts_with('[') && link.contains("](<") && link.ends_with(">)") =>
            {
                typed = rest;
            }
            _ => break,
        }
    }
    if base::utf16_len(typed) > MESSAGE {
        return Err(Error::too_large("Write at most 64,000 characters.").code("text-too-long"));
    }
    Ok(())
}

impl Leads {
    pub async fn run(&self, caller: Option<SessionId>, request: Request) -> Result<Value> {
        check(&request.request_id, 128)?;
        if caller.is_none()
            && let Command::Read { prompt } = request.command
        {
            return self.mark_read(request.task, prompt).await;
        }
        if let Some(id) = caller
            && self.membership(id).await? != request.task
        {
            return Err(Error::forbidden("This goal belongs to another session."));
        }
        request.command.check_lines()?;
        let service = self.clone();
        let task = request.task;
        let key = digest_hex([
            caller.map_or_else(|| "person".into(), |id| id.to_string()).as_bytes(),
            request.request_id.as_bytes(),
        ]);
        self.life
            .spawn(async move {
                let _turn = service.coordination.enter(task).await;
                // The command is about the plan as it is, also if an agent ended a moment ago.
                if let Err(error) = service.settle_ended(task).await {
                    tracing::warn!(?error, %task, "a plan was not looked through before a change");
                }
                let previous = match service.claim(request.clone(), key.clone(), caller).await? {
                    journal::Claim::Replay(value) => return Ok(value),
                    journal::Claim::Latest(previous) => previous.map(|goal| *goal),
                };
                let result = Box::pin(service.apply(caller, previous, request, &key)).await;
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
        brief: &str,
        limits: Limits,
    ) -> Result<Goal> {
        check_message(brief)?;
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
            brief: base::clip_utf16(brief, BRIEF).text.to_owned(),
            revision: 1,
            basis: 1,
            direction: 0,
            started: base::Millis::now().0,
            moments: vec![],
            closed: None,
            published: None,
            repos: vec![],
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
        previous: Option<Goal>,
        request: Request,
        key: &str,
    ) -> Result<Value> {
        let Request { task, command, revision, .. } = request;
        let mut goal;
        let mut child = None;
        let mut send = Delivery::None;
        let mut intro = None;
        let resuming = matches!(command, Command::Pause { paused: false });
        // What the candidate has now and nobody has looked at.
        let combines = matches!(command, Command::Commit { .. } | Command::Integrate { .. });
        let titled = matches!(command, Command::Plan { title: Some(_), .. });
        let plans = matches!(command, Command::Add { .. });
        let starts = matches!(command, Command::Dispatch { .. });
        let deciding = matches!(command, Command::Decide { .. });
        if let Some(previous) = previous {
            goal = previous;
            let goes_on = match &command {
                // A close that was interrupted. What was pushed stays as it is.
                Command::Close { remote, remotes, .. } => remote.is_none() && remotes.is_empty(),
                Command::Reopen => true,
                _ => false,
            };
            if goal.closed.is_some() && !goes_on {
                return Err(Error::conflict("Reopen the goal before changing it."));
            }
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
                            | Command::Commit { .. }
                    )
                } else {
                    matches!(command, Command::Report { .. })
                };
                if !allowed {
                    return Err(Error::forbidden("This action requires a different owner."));
                }
            }
            if goal.basis == 0 {
                goal.basis = goal.revision;
            }
            goal.revision += 1;
            if !matches!(command, Command::Report { status: Report::Progress, .. }) {
                goal.basis = goal.revision;
            }
            // The lead acts on an answer within seconds. That does not take the
            // person's way back; their own next change does.
            if caller.is_none() && !matches!(command, Command::Undo) {
                goal.undo = None;
            }
            match command {
                Command::Start { .. } | Command::Read { .. } => return Err(stale()),
                Command::Close { candidate, remote, remotes, children } => {
                    if !children.into_iter().eq(goal.workers.iter().map(|w| w.task)) {
                        return Err(Error::conflict(
                            "The team changed. Review the tasks before closing.",
                        ));
                    }
                    self.close_goal(&mut goal, candidate, remote, remotes, key).await?;
                }
                Command::Reopen => self.reopen_goal(&mut goal).await?,
                Command::Plan { summary, next, criteria, title } => {
                    lines(&criteria, 8)?;
                    for (index, criterion) in criteria.iter().enumerate() {
                        if criteria[..index]
                            .iter()
                            .any(|c| c.trim().eq_ignore_ascii_case(criterion.trim()))
                        {
                            return Err(Error::invalid("Give each outcome a distinct name."));
                        }
                    }
                    for (root, tip) in self.reconciled(&goal).await? {
                        if root.candidate != tip {
                            goal.advance(root.task, tip);
                        }
                    }
                    if goal.criteria != criteria {
                        goal.invalidate();
                        let label = if goal.criteria.is_empty() { "Planned" } else { "Revised" };
                        let count = criteria.len();
                        goal.moment(
                            MomentKind::Plan,
                            format!("{label} {count} check{}", if count == 1 { "" } else { "s" }),
                            None,
                        );
                    }
                    goal.summary = summary;
                    goal.next = next;
                    goal.criteria = criteria;
                    if let Some(title) = title {
                        self.call_it(&mut goal, title).await;
                    }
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
                    goal.moment(
                        MomentKind::Pause,
                        if paused { "Paused work".into() } else { "Resumed work".into() },
                        None,
                    );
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
                    let id = self.add(&mut goal, command, key, caller.is_some()).await?;
                    child = Some(id);
                    if caller.is_none() && goal.worker(id)?.state != State::Held {
                        send = Delivery::User(
                            format!("I added task {id}. Schedule it when ready."),
                            Mode::Auto,
                        );
                    }
                }
                Command::Dispatch { child, instruction, scope, model, effort } => {
                    let raise = Raise { scope: scope.unwrap_or_default(), model, effort };
                    send = self.dispatch(&mut goal, child, instruction, raise, false).await?
                }
                Command::Commit { files, message, repo, candidate } => {
                    self.commit(&mut goal, files, message, repo.as_ref(), candidate).await?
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
                    let owner = goal.session;
                    let w = goal.change(child)?;
                    if w.state == State::Held || w.role != Role::Builder {
                        return Err(Error::conflict(
                            "Only active builder checkouts can be handed over.",
                        ));
                    }
                    self.restore_worker(owner, w).await?;
                    self.stop(child).await?;
                    self.work.keep_open(child).await?;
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
                            Raise::default(),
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
                    if !goal.proof.as_ref().is_some_and(|p| !p.accepted && goal.is_proven_by(p))
                        || goal.candidate != candidate
                        || version == 0
                        || !self.standing(&goal).await?
                    {
                        return Err(stale());
                    }
                    let file = self.artefacts.find(task, &id, Some(version)).await?;
                    if file.session_id != Some(goal.session) {
                        return Err(Error::forbidden("Save the result from this lead session."));
                    }
                    let proof = goal.proof.as_mut().ok_or_else(stale)?;
                    proof.result = Some(Trial { id, version, title: file.title });
                }
                Command::Accept { candidate } => {
                    let proof = goal.proof.as_ref().ok_or_else(stale)?;
                    if !goal.is_proven_by(proof)
                        || proof.accepted
                        || goal.question.is_some()
                        || goal.criteria.is_empty()
                        || !proof.checks.iter().map(|c| &c.criterion).eq(goal.criteria.iter())
                        || goal.candidate != candidate
                        || proof.checks.iter().any(|c| c.verdict != Verdict::Passed)
                        || !self.standing(&goal).await?
                    {
                        return Err(Error::conflict(
                            "Check the exact current candidate before accepting it.",
                        ));
                    }
                    goal.proof.as_mut().ok_or_else(stale)?.accepted = true;
                    goal.moment(MomentKind::Done, "Accepted locally".into(), None);
                }
                Command::Tell { text, mode, question, candidate, reply_to } => {
                    check_message(&text)?;
                    let mut context = String::new();
                    if let Some(prompt) = &reply_to {
                        if question.is_some() || candidate.is_some() {
                            return Err(Error::invalid("Reply to one message at a time."));
                        }
                        context = self.reply_context(task, prompt.clone()).await?;
                    }
                    if let Some(id) = question {
                        context = format!(
                            "This is about the open question “{}”. No option is chosen yet.",
                            goal.asking(&id)?.choice.title
                        );
                    }
                    if let Some(tip) = candidate {
                        if goal.proof.as_ref().is_none_or(|p| p.stale || p.candidate != tip) {
                            return Err(stale());
                        }
                        context.push_str(&format!("This is feedback on candidate {tip}."));
                    }
                    context.push_str(&format!("\nPlan revision {}. Answer the person in a sentence or two. If this asks for work, start it at its size and say what runs.", goal.revision));
                    send = Delivery::About { note: context, text, mode, reply_to };
                }
            }
        } else {
            let Command::Start { session, brief, limits } = command else { return Err(stale()) };
            if caller.is_some() {
                return Err(Error::forbidden("Only a person can start a goal."));
            }
            let started = self.start(task, session, &brief, limits);
            let (started, roster) = tokio::join!(started, self.sessions.roster(session));
            goal = started?;
            self.tidy_name(&mut goal).await;
            // Before the goal exists: once it does, its lead has to be told.
            let repos = self.likely(&goal).await?;
            intro = Some(prompts::start(&goal, &roster, &repos));
            send = Delivery::User(brief, Mode::Auto);
        }
        goal.settle_undo();
        self.record(&goal, key.into(), child).await?;
        if goal.revision == 1 {
            // A promoted conversation may have a warm provider with an
            // ordinary MCP catalogue. Reconnect under its new role first.
            self.sessions.reserve_checkout(task, None).await?;
        }
        if let Some(worker) =
            goal.workers.iter().find(|w| Some(w.session) == caller && w.state != State::Assigned)
        {
            // Its lead is told at the end of this turn, also if it was told of an earlier one.
            if let Err(error) = self.sessions.take_up_again(worker.session, &worker.ticket).await {
                tracing::warn!(?error, task = %worker.task, "a late report may not wake its lead");
            }
            self.sessions.hold_after_report(worker.task);
        }
        for worker in goal.workers.iter().filter(|w| w.changed == goal.revision) {
            if worker.finished() || worker.state == State::Failed {
                self.release_after_turn(&goal, worker).await;
            }
        }
        if !goal.paused && goal.closed.is_none() {
            self.sessions.reserve_checkout(task, Some(goal.session)).await?;
        }
        let receipt = match send {
            Delivery::None => None,
            Delivery::About { note, text, mode, reply_to } => {
                let mut draft = Draft::text(text);
                draft.mode = mode;
                draft.envelope.note = Some(note);
                Some(self.sessions.ask_lead(goal.session, draft, reply_to).await?)
            }
            Delivery::User(text, mode) => {
                let mut draft = Draft::text(text);
                draft.mode = mode;
                if intro.is_some() {
                    draft.envelope.note = intro;
                } else if deciding {
                    draft.envelope.note = Some(format!(
                        "Plan revision {}. This answer grants no permission to publish, spend, approve access or take irreversible action. Dispatch only affected tasks.",
                        goal.revision
                    ));
                }
                let sent = self.sessions.send_recorded(goal.session, draft).await?;
                if resuming {
                    self.sessions.resume(goal.session).await?;
                }
                Some(sent)
            }
            Delivery::Assignment { session, ticket, text, mode, resume, beside } => {
                let task = self.sessions.row(session).await?.task;
                self.sessions.reserve_checkout(task, Some(session)).await?;
                let assignment = goal.worker(task)?;
                let message = Message {
                    request: ticket,
                    text: format!("{}\n\n{}", assignment.brief, text),
                    mode,
                    mentions: vec![],
                };
                let context = prompts::assignment(&goal, assignment, &beside);
                let sent =
                    self.sessions.assign_linked(goal.session, session, message, context).await?;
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
        let mut result = json!({"task":task,"session":goal.session,"revision":goal.revision,"child":child,"prompt":receipt.as_ref().map(|r|&r.id),"delivery":receipt.as_ref().map(|r|r.state.as_str())});
        if let Some(added) = child
            && !goal.repos.is_empty()
            && let Ok(root) = goal.root(goal.worker(added)?.repo)
        {
            // Where the lead reads, and where it makes a small change itself. Not the task of
            // that checkout: it is none of the goal's own, and was taken for one.
            let folder = self.work.checkout(root.task).await.ok().map(|checkout| checkout.path);
            result["repo"] = json!({"repo":root.repo,"name":root.name,
                "candidate":root.candidate,"yourCheckout":folder});
            if root.task != goal.task {
                result["repo"]["use"] = "yourCheckout is your own worktree of this repository, made for you. Edit there and call lead_commit with this repo. Never make another.".into();
            }
            if caller.is_some() && self.coordination.is_outdated(task) {
                result["repo"]["access"] = "Your agent can build and write in this checkout from your next turn. Until then it may be refused. Leave changes there to a builder, or end this turn first.".into();
            }
        }
        if let Some(id) = caller {
            let since = self.coordination.receipt(id, revision, goal.revision);
            result["updates"] = goal.updates(id, since);
            if plans {
                result["next"] =
                    "It is planned and does not run yet. Start it with lead_dispatch.".into();
            } else if starts {
                result["next"] = "It runs. Its result wakes you, so do not look after it. Go on with independent work, or end your turn.".into();
            } else if combines && goal.workers.iter().all(|w| w.state != State::Assigned) {
                result["next"] = "Nobody has checked this candidate. If nothing else is to be built, add one verifier with lead_task and dispatch it.".into();
            }
            if titled {
                result["title"] = goal.title.as_str().into();
            }
        }
        if let Some(closed) = &goal.closed {
            // Desktops refuse a receipt with a task that they did not name themselves. Those of
            // the other repositories close too, and the window hears of each like of any task.
            let named = |task: &&TaskId| goal.others().iter().all(|other| other.task != **task);
            result["closedTasks"] =
                closed.tasks.iter().filter(named).map(|task| json!(task)).collect();
        }
        Ok(result)
    }
}
