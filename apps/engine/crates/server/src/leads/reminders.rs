//! What a lead leaves behind when it comes to rest although only it can go on: edits that are
//! not committed, a task that was never started, a result that was never combined, a candidate
//! that nobody checked. It is told once.
//!
//! Nothing is looked at again and again. A lead that comes to rest is looked at, and only then.
//! Each reminder is about an exact state. `session` keeps that this was said, and refuses if the
//! lead has something else to do by now. What a reminder leads to can be the reason for one
//! of another kind, never of the same, so reminders alone do not keep a lead going.
//!
//! A worker without a report is told by its conversation, in the transaction that ends its turn.

use super::{Leads, model::*};
use base::{Result, digest_hex};
use git::{Change, Worktree};
use session::{GoalRole, Rest};

/// Files whose contents tell one state from another. Of more only the names do.
const READ: usize = 64;
const LARGE: u64 = 1 << 20;
const SHOWN: usize = 8;

/// Something to say, and the state it is about.
struct Due {
    kind: &'static str,
    state: Vec<String>,
    text: String,
}

/// A checkout with work that is not in the plan.
struct Left {
    root: Root,
    files: Vec<String>,
    /// Commits that the lead made by itself.
    commit: Option<String>,
}

impl Leads {
    pub(super) fn remind_leads(&self) {
        let (service, mut resting) = (self.clone(), self.sessions.resting());
        self.life.spawn(async move {
            while let Some(rest) = resting.recv().await {
                let leads = service.clone();
                service.life.spawn(async move {
                    if let Err(error) = leads.look_after(rest).await {
                        tracing::debug!(?error, session = %rest.session, "a lead at rest was not looked at");
                    }
                });
            }
        });
    }

    async fn look_after(&self, rest: Rest) -> Result<()> {
        let Some((task, GoalRole::Lead)) = self.sessions.goal_membership(rest.session).await?
        else {
            return Ok(());
        };
        let _turn = self.coordination.enter(task).await;
        let told = self.coordination.told(rest);
        let goal = self.read(task).await?;
        if goal.paused || goal.closed.is_some() || goal.question.is_some() {
            return Ok(());
        }
        let due = match self.edits(&goal).await? {
            Some(edits) => Some(edits),
            None => self.idle(&goal).await?,
        };
        let Some(Due { kind, state, text }) = due.filter(|due| !told.contains(&due.kind)) else {
            return Ok(());
        };
        let state = digest_hex(state.iter().map(String::as_bytes));
        let about = [kind, &*task.to_string(), &state];
        if self.sessions.remind(rest.session, &about, text).await? {
            self.coordination.tell(rest.session, kind);
            tracing::info!(%task, kind, "a lead rests and was told what is left");
        }
        Ok(())
    }

    async fn edits(&self, goal: &Goal) -> Result<Option<Due>> {
        // Without the right to commit it cannot deliver anything.
        if !goal.limits.integrate {
            return Ok(None);
        }
        let (mut left, mut state) = (Vec::new(), Vec::new());
        for root in goal.roots() {
            let tree = self.tree(root.task).await?;
            let status = tree.status().await?;
            let here = status.head.branch.as_deref() == Some(&root.branch);
            let tip = status.head.commit.map(|tip| tip.to_string()).unwrap_or_default();
            let moved = tip != root.candidate;
            if !here || status.operation.is_some() || (status.is_clean() && !moved) {
                continue;
            }
            state.extend([root.task.to_string(), tip.clone()]);
            for (at, change) in status.changes.iter().enumerate() {
                state.push(signature(&tree, change, at < READ).await);
            }
            let files = status.changes.iter().map(|change| change.path.to_string()).collect();
            left.push(Left { root, files, commit: moved.then_some(tip) });
        }
        let text = (!left.is_empty()).then(|| undelivered(goal, &left));
        Ok(text.map(|text| Due { kind: "edits", state, text }))
    }

