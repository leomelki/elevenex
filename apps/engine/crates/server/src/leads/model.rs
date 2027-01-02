use base::{Error, ProjectId, RepoId, Result, SessionId, TaskId};
use serde::{Deserialize, Serialize};
use session::Mode;

/// How long an outcome and the name of a task may be.
pub const OUTCOME: usize = 40;
/// What a lead may call its goal.
pub const TITLE: usize = 40;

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
    /// Home first. Empty while that is the only one.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repos: Vec<Repo>,
    pub undo: Option<Undo>,
}

/// A repository of a goal that works in several, with the task that holds its
/// combined work. What it says of home is also in the goal itself, where
/// clients and plans from before there were others look for it. Only
/// [`Goal::advance`] and [`Goal::publish`] change either.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Repo {
    pub repo: RepoId,
    pub name: String,
    pub path: String,
    pub task: TaskId,
    pub branch: String,
    pub candidate: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published: Option<Publication>,
}

/// Where the work of one repository comes together: a clean checkout on a
/// private branch, which only the lead moves.
#[derive(Clone, Debug)]
pub struct Root {
    /// `None` where the goal has no other repository.
    pub repo: Option<RepoId>,
    pub name: Option<String>,
    pub task: TaskId,
    pub branch: String,
    pub candidate: String,
}

impl Root {
    pub fn label(&self) -> String {
        match &self.name {
            Some(name) => format!("The lead’s checkout of {name}"),
            None => "The lead’s checkout".into(),
        }
    }
}

/// A commit of one repository.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Candidate {
    pub repo: RepoId,
    pub candidate: String,
}

/// Where a repository is published.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Destination {
    pub repo: RepoId,
    pub remote: String,
}

/// Where another repository was when a verifier got its snapshot.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Pin {
    pub repo: RepoId,
    pub name: String,
    pub candidate: String,
    /// A checkout at that commit, if this goal has changed the repository.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<TaskId>,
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
    /// Of the other repositories.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub remotes: Vec<Destination>,
    pub at: i64,
}

impl Closure {
    pub fn published(&self) -> bool {
        self.remote.is_some() || !self.remotes.is_empty()
    }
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

