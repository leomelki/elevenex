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
    pub undo: Option<Undo>,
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
    pub parallel: usize,
    pub assignments: u32,
    pub integrate: bool,
    pub builder: Option<String>,
    pub investigator: Option<String>,
    pub verifier: Option<String>,
}

impl Limits {
    pub fn validate(&self) -> Result<()> {
        if !(1..=12).contains(&self.parallel) || !(1..=200).contains(&self.assignments) {
            return Err(Error::invalid("Choose 1–12 workers and 1–200 assignments."));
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
    Tell {
        text: String,
        mode: Mode,
        question: Option<String>,
        candidate: Option<String>,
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
    pub gaps: String,
    pub risk: String,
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

    pub fn log(&mut self, text: String) {
        self.changes.insert(0, base::clip(&text, 600).text.to_owned());
        self.changes.truncate(12);
        self.dated.insert(0, base::Millis::now().0);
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
    Error::conflict("This plan changed. Read the latest brief before continuing.")
        .code("stale-plan")
}
