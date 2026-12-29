use super::{Delivery, Leads, model::*, prompts};
use base::{Error, Result, TaskId, TaskResource, Topic};
use git::{NewCommit, Oid, Pick, RepoPath};
use session::{ListQuery, Mode, View};
use std::time::Duration;
use work::{NewTask, StartWith};

fn oid(s: &str) -> Result<Oid> {
    Oid::from_hex(s.as_bytes()).ok_or_else(stale)
}

fn overlaps(a: &str, b: &str) -> bool {
    let a = a.trim_end_matches('/').to_lowercase();
    let b = b.trim_end_matches('/').to_lowercase();
    a == "."
        || b == "."
        || a == b
        || a.starts_with(&format!("{b}/"))
        || b.starts_with(&format!("{a}/"))
}

impl Leads {
    pub async fn tree(&self, task: TaskId) -> Result<git::Worktree> {
        let checkout = self.work.checkout(task).await?;
        self.git.worktree(&checkout.path).await
    }

    pub async fn clean(&self, task: TaskId, branch: &str) -> Result<String> {
        let status = self.tree(task).await?.status().await?;
        if status.head.branch.as_deref().unwrap_or_default() != branch
            || !status.is_clean()
            || status.operation.is_some()
        {
            return Err(Error::conflict(
                "Check the branch and preserve any local changes before continuing.",
            )
            .code("dirty-candidate"));
        }
        Ok(status.head.commit.ok_or_else(stale)?.to_string())
    }

    pub async fn stop(&self, task: TaskId) -> Result<()> {
        if self.terminals.running(task) > 0 || self.apps.running(task) > 0 {
            return Err(Error::conflict(
                "Stop this task’s active terminal or app before taking control.",
            ));
        }
        self.sessions.reserve_checkout(task, None).await?;
        if self.sessions.running(task) > 0
            || self.terminals.running(task) > 0
            || self.apps.running(task) > 0
        {
            return Err(Error::conflict(
                "Work may still be stopping. Check the task and try again.",
            ));
        }
        Ok(())
    }

    pub async fn add(&self, goal: &mut Goal, command: Command, key: &str) -> Result<TaskId> {
        let Command::Add { name, group, role, brief, scope, after, mine } = command else {
            return Err(stale());
        };
        check(&name, 140)?;
        check(&group, 100)?;
        check(&brief, 4000)?;
        lines(&scope, 12)?;
        for path in &scope {
            if path != "." {
                RepoPath::parse(path.trim_end_matches('/'))?;
            }
        }
        if goal.workers.len() >= 64 || after.len() > 16 {
            return Err(Error::invalid("Use at most 64 tasks and 16 prerequisites per task."));
        }
        for id in &after {
            goal.worker(*id)?;
        }
        let current = self.clean(goal.task, &goal.branch).await?;
        if current != goal.candidate {
            return Err(stale());
        }
        let start = match role {
            Role::Verifier | Role::Investigator => StartWith::Snapshot(current.clone()),
            Role::Builder => StartWith::NewBranch { name: None, base: Some(current.clone()) },
        };
        let repo = self.work.checkout(goal.task).await?.repo;
        let new = NewTask {
            repo,
            name: name.clone(),
            start,
            request_id: format!("lead-{key}"),
            creator: Some(goal.session),
            temporary: false,
            draft: String::new(),
        };
        let child = self.work.create_task(new).await?;
        let task = self.work.settled(child.id, Duration::from_secs(90)).await?;
        if task.state != work::State::Ready {
            return Err(Error::conflict(format!(
                "Open task {} to resolve checkout setup. Nothing was dispatched.",
                task.id
            )));
        }
        let query = ListQuery { task: task.id, view: View::Roots, cursor: None, limit: 1 };
        let row = self.sessions.list(query).await?.rows.into_iter().next().ok_or_else(stale)?;
        let preset = match role {
            Role::Builder => &goal.limits.builder,
            Role::Investigator => &goal.limits.investigator,
            Role::Verifier => &goal.limits.verifier,
        };
        if let Some(preset) = preset {
            self.sessions.apply_preset(row.id, preset).await?;
        }
        let row = self.sessions.row(row.id).await?;
        self.stop(task.id).await?;
        let id = task.id;
        goal.log(format!("Added {name} · {role:?}"));
        goal.workers.push(Worker {
            task: id,
            session: row.id,
            name,
            role,
            group,
            brief,
            scope,
            after,
            branch: task.branch_name,
            base: current,
            tip: None,
            state: if mine { State::Held } else { State::Planned },
            note: String::new(),
            ticket: String::new(),
            failures: 0,
            agent: row.selection.model.unwrap_or(row.harness),
            changed: goal.revision,
        });
        Ok(id)
    }

