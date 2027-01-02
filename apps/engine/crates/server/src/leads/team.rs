use super::{Delivery, Leads, model::*, repos::TEAM};
use base::{Error, Result, TaskId, TaskResource, Topic};
use git::{NewCommit, Oid, Pick, RepoPath};
use session::{ListQuery, Mode, NamedBy, View};
use std::time::Duration;
use work::{NewTask, StartWith};

fn oid(s: &str) -> Result<Oid> {
    Oid::from_hex(s.as_bytes()).ok_or_else(stale)
}

pub(super) fn overlaps(a: &str, b: &str) -> bool {
    let a = a.trim_end_matches('/').to_lowercase();
    let b = b.trim_end_matches('/').to_lowercase();
    a == "."
        || b == "."
        || a == b
        || a.starts_with(&format!("{b}/"))
        || b.starts_with(&format!("{a}/"))
}

/// More than it was first given.
#[derive(Default)]
pub(super) struct Raise {
    pub scope: Vec<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
}

fn check_scope(scope: &[String]) -> Result<()> {
    lines(scope, 12)?;
    for path in scope.iter().filter(|path| *path != ".") {
        RepoPath::parse(path.trim_end_matches('/'))?;
    }
    Ok(())
}

fn is_within(file: &str, scope: &[String]) -> bool {
    scope.iter().any(|path| {
        path == "." || file == path || file.starts_with(&format!("{}/", path.trim_end_matches('/')))
    })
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

    pub async fn add(
        &self,
        goal: &mut Goal,
        command: Command,
        key: &str,
        by_lead: bool,
    ) -> Result<TaskId> {
        let Command::Add {
            name,
            group,
            role,
            brief,
            scope,
            mut after,
            replaces,
            mine,
            repo,
            harness,
            model,
            effort,
            why,
        } = command
        else {
            return Err(stale());
        };
        // What the lead did itself is there already. Some name the goal for it.
        after.retain(|id| *id != goal.task);
        check(&brief, 4000)?;
        check_scope(&scope)?;
        if goal.workers.len() + goal.others().len() >= TEAM || after.len() > 16 {
            return Err(Error::invalid(
                "Use at most 64 tasks and other repositories, and 16 prerequisites per task.",
            ));
        }
        if let Some(other) = after.iter().find(|id| goal.worker(**id).is_err()) {
            return Err(Error::invalid(format!(
                "after names task {other}, which is not a task of this goal. {}",
                goal.children()
            )));
        }
        if let Some(old) = replaces
            && (role != Role::Verifier
                || goal.worker(old)?.state != State::Failed
                || goal.workers.iter().any(|w| w.replaces == Some(old)))
        {
            return Err(Error::invalid("A new verifier can replace one failed check once."));
        }
        let preset = goal.limits.preset(role).map(str::to_owned);
        // Before anything is made, so that a wrong name costs nothing.
        let chosen = if harness.is_some() || model.is_some() || effort.is_some() {
            if by_lead && let Some(preset) = &preset {
                return Err(self.preset_wins(role, preset).await?);
            }
            Some(self.sessions.choose_agent(goal.session, harness, model, effort).await?)
        } else {
            None
        };
        let root = self.root_for(goal, repo.as_ref(), key).await?;
        let current = self.tip(&root).await?;
        if current != root.candidate {
            return Err(stale());
        }
        let pins = match role {
            Role::Verifier => self.pin(goal, &root, &name, key).await?,
            _ => Vec::new(),
        };
        let start = match role {
            Role::Verifier | Role::Investigator => StartWith::Snapshot(current.clone()),
            Role::Builder => StartWith::NewBranch { name: None, base: Some(current.clone()) },
        };
        let new = NewTask {
            repo: self.work.task(root.task).await?.repo_id,
            name: name.clone(),
            start,
            request_id: format!("lead-{key}"),
            creator: Some(goal.session),
            temporary: by_lead && !mine,
            draft: String::new(),
        };
        let made = async {
            let child = self.work.create_task(new).await?;
            let (task, _) = self.prepared(child.id).await?;
            let query = ListQuery { task: task.id, view: View::Roots, cursor: None, limit: 1 };
            let row = self.sessions.list(query).await?.rows.into_iter().next().ok_or_else(stale)?;
            // Its lead and the person read of it by this name. Without one the agent would make
            // one up from its brief.
            self.sessions.rename(row.id, Some(name.clone()), NamedBy::Agent).await?;
            if let Some((harness, selection)) = chosen {
                self.sessions.staff(goal.session, row.id, &harness, selection).await?;
            } else if let Some(preset) = &preset {
                self.sessions.apply_preset(row.id, preset).await?;
            } else {
                let (harness, selection) = self.sessions.usual_agent(goal.session).await?;
                if row.harness != harness {
                    self.sessions.staff(goal.session, row.id, &harness, selection).await?;
                } else if row.selection != selection {
                    self.sessions.reselect(row.id, selection).await?;
                }
            }
            self.stop(task.id).await?;
            Ok::<_, Error>((task, self.sessions.row(row.id).await?))
        };
        let (task, row) = match made.await {
            Ok(made) => made,
            Err(error) => {
                self.release_pins(goal, &pins).await;
                return Err(error);
            }
        };
        let id = task.id;
        goal.moment(MomentKind::Added, name.clone(), Some(id));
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
            agent: row.selection.model.clone().unwrap_or_else(|| row.harness.clone()),
            changed: goal.revision,
            replaces,
            repo: root.repo,
            pins,
            harness: Some(row.harness),
            model: row.selection.model,
            effort: row.selection.effort,
            why,
        });
        Ok(id)
    }

    pub(super) async fn dispatch(
        &self,
        goal: &mut Goal,
        child: TaskId,
        instruction: String,
        raise: Raise,
        handback: bool,
    ) -> Result<Delivery> {
        check(&instruction, 4000)?;
        let mut w = goal.worker(child)?.clone();
        for path in &raise.scope {
            if !w.scope.contains(path) {
                w.scope.push(path.clone());
            }
        }
        check_scope(&w.scope)?;
        let root = goal.root(w.repo)?;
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
        if goal.limits.parallel.is_some_and(|n| {
            let active = self.sessions.active();
            goal.workers
                .iter()
                .filter(|other| {
                    other.task != child
                        && (other.state == State::Assigned
                            || active.iter().any(|(s, _, _)| *s == other.session))
                })
                .nth(n - 1)
                .is_some()
        }) || goal.limits.assignments.is_some_and(|n| goal.used >= n)
        {
            return Err(Error::conflict(
                "The person's worker or assignment limit was reached. Wait for a slot or report the limit.",
            ));
        }
        if w.role == Role::Builder
            && goal.workers.iter().any(|a| {
                a.task != child
                    && a.owns_files()
                    && a.repo == w.repo
                    && a.scope.iter().any(|b| w.scope.iter().any(|c| overlaps(b, c)))
            })
        {
            return Err(Error::conflict(
                "An owner already has overlapping files. Integrate their result or pause their work first.",
            ));
        }
        let raised = raise.model.is_some() || raise.effort.is_some();
        if raised && let Some(preset) = goal.limits.preset(w.role) {
            return Err(self.preset_wins(w.role, preset).await?);
        }
        if w.role == Role::Verifier && goal.criteria.is_empty() {
            return Err(Error::conflict(
                "There is nothing to check yet. Set the outcomes with lead_plan first.",
            ));
        }
        let selection = if raised {
            let Raise { model, effort, .. } = raise;
            Some(self.sessions.choose_again(w.session, model, effort).await?)
        } else {
            None
        };
        self.restore_worker(goal.session, &w).await?;
        self.sessions.check_worker(goal.session, w.session).await?;
        let status = self.tree(child).await?.status().await?;
        if status.operation.is_some()
            || status.head.branch.as_deref().unwrap_or_default() != w.branch
        {
            return Err(stale());
        }
        let tip = status.head.commit.ok_or_else(stale)?;
        if correction && (!status.is_clean() || w.tip.as_deref() != Some(&tip.to_string())) {
            return Err(stale());
        }
        let mut base = w.base.clone();
        if w.role == Role::Verifier
            && (root.candidate != base
                || !status.is_clean()
                || tip.to_string() != base
                || !self.pinned(goal, &w).await?)
        {
            return Err(Error::conflict("Create a fresh verifier snapshot for this candidate."));
        }
        if w.role == Role::Builder
            && (w.ticket.is_empty() || correction)
            && root.candidate != base
            && !handback
        {
            let tree = self.tree(child).await?;
            let _guard = self.work.hold(child)?;
            let turn = tree
                .repository()
                .exclusive("updating a worker base", Duration::from_secs(30))
                .await?;
            base = tree
                .combine_candidate(&turn, &w.branch, tip, oid(&root.candidate)?)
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
        let beside = match w.role {
            Role::Verifier => self.beside(&w.pins).await?,
            _ => self.combined(goal, &root).await?,
        };
        if let Some(selection) = &selection {
            // Its settings can only be changed while it may write.
            self.sessions.reserve_checkout(child, Some(w.session)).await?;
            let changed = self.sessions.reselect(w.session, selection.clone()).await;
            if changed.is_err() && w.state != State::Assigned {
                self.sessions.reserve_checkout(child, None).await?;
            }
            changed?;
        }
        if matches!(w.role, Role::Builder | Role::Verifier) {
            goal.invalidate();
        }
        let worker = goal.change(child)?;
        if let Some(selection) = selection {
            if let Some(model) = &selection.model {
                worker.agent.clone_from(model);
            }
            worker.model = selection.model;
            worker.effort = selection.effort;
        }
        worker.scope = w.scope;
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
            text: direction,
            mode: if handback { Mode::Queue } else { Mode::Auto },
            resume: handback,
            beside,
        })
    }

    /// Why a lead cannot choose the agent of this role.
    async fn preset_wins(&self, role: Role, preset: &str) -> Result<Error> {
        let presets = self.sessions.presets().await?.value;
        let name = presets.get(preset).map_or("a preset", |preset| preset.name.as_str());
        Ok(Error::forbidden(format!(
            "The person chose {name} for every {}. Leave out harness, model and effort.",
            role.name()
        ))
        .code("preset-chosen"))
    }

    pub async fn report(
        &self,
        goal: &mut Goal,
        session: base::SessionId,
        command: Command,
    ) -> Result<()> {
        let Command::Report { ticket, status, mut note, files, evidence } = command else {
            return Err(stale());
        };
        check(&note, 2400)?;
        let w = goal
            .workers
            .iter()
            .find(|w| w.session == session && w.ticket == ticket && w.state == State::Assigned)
            .cloned()
            .ok_or_else(|| {
                Error::conflict(
                    "This ticket is no longer assigned to you. Stop and wait for the lead.",
                )
                .code("stale-ticket")
            })?;
        let id = w.task;
        let state = match status {
            Report::Progress => State::Assigned,
            Report::Blocked => State::Blocked,
            Report::Ready if w.role != Role::Verifier => {
                if !files.is_empty() {
                    if files.len() > 256 || w.role != Role::Builder {
                        return Err(Error::forbidden("Only a builder may submit changed files."));
                    }
                    let outside: Vec<_> =
                        files.iter().filter(|file| !is_within(file, &w.scope)).take(8).collect();
                    if !outside.is_empty() {
                        let outside = outside.into_iter().cloned().collect::<Vec<_>>().join(", ");
                        return Err(Error::forbidden(format!(
                            "{outside} is outside this assignment, which has {}. Leave it out, or report blocked and name it, so that the lead can widen the scope.",
                            w.scope.join(", ")
                        ))
                        .code("outside-scope"));
                    }
                    let paths = files
                        .iter()
                        .map(|file| RepoPath::parse(file).map(Pick::file))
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
                if let Some(runs) = e.runs() {
                    note = base::clip(&format!("{note}\n{runs}"), 2400).text.to_owned();
                }
                let proof = self.verify(goal, &w, e).await?;
                let passed = proof.checks.iter().all(|c| c.verdict == Verdict::Passed);
                goal.proof = Some(proof);
                if passed { State::Checked } else { State::Failed }
            }
            _ => return Err(Error::forbidden("That result belongs to another role.")),
        };
        let row = goal.change(id)?;
        row.note = note;
        row.state = state;
        if state == State::Assigned {
            // Progress never replaces a ticket. It must not invalidate an
            // in-flight hold or steer targeting this same assignment.
            row.changed = w.changed;
        }
        if matches!(state, State::Blocked | State::Failed) {
            row.failures += 1;
        }
        match state {
            State::Failed => {
                let check = goal.proof.as_ref().and_then(|p| {
                    p.checks
                        .iter()
                        .find(|c| c.verdict == Verdict::Failed)
                        .or_else(|| p.checks.iter().find(|c| c.verdict == Verdict::Untested))
                });
                let label = check.map_or_else(
                    || "Checks need work".to_owned(),
                    |c| {
                        let state =
                            if c.verdict == Verdict::Failed { "Failed" } else { "Untested" };
                        format!("{state} · {}", c.criterion)
                    },
                );
                goal.moment(MomentKind::Failed, label, Some(id));
            }
            State::Checked => goal.moment(MomentKind::Passed, "All checks passed".into(), Some(id)),
            State::Blocked => {
                goal.moment(MomentKind::Blocked, format!("Blocked · {}", w.name), Some(id))
            }
            State::Returned if w.role == Role::Investigator => {
                goal.moment(MomentKind::Returned, w.name, Some(id))
            }
            _ => {}
        }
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
        let root = goal.root(w.repo)?;
        if candidate != root.candidate {
            return Err(Self::moved(goal, &root));
        }
        if w.role != Role::Builder
            || w.state != State::Returned
            || w.tip.as_ref() != Some(&tip)
            || !self.sessions.is_idle(w.session)
        {
            return Err(stale());
        }
        let _root = self.work.hold(root.task)?;
        let _child = self.work.hold(child)?;
        self.stop(child).await?;
        let tree = self.tree(root.task).await?;
        let repo = tree.repository();
        let turn = repo.exclusive("combining a lead result", Duration::from_secs(30)).await?;
        if self.clean(child, &w.branch).await? != tip
            || repo.merge_base(oid(&w.base)?, oid(&tip)?).await? != Some(oid(&w.base)?)
        {
            return Err(stale());
        }
        let merged =
            tree.combine_candidate(&turn, &root.branch, oid(&candidate)?, oid(&tip)?).await;
        self.bus.publish(Topic::Git(root.task));
        goal.advance(root.task, merged?.to_string());
        goal.change(child)?.state = State::Integrated;
        goal.progressed(w.name, Some(child));
        Ok(())
    }
}