    /// Nobody works, so nothing will wake this lead.
    async fn idle(&self, goal: &Goal) -> Result<Option<Due>> {
        if goal.limits.assignments.is_some_and(|most| goal.used >= most) {
            return Ok(None);
        }
        for w in &goal.workers {
            let waits = match w.state {
                State::Assigned => !self.has_ended(w).await?,
                // Its lead knows, and may have asked the person about it.
                State::Blocked | State::Held => true,
                _ => w.failures >= 2,
            };
            if waits {
                return Ok(None);
            }
        }
        let of = |wanted: &dyn Fn(&&Worker) -> bool| {
            goal.workers.iter().filter(wanted).take(SHOWN).collect::<Vec<_>>()
        };
        let names = |some: &[&Worker]| {
            let names = some.iter().map(|w| format!("{} ({})", w.task, w.name));
            names.collect::<Vec<_>>().join(", ")
        };
        let ids =
            |some: &[&Worker]| some.iter().map(|w| format!("{} {:?}", w.task, w.tip)).collect();

        let returned = of(&|w| w.role == Role::Builder && w.state == State::Returned);
        if !returned.is_empty() && goal.limits.integrate {
            let text = format!(
                "Nothing runs, and these returned but are not combined: {}. Compare each with its brief and call lead_integrate, or dispatch it again.",
                names(&returned)
            );
            return Ok(Some(Due { kind: "combine", state: ids(&returned), text }));
        }
        let ready = |id: &base::TaskId| goal.worker(*id).is_ok_and(Worker::finished);
        let planned = of(&|w| match w.state {
            State::Assigned => true,
            State::Planned => w.after.iter().all(ready),
            _ => false,
        });
        if !planned.is_empty() {
            let text = format!(
                "Nothing runs, and these tasks were not started or ended without handing in: {}. Call lead_dispatch for each, or lead_hold for what is not needed.",
                names(&planned)
            );
            return Ok(Some(Due { kind: "start", state: ids(&planned), text }));
        }
        let known = goal.proof.as_ref().is_some_and(|proof| goal.is_proven_by(proof));
        let mut changed = Vec::new();
        for root in goal.roots() {
            if !known && self.changed(&root).await? {
                changed.push(root.candidate);
            }
        }
        if changed.is_empty() {
            return Ok(None);
        }
        let text = format!(
            "Nothing runs, and nobody has checked candidate {}. Add one verifier with lead_task and start it with lead_dispatch. It has to run the change, not only read it.",
            changed.join(" and ")
        );
        Ok(Some(Due { kind: "check", state: changed, text }))
    }
}

impl Leads {
    /// Whether an assigned worker came to its end without a report. Not one that a person
    /// stopped: they know, and what it does next is theirs to say.
    async fn has_ended(&self, worker: &Worker) -> Result<bool> {
        Ok(self.sessions.is_idle(worker.session)
            && !self.sessions.snapshot(worker.session).await?.paused)
    }
}

async fn signature(tree: &Worktree, change: &Change, read: bool) -> String {
    let named = format!("{} {:?} {:?}", change.path, change.staged, change.unstaged);
    let Some(path) = change.path.within(tree.root()).filter(|_| read) else { return named };
    let content = match tokio::fs::metadata(&path).await {
        Ok(file) if file.is_file() && file.len() <= LARGE => {
            tokio::fs::read(&path).await.map(|bytes| digest_hex([&*bytes])).unwrap_or_default()
        }
        Ok(file) => file.len().to_string(),
        Err(_) => "gone".into(),
    };
    format!("{named} {content}")
}

fn undelivered(goal: &Goal, left: &[Left]) -> String {
    let edited: Vec<_> = left.iter().filter(|one| !one.files.is_empty()).map(Left::edits).collect();
    let mut said = Vec::new();
    if !edited.is_empty() {
        let plan = if goal.criteria.is_empty() { ", which also makes the plan" } else { "" };
        said.push(format!(
            "Your edits in {} are not delivered. Call lead_commit{plan}, or restore them. Touch only what you changed yourself.",
            edited.join(" and ")
        ));
    }
    for one in left.iter().filter(|one| one.files.is_empty()) {
        let (place, tip) = (one.place(), one.commit.as_deref().unwrap_or_default());
        said.push(format!(
            "The plan does not know commit {tip} in {place}. Call lead_plan, which takes it over."
        ));
    }
    said.join(" ")
}

impl Left {
    fn place(&self) -> String {
        self.root.name.clone().unwrap_or_else(|| "your checkout".into())
    }
    /// With what `lead_commit` asks for.
    fn edits(&self) -> String {
        let more = match self.files.len().saturating_sub(SHOWN) {
            0 => String::new(),
            more => format!(" and {more} more"),
        };
        let files = self.files.iter().take(SHOWN).cloned().collect::<Vec<_>>().join(", ");
        let repo = self.root.repo.map(|repo| format!(", repo {repo}")).unwrap_or_default();
        format!("{} (files {files}{more}{repo}, candidate {})", self.place(), self.root.candidate)
    }
}