    /// What the person chose for everybody in this role.
    pub fn preset(&self, role: Role) -> Option<&str> {
        match role {
            Role::Builder => self.builder.as_deref(),
            Role::Investigator => self.investigator.as_deref(),
            Role::Verifier => self.verifier.as_deref(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Builder,
    Investigator,
    Verifier,
}

impl Role {
    pub fn name(self) -> &'static str {
        match self {
            Self::Builder => "builder",
            Self::Investigator => "investigator",
            Self::Verifier => "verifier",
        }
    }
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
    /// Left out where the goal has no other repository.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<RepoId>,
    /// Of a verifier: every other repository of the goal.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pins: Vec<Pin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// Why the lead chose this agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

impl Worker {
    pub fn finished(&self) -> bool {
        matches!(self.state, State::Integrated | State::Checked)
            || (self.role == Role::Investigator && self.state == State::Returned)
    }

    /// Nobody else may change what is in its scope.
    pub fn owns_files(&self) -> bool {
        self.role == Role::Builder
            && matches!(self.state, State::Assigned | State::Returned | State::Held)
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
    /// Of home.
    pub candidate: String,
    /// Of every other repository.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub candidates: Vec<Candidate>,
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
    /// What the verifier ran for it. Checked and added to its note, and no part of the plan.
    #[serde(default, skip_serializing)]
    pub ran: Option<String>,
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
        /// A better name for the goal than the start of its message.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        repo: Option<Named>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        harness: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effort: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        why: Option<String>,
    },
    Dispatch {
        child: TaskId,
        instruction: String,
        /// Paths it may change in addition.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scope: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effort: Option<String>,
    },
    /// A small change the lead made in its own checkout.
    Commit {
        files: Vec<String>,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        repo: Option<Named>,
        candidate: String,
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
        /// Of the other repositories.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        remotes: Vec<Destination>,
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

/// A repository as an agent names it.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Named {
    Id(RepoId),
    /// A folder, or an id that was sent as text.
    Path(String),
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

pub fn lines(values: &[String], max: usize) -> Result<()> {
    if values.is_empty() || values.len() > max {
        return Err(Error::invalid(format!("Provide 1 to {max} entries.")));
    }
    values.iter().try_for_each(|line| check(line, 360))
}

impl Goal {
    pub fn worker(&self, id: TaskId) -> Result<&Worker> {
        self.workers.iter().find(|w| w.task == id).ok_or_else(|| {
            Error::forbidden(format!("Task {id} is not a task of this goal. {}", self.children()))
        })
    }

    pub fn change(&mut self, id: TaskId) -> Result<&mut Worker> {
        self.worker(id)?;
        let revision = self.revision;
        let w = self.workers.iter_mut().find(|w| w.task == id).ok_or_else(stale)?;
        w.changed = revision;
        Ok(w)
    }

    /// What an agent may have meant that named another task.
    pub fn children(&self) -> String {
        if self.workers.is_empty() {
            return "It has none yet.".into();
        }
        let ids = self.workers.iter().map(|w| w.task.to_string()).collect::<Vec<_>>();
        format!("Use the child ids lead_task answered: {}.", ids.join(", "))
    }

    /// Work joined the candidate of a repository.
    pub fn progressed(&mut self, what: String, task: Option<TaskId>) {
        let fixing = self
            .proof
            .as_ref()
            .is_some_and(|p| p.checks.iter().any(|c| c.verdict == Verdict::Failed));
        if fixing {
            self.moment(MomentKind::Fixed, format!("Fix · {what}"), task);
        } else {
            self.moment(MomentKind::Joined, what, task);
        }
    }

    /// Home first.
    pub fn roots(&self) -> Vec<Root> {
        if self.repos.is_empty() {
            return vec![self.home()];
        }
        self.repos
            .iter()
            .map(|r| Root {
                repo: Some(r.repo),
                name: Some(r.name.clone()),
                task: r.task,
                branch: r.branch.clone(),
                candidate: r.candidate.clone(),
            })
            .collect()
    }

    fn home(&self) -> Root {
        Root {
            repo: self.repos.first().map(|home| home.repo),
            name: self.repos.first().map(|home| home.name.clone()),
            task: self.task,
            branch: self.branch.clone(),
            candidate: self.candidate.clone(),
        }
    }

    /// The one of a worker. Without a repository it is home.
    pub fn root(&self, repo: Option<RepoId>) -> Result<Root> {
        match repo {
            None => Ok(self.home()),
            Some(_) => self
                .roots()
                .into_iter()
                .find(|root| root.repo == repo)
                .ok_or_else(|| Error::not_found("This goal does not use that repository.")),
        }
    }

    pub fn others(&self) -> &[Repo] {
        self.repos.get(1..).unwrap_or_default()
    }

    /// The work of one repository is on another commit. What was proven before is not about it.
    pub fn advance(&mut self, root: TaskId, candidate: String) {
        if let Some(repo) = self.repos.iter_mut().find(|repo| repo.task == root) {
            repo.candidate.clone_from(&candidate);
        }
        if root == self.task {
            self.candidate = candidate;
        }
        self.invalidate();
    }

    pub fn publish(&mut self, root: TaskId, publication: Publication) {
        if let Some(repo) = self.repos.iter_mut().find(|repo| repo.task == root) {
            repo.published = Some(publication.clone());
        }
        if root == self.task {
            self.published = Some(publication);
        }
    }

    /// Whether a proof is about all that there is, as it is now.
    pub fn is_proven_by(&self, proof: &Proof) -> bool {
        !proof.stale
            && proof.candidate == self.candidate
            && proof.candidates.len() == self.others().len()
            && self.others().iter().all(|other| {
                proof
                    .candidates
                    .iter()
                    .any(|known| known.repo == other.repo && known.candidate == other.candidate)
            })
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

    /// A worker ended without handing in. This is news and no decision, so nothing that the lead
    /// does about it is out of date: `changed` and `basis` stay.
    pub fn stuck(&mut self, task: TaskId, how: &session::Ended) {
        let Some(w) = self.workers.iter_mut().find(|w| w.task == task) else { return };
        w.state = State::Blocked;
        w.note.clone_from(&how.why);
        w.failures += u32::from(how.failed);
        let label = format!("Blocked · {}", w.name);
        self.moment(MomentKind::Blocked, label, Some(task));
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    /// As engines wrote it before a goal could have several repositories.
    fn old() -> Value {
        json!({"task":1,"project":1,"session":1,"title":"Feature","branch":"feature","brief":"Do it",
            "revision":9,"basis":8,"direction":0,"started":5,"summary":"Example","next":"Check",
            "criteria":["Builds"],"limits":{"parallel":null,"assignments":null,"integrate":true,
                "builder":null,"investigator":null,"verifier":null},
            "paused":false,"used":2,"workers":[{"task":2,"session":2,"name":"Build","group":"Code",
                "branch":"build","role":"builder","brief":"Do it","scope":["src"],"after":[],
                "base":"aa","tip":"bb","state":"integrated","note":"","ticket":"t","failures":0,
                "agent":"claude","changed":4,"replaces":null}],
            "question":null,"proof":{"task":3,"session":3,"candidate":"bb","checker":"claude",
                "checks":[{"criterion":"Builds","verdict":"passed","observation":"Yes","proof":null}],
                "open":[],"headline":"","checkedAt":7,"attempts":[1],"gaps":"","risk":"","undo":"",
                "stale":false,"accepted":true,"result":null},
            "candidate":"bb","changes":[],"dated":[],"moments":[],
            "closed":{"tasks":[2,1],"remote":"origin","at":9},
            "published":{"candidate":"bb","remote":"origin"},"undo":null})
    }

    #[test]
    fn a_goal_with_one_repository_reads_and_writes_as_before() {
        let goal: Goal = serde_json::from_value(old()).unwrap();
        assert_eq!(serde_json::to_value(&goal).unwrap(), old());
        assert!(goal.is_proven_by(goal.proof.as_ref().unwrap()));
        assert_eq!(goal.roots().len(), 1);
        assert_eq!(goal.root(goal.workers[0].repo).unwrap().candidate, "bb");
        let (card, ..) = goal.card();
        assert!(card.get("repos").is_none() && card["published"] == true);
        assert!(card.get("support").is_none());
    }

    #[test]
    fn a_card_names_the_tasks_nobody_converses_in() {
        let mut goal: Goal = serde_json::from_value(old()).unwrap();
        let repo = |id: i64| json!({"repo":id,"name":"r","path":"","task":id,"branch":"b","candidate":"c"});
        goal.repos = serde_json::from_value(json!([repo(1), repo(5), repo(6)])).unwrap();
        let verifier = |goal: &mut Goal, task: i64, state: State, pins: std::ops::Range<i64>| {
            let mut worker = goal.workers[0].clone();
            (worker.task, worker.role, worker.state) =
                (TaskId::from_row(task), Role::Verifier, state);
            worker.pins = pins
                .map(|pin| Pin {
                    repo: RepoId::from_row(5),
                    name: "r".into(),
                    candidate: "c".into(),
                    task: (pin % 10 != 0).then(|| TaskId::from_row(pin)),
                })
                .collect();
            goal.workers.push(worker);
        };
        verifier(&mut goal, 10, State::Assigned, 100..103);
        verifier(&mut goal, 11, State::Failed, 200..203);
        verifier(&mut goal, 12, State::Checked, 300..303);
        let support = |goal: &Goal| goal.card().0["support"].clone();
        // Without home, without a repository that needed no copy, and what is due first.
        assert_eq!(support(&goal), json!([5, 6, 101, 102, 301, 302, 201, 202]));
        for more in 0..5 {
            verifier(&mut goal, 20 + more, State::Checked, 1000 + more * 100..1019 + more * 100);
        }
        let many = support(&goal);
        assert_eq!(many.as_array().unwrap().len(), 64);
        assert_eq!(many.as_array().unwrap()[..4], [json!(5), json!(6), json!(101), json!(102)]);
    }

    #[test]
    fn a_proof_names_every_repository_as_it_is() {
        let mut goal: Goal = serde_json::from_value(old()).unwrap();
        let repo = |id, task: i64, candidate: &str| Repo {
            repo: RepoId::from_row(id),
            name: format!("r{id}"),
            path: String::new(),
            task: TaskId::from_row(task),
            branch: "b".into(),
            candidate: candidate.into(),
            published: None,
        };
        goal.repos = vec![repo(1, 1, "bb"), repo(2, 9, "cc")];
        let mut proof = goal.proof.clone().unwrap();
        assert!(!goal.is_proven_by(&proof), "it leaves one out");
        let about = |id, candidate: &str| {
            vec![Candidate { repo: RepoId::from_row(id), candidate: candidate.into() }]
        };
        proof.candidates = about(2, "old");
        assert!(!goal.is_proven_by(&proof));
        proof.candidates = about(2, "cc");
        assert!(goal.is_proven_by(&proof));
        goal.advance(TaskId::from_row(1), "dd".into());
        assert_eq!((&*goal.candidate, &*goal.repos[0].candidate), ("dd", "dd"));
        assert!(goal.proof.as_ref().unwrap().stale && !goal.is_proven_by(&proof));
    }

    #[test]
    fn requests_from_before_keep_their_digest() {
        let old = json!({"requestId":"a","task":1,"revision":3,"command":{"action":"close",
            "candidate":"bb","remote":null,"children":[2]}});
        let request: Request = serde_json::from_value(old.clone()).unwrap();
        assert_eq!(serde_json::to_value(&request).unwrap(), old);
    }
}