    pub(super) async fn dispatch(
        &self,
        goal: &mut Goal,
        child: TaskId,
        instruction: String,
        handback: bool,
    ) -> Result<Delivery> {
        check(&instruction, 4000)?;
        let w = goal.worker(child)?.clone();
        self.sessions.check_worker(goal.session, w.session).await?;
        let correction = w.role == Role::Builder
            && w.state == State::Integrated
            && goal
                .proof
                .as_ref()
                .is_some_and(|p| !p.stale && p.checks.iter().any(|c| c.verdict == Verdict::Failed));
        if (w.state == State::Held) != handback || (w.finished() && !correction) {
            return Err(Error::conflict("Check ownership and completion before assigning work."));
        }
        if w.failures >= 2 && !handback {
            return Err(Error::conflict(
                "Two failures need a human review. Ask for direction before retrying.",
            ));
        }
        for id in &w.after {
            if !goal.worker(*id)?.finished() {
                return Err(Error::conflict(format!("Task {id} is not complete.")));
            }
        }
        let active = goal
            .workers
            .iter()
            .filter(|other| {
                other.task != child
                    && (other.state == State::Assigned || !self.sessions.is_idle(other.session))
            })
            .collect::<Vec<_>>();
        let reserved = usize::from(
            w.role != Role::Verifier
                && goal.limits.parallel > 1
                && !active.iter().any(|a| a.role == Role::Verifier),
        );
        if active.len() + reserved >= goal.limits.parallel || goal.used >= goal.limits.assignments {
            return Err(Error::conflict(
                "No assignment slot is free. One parallel slot is reserved for verification. Check Limits.",
            ));
        }
        if w.role == Role::Builder
            && goal.workers.iter().any(|a| {
                a.task != child
                    && a.role == Role::Builder
                    && matches!(a.state, State::Assigned | State::Returned | State::Held)
                    && a.scope.iter().any(|b| w.scope.iter().any(|c| overlaps(b, c)))
            })
        {
            return Err(Error::conflict(
                "An owner already has overlapping files. Integrate their result or pause their work first.",
            ));
        }
        let status = self.tree(child).await?.status().await?;
        if status.operation.is_some()
            || status.head.branch.as_deref().unwrap_or_default() != w.branch
        {
            return Err(stale());
        }
        let tip = status.head.commit.ok_or_else(stale)?;
        let mut base = w.base.clone();
        if w.role == Role::Verifier
            && (goal.candidate != base
                || !status.is_clean()
                || tip.to_string() != base
                || self.clean(goal.task, &goal.branch).await? != base)
        {
            return Err(Error::conflict("Create a fresh verifier snapshot for this candidate."));
        }
        if w.role == Role::Builder
            && (w.ticket.is_empty() || correction)
            && goal.candidate != base
            && !handback
        {
            let tree = self.tree(child).await?;
            let _guard = self.work.hold(child)?;
            let turn = tree
                .repository()
                .exclusive("updating a worker base", Duration::from_secs(30))
                .await?;
            base = tree
                .combine_candidate(&turn, &w.branch, tip, oid(&goal.candidate)?)
                .await?
                .to_string();
        }
        let direction = if handback {
            let paths =
                status.changes.iter().take(20).map(|c| c.path.to_string()).collect::<Vec<_>>();
            format!(
                "Handed back at {} with {} changed paths ({paths:?}). Preserve local edits. User note: {instruction}",
                tip, status.total
            )
        } else {
            instruction
        };
        if correction {
            goal.invalidate();
        }
        let worker = goal.change(child)?;
        worker.ticket = base::uuid();
        worker.note = base::clip(&direction, 600).text.to_owned();
        worker.base = base;
        worker.tip = None;
        worker.state = State::Assigned;
        if handback {
            worker.failures = 0;
        }
        goal.used += 1;
        let worker = goal.worker(child)?;
        Ok(Delivery::Assignment {
            session: worker.session,
            ticket: worker.ticket.clone(),
            text: prompts::assignment(goal, worker, &direction),
            mode: if handback { Mode::Queue } else { Mode::Auto },
            resume: handback,
        })
    }

