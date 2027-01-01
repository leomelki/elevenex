use base::{Error, ProjectId, Result, SessionId, TaskId};
use serde::{Deserialize, Serialize};
use session::Mode;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Goal {
    pub task: TaskId,
    pub project: ProjectId,
    pub session: SessionId,
    pub title: String,
    pub branch: String,
    pub brief: String,
    pub revision: u32,
    /// The last change that needs the lead to reconsider an earlier decision.
    /// A progress note advances the display revision only.
    #[serde(default)]
    pub basis: u32,
    #[serde(default)]
    pub direction: u32,
    #[serde(default)]
    pub started: i64,
    pub summary: String,
    pub next: String,
    pub criteria: Vec<String>,
    pub limits: Limits,
    pub paused: bool,
    pub used: u32,
    pub workers: Vec<Worker>,
    pub question: Option<Question>,
    pub proof: Option<Proof>,
    pub candidate: String,
    pub changes: Vec<String>,
    /// When each of `changes` happened. Shorter for plans from before it was kept.
    #[serde(default)]
    pub dated: Vec<i64>,
    #[serde(default)]
    pub moments: Vec<Moment>,
    #[serde(default)]
    pub closed: Option<Closure>,
    /// What this engine pushed. Reopening never changes the remote.
    #[serde(default)]
    pub published: Option<Publication>,
    pub undo: Option<Undo>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Publication {
    pub candidate: String,
    pub remote: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Closure {
    pub tasks: Vec<TaskId>,
    pub remote: Option<String>,
    pub at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Moment {
    pub revision: u32,
    pub at: i64,
    pub kind: MomentKind,
    pub text: String,
    pub task: Option<TaskId>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MomentKind {
    Plan,
    Added,
    Joined,
    Failed,
    Fixed,
    Passed,
    Blocked,
    Returned,
    Asked,
    Decided,
    Pause,
    Done,
    Closed,
    Reopened,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Undo {
    pub question: Question,
    pub previous: Vec<Impact>,
    /// The option that was taken, to say what would be undone.
    #[serde(default)]
    pub chosen: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Limits {
    pub parallel: Option<usize>,
    pub assignments: Option<u32>,
    pub integrate: bool,
    pub builder: Option<String>,
    pub investigator: Option<String>,
    pub verifier: Option<String>,
}

impl Limits {
    pub fn validate(&self) -> Result<()> {
        if self.parallel.is_some_and(|n| !(1..=64).contains(&n))
            || self.assignments.is_some_and(|n| !(1..=10000).contains(&n))
        {
            return Err(Error::invalid(
                "Leave blank for no limit, or choose 1–64 workers and 1–10,000 assignments.",
            ));
        }
        for id in [&self.builder, &self.investigator, &self.verifier].into_iter().flatten() {
            check(id, 128)?;
        }
        Ok(())
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Builder,
    Investigator,
    Verifier,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Planned,
    Assigned,
    Blocked,
    Returned,
    Integrated,
    Held,
    Checked,
    Failed,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Worker {
    pub task: TaskId,
    pub session: SessionId,
    pub name: String,
    pub group: String,
    pub branch: String,
    pub role: Role,
    pub brief: String,
    pub scope: Vec<String>,
    pub after: Vec<TaskId>,
    pub base: String,
    pub tip: Option<String>,
    pub state: State,
    pub note: String,
    pub ticket: String,
    pub failures: u32,
    pub agent: String,
    pub changed: u32,
    #[serde(default)]
    pub replaces: Option<TaskId>,
}

impl Worker {
    pub fn finished(&self) -> bool {
        matches!(self.state, State::Integrated | State::Checked)
            || (self.role == Role::Investigator && self.state == State::Returned)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Impact {
    pub task: TaskId,
    pub brief: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OptionPlan {
    pub title: String,
    pub values: Vec<String>,
    pub risk: String,
    pub impacts: Vec<Impact>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Choice {
    pub title: String,
    pub reason: String,
    pub evidence: String,
    pub measures: Vec<String>,
    pub options: Vec<OptionPlan>,
    /// For each measure, the option that does better on it. -1 where none does.
    #[serde(default)]
    pub better: Vec<i32>,
    pub recommend: usize,
    pub waiting: String,
    pub continues: String,
    pub urgent: bool,
    pub delegable: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Question {
    pub id: String,
    pub created: i64,
    pub deferred: bool,
    pub choice: Choice,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Proof {
    pub task: TaskId,
    pub session: SessionId,
    pub candidate: String,
    pub checker: String,
    pub checks: Vec<Finding>,
    #[serde(default)]
    pub open: Vec<OpenPoint>,
    #[serde(default)]
    pub headline: String,
    #[serde(default, rename = "checkedAt")]
    pub checked_at: i64,
    #[serde(default)]
    pub attempts: Vec<u32>,
    pub gaps: String,
    pub risk: String,
    pub undo: String,
    pub stale: bool,
    pub accepted: bool,
    pub result: Option<Trial>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Trial {
    pub id: String,
    pub version: u32,
    pub title: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Finding {
    pub criterion: String,
    pub verdict: Verdict,
    pub observation: String,
    pub proof: Option<Visual>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum Visual {
    Change {
        before: f64,
        after: f64,
        unit: String,
    },
    Count {
        value: u32,
        unit: String,
        #[serde(default)]
        items: Vec<String>,
    },
    Shots {
        shots: Vec<Shot>,
    },
}

/// References are local to the checking task, never URLs or paths from the agent.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Shot {
    pub id: String,
    pub version: u32,
    pub label: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OpenPoint {
    pub kind: Concern,
    pub text: String,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Concern {
    Risk,
    Untested,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Passed,
    Failed,
    Untested,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub request_id: String,
    pub task: TaskId,
    pub revision: u32,
    pub command: Command,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum Command {
    Start {
        session: SessionId,
        brief: String,
        limits: Limits,
    },
    Limits {
        limits: Limits,
    },
    Pause {
        paused: bool,
    },
    Plan {
        summary: String,
        next: String,
        criteria: Vec<String>,
    },
    Add {
        name: String,
        group: String,
        role: Role,
        brief: String,
        scope: Vec<String>,
        after: Vec<TaskId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        replaces: Option<TaskId>,
        #[serde(default)]
        mine: bool,
    },
    Dispatch {
        child: TaskId,
        instruction: String,
    },
    Hold {
        child: TaskId,
        reason: String,
    },
    Take {
        child: TaskId,
    },
    Handback {
        child: TaskId,
        note: String,
    },
    Report {
        ticket: String,
        status: Report,
        note: String,
        #[serde(default)]
        files: Vec<String>,
        evidence: Option<Evidence>,
    },
    Integrate {
        child: TaskId,
        tip: String,
        candidate: String,
    },
    Question {
        choice: Choice,
    },
    Decide {
        question: String,
        answer: Answer,
    },
    Defer {
        question: String,
    },
    Undo,
    Result {
        candidate: String,
        id: String,
        version: u32,
    },
    Accept {
        candidate: String,
    },
    Close {
        candidate: String,
        remote: Option<String>,
        children: Vec<TaskId>,
    },
    Reopen,
    Read {
        prompt: String,
    },
    Tell {
        text: String,
        mode: Mode,
        question: Option<String>,
        candidate: Option<String>,
        #[serde(rename = "replyTo", default, skip_serializing_if = "Option::is_none")]
        reply_to: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Report {
    Progress,
    Blocked,
    Ready,
    Checked,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Evidence {
    pub candidate: String,
    pub checks: Vec<Finding>,
    #[serde(default)]
    pub open: Vec<OpenPoint>,
    #[serde(default)]
    pub headline: String,
    // Older verifiers still return the three prose fields.
    #[serde(default)]
    pub gaps: String,
    #[serde(default)]
    pub risk: String,
    #[serde(default)]
    pub undo: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Answer {
    Option {
        index: usize,
        /// A condition the person attached to it.
        #[serde(default)]
        note: String,
    },
    Custom {
        text: String,
    },
    Delegate,
}

pub fn check(text: &str, max: usize) -> Result<()> {
    if text.trim().is_empty() || text.len() > max || text.contains('\0') {
        return Err(Error::invalid(format!("Provide non-empty text up to {max} bytes.")));
    }
    Ok(())
}

pub fn short(field: &str, text: &str, max: usize) -> Result<()> {
    if text.trim().is_empty() || text.chars().count() > max || text.chars().any(char::is_control) {
        return Err(Error::invalid(format!(
            "{field} needs one line of 1–{max} characters. Shorten it and submit with a new requestId."
        )));
    }
    Ok(())
}

pub fn lines(values: &[String], max: usize) -> Result<()> {
    if values.is_empty() || values.len() > max {
        return Err(Error::invalid(format!("Provide 1 to {max} entries.")));
    }
    values.iter().try_for_each(|line| check(line, 360))
}

impl Goal {
    pub fn worker(&self, id: TaskId) -> Result<&Worker> {
        self.workers
            .iter()
            .find(|w| w.task == id)
            .ok_or_else(|| Error::forbidden("This task is outside the goal."))
    }

    pub fn change(&mut self, id: TaskId) -> Result<&mut Worker> {
        let w = self
            .workers
            .iter_mut()
            .find(|w| w.task == id)
            .ok_or_else(|| Error::forbidden("This task is outside the goal."))?;
        w.changed = self.revision;
        Ok(w)
    }

    pub fn moment(&mut self, kind: MomentKind, text: String, task: Option<TaskId>) {
        let at = base::Millis::now().0;
        let label = text.split_whitespace().collect::<Vec<_>>().join(" ");
        let label = if label.chars().count() > 32 {
            format!("{}…", label.chars().take(31).collect::<String>().trim_end())
        } else {
            label
        };
        self.moments.insert(0, Moment { revision: self.revision, at, kind, text: label, task });
        self.moments.truncate(24);
        self.changes.insert(0, base::clip(&text, 600).text.to_owned());
        self.changes.truncate(12);
        self.dated.insert(0, at);
        self.dated.truncate(12);
    }

    /// A choice can be taken back while its question is the last one and every
    /// task it changed can still be given its earlier brief.
    pub fn settle_undo(&mut self) {
        let open = |undo: &Undo| {
            self.question.is_none()
                && undo.previous.iter().all(|p| {
                    self.worker(p.task).is_ok_and(|w| !w.finished() && w.state != State::Held)
                })
        };
        if !self.undo.as_ref().is_some_and(open) {
            self.undo = None;
        }
    }

    pub fn invalidate(&mut self) {
        if let Some(proof) = &mut self.proof {
            proof.stale = true;
        }
    }

    pub fn asking(&self, id: &str) -> Result<&Question> {
        self.question.as_ref().filter(|q| q.id == id).ok_or_else(stale)
    }
}

pub fn stale() -> Error {
    Error::conflict("The plan changed. Check the latest version before continuing.")
        .code("stale-plan")
}