    pub async fn report(
        &self,
        goal: &mut Goal,
        session: base::SessionId,
        command: Command,
    ) -> Result<()> {
        let Command::Report { ticket, status, note, files, evidence } = command else {
            return Err(stale());
        };
        check(&note, 2400)?;
        let w = goal
            .workers
            .iter()
            .find(|w| w.session == session && w.ticket == ticket && w.state == State::Assigned)
            .cloned()
            .ok_or_else(stale)?;
        let id = w.task;
        let state = match status {
            Report::Progress => State::Assigned,
            Report::Blocked => State::Blocked,
            Report::Ready if w.role != Role::Verifier => {
                if !files.is_empty() {
                    if files.len() > 256 || w.role != Role::Builder {
                        return Err(Error::forbidden("Only a builder may submit changed files."));
                    }
                    let paths = files
                        .iter()
                        .map(|file| {
                            if !w.scope.iter().any(|s| {
                                s == "."
                                    || file == s
                                    || file.starts_with(&format!("{}/", s.trim_end_matches('/')))
                            }) {
                                return Err(Error::forbidden(
                                    "A submitted path is outside this assignment.",
                                ));
                            }
                            RepoPath::parse(file).map(Pick::file)
                        })
                        .collect::<Result<Vec<_>>>()?;
                    let tree = self.tree(id).await?;
                    let head = tree.head().await?;
                    if head.branch.as_deref() != Some(&w.branch) {
                        return Err(stale());
                    }
                    let commit =
                        NewCommit { message: w.name.clone(), files: paths, on: head.commit };
                    self.work.commit(id, commit, false).await?;
                }
                let tip = self.clean(id, &w.branch).await?;
                if w.role == Role::Builder && tip == w.base {
                    return Err(Error::conflict("Submit your changed files or report a blocker."));
                }
                goal.change(id)?.tip = Some(tip);
                State::Returned
            }
            Report::Checked if w.role == Role::Verifier => {
                let e = evidence
                    .ok_or_else(|| Error::invalid("Provide the observations for this revision."))?;
                if e.candidate != w.base
                    || e.candidate != goal.candidate
                    || self.clean(id, "").await? != e.candidate
                    || self.clean(goal.task, &goal.branch).await? != e.candidate
                {
                    return Err(stale());
                }
                if goal.criteria.is_empty()
                    || !e.checks.iter().map(|c| &c.criterion).eq(goal.criteria.iter())
                {
                    return Err(Error::invalid("Cover every current criterion in order."));
                }
                for c in &e.checks {
                    check(&c.observation, 1200)?;
                }
                for text in [&e.gaps, &e.risk, &e.undo] {
                    check(text, 900)?;
                }
                let passed = e.checks.iter().all(|c| c.verdict == Verdict::Passed);
                goal.proof = Some(Proof {
                    task: id,
                    session,
                    candidate: e.candidate,
                    checks: e.checks,
                    checker: w.agent,
                    gaps: e.gaps,
                    risk: e.risk,
                    undo: e.undo,
                    stale: false,
                    accepted: false,
                    result: None,
                });
                if passed { State::Checked } else { State::Failed }
            }
            _ => return Err(Error::forbidden("That result belongs to another role.")),
        };
        let row = goal.change(id)?;
        row.note = note.clone();
        row.state = state;
        if matches!(state, State::Blocked | State::Failed) {
            row.failures += 1;
        }
        goal.log(format!("{} · {note}", w.name));
        Ok(())
    }

    pub async fn integrate(
        &self,
        goal: &mut Goal,
        child: TaskId,
        tip: String,
        candidate: String,
    ) -> Result<()> {
        if !goal.limits.integrate {
            return Err(Error::forbidden("The person has disabled local integration."));
        }
        let w = goal.worker(child)?.clone();
        if w.role != Role::Builder
            || w.state != State::Returned
            || w.tip.as_ref() != Some(&tip)
            || candidate != goal.candidate
            || !self.sessions.is_idle(w.session)
        {
            return Err(stale());
        }
        let _lead = self.work.hold(goal.task)?;
        let _child = self.work.hold(child)?;
        self.stop(child).await?;
        let tree = self.tree(goal.task).await?;
        let repo = tree.repository();
        let turn = repo.exclusive("combining a lead result", Duration::from_secs(30)).await?;
        if self.clean(child, &w.branch).await? != tip
            || repo.merge_base(oid(&w.base)?, oid(&tip)?).await? != Some(oid(&w.base)?)
        {
            return Err(stale());
        }
        let merged =
            tree.combine_candidate(&turn, &goal.branch, oid(&candidate)?, oid(&tip)?).await;
        self.bus.publish(Topic::Git(goal.task));
        goal.candidate = merged?.to_string();
        goal.invalidate();
        goal.change(child)?.state = State::Integrated;
        goal.log(format!(
            "{} joined {} at {}. Check the combined result.",
            w.name,
            goal.branch,
            &goal.candidate[..10]
        ));
        Ok(())
    }
}
