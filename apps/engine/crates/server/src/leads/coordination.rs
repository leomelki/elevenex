//! Only actions on the same goal wait for one another. The SQLite claim still
//! owns idempotency and recovery if a connection or the engine disappears.
use super::model::*;
use base::{SessionId, TaskId};
use parking_lot::Mutex;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{Value, json};
use std::sync::{Arc, Weak};
use tokio::sync::{Mutex as Turn, OwnedMutexGuard};

#[derive(Default)]
pub struct Coordination {
    turns: Mutex<FxHashMap<TaskId, Weak<Turn<()>>>>,
    cursors: Mutex<FxHashMap<SessionId, Cursor>>,
    /// Goals whose lead has an agent from before a repository joined, with how many did since.
    outdated: Mutex<FxHashMap<TaskId, usize>>,
    /// What the engine told a lead since somebody else last gave it something to do.
    told: Mutex<FxHashMap<SessionId, Vec<&'static str>>>,
    /// Tickets of verifiers that were asked to run what they had only read.
    insisted: Mutex<FxHashSet<String>>,
}

#[derive(Default)]
struct Cursor {
    brief: u32,
    known: u32,
}

impl Coordination {
    pub async fn enter(&self, task: TaskId) -> OwnedMutexGuard<()> {
        let turn = {
            let mut turns = self.turns.lock();
            if turns.len() > 128 {
                turns.retain(|_, turn| turn.strong_count() > 0);
            }
            turns.get(&task).and_then(Weak::upgrade).unwrap_or_else(|| {
                let turn = Arc::new(Turn::new(()));
                turns.insert(task, Arc::downgrade(&turn));
                turn
            })
        };
        turn.lock_owned().await
    }

    pub fn outdate(&self, lead: TaskId) {
        *self.outdated.lock().entry(lead).or_default() += 1;
    }
    pub fn is_outdated(&self, lead: TaskId) -> bool {
        self.outdated.lock().contains_key(&lead)
    }
    /// Once for each time it was outdated: another repository may have joined meanwhile.
    pub fn renewed(&self, lead: TaskId) {
        let mut outdated = self.outdated.lock();
        if let Some(count) = outdated.get_mut(&lead) {
            *count -= 1;
            if *count == 0 {
                outdated.remove(&lead);
            }
        }
    }

    /// True once for each ticket: some changes have nothing that could run.
    pub fn insist(&self, ticket: &str) -> bool {
        let mut insisted = self.insisted.lock();
        if insisted.len() >= 1024 {
            insisted.clear();
        }
        insisted.insert(ticket.to_owned())
    }

    /// A lead came to rest. After a reminder it is not told of the same kind of thing again, so
    /// that reminders alone never keep it going.
    pub fn told(&self, rest: session::Rest) -> Vec<&'static str> {
        let mut told = self.told.lock();
        if !rest.reminded {
            told.remove(&rest.session);
        }
        told.get(&rest.session).cloned().unwrap_or_default()
    }
    pub fn tell(&self, lead: SessionId, kind: &'static str) {
        self.told.lock().entry(lead).or_default().push(kind);
    }

    /// Omitted revisions must not turn every receipt into another full roster.
    /// Cursors shape the response only and never grant authority.
    fn advance(&self, caller: SessionId, revision: u32, brief: bool) -> u32 {
        let mut cursors = self.cursors.lock();
        if cursors.len() >= 2048 && !cursors.contains_key(&caller) {
            cursors.clear();
        }
        let cursor = cursors.entry(caller).or_default();
        let previous = if brief { cursor.brief } else { cursor.known };
        if brief {
            cursor.brief = cursor.brief.max(revision);
        }
        cursor.known = cursor.known.max(revision);
        previous
    }

    pub fn receipt(&self, caller: SessionId, since: u32, revision: u32) -> u32 {
        let previous = self.advance(caller, revision, false);
        if since > 0 {
            since
        } else if previous > 0 {
            previous
        } else {
            revision.saturating_sub(1)
        }
    }

    pub fn brief(&self, goal: &Goal, caller: SessionId, force: bool) -> Value {
        let previous = self.advance(caller, goal.revision, true);
        if !force && previous == goal.revision {
            return json!({"unchanged":true,"revision":goal.revision});
        }
        let mut view = json!({"task":goal.task,"session":goal.session,"revision":goal.revision,
            "candidate":goal.candidate,"paused":goal.paused,"criteria":goal.criteria});
        if caller == goal.session {
            if !goal.repos.is_empty() {
                view["repos"] = json!(goal.repos);
            }
            view["summary"] = json!(goal.summary);
            view["next"] = json!(goal.next);
            view["limits"] = json!(goal.limits);
            view["used"] = json!(goal.used);
            view["question"] = json!(goal.question);
            view["proof"] = json!(goal.proof);
            view["workers"] = Value::Array(goal.workers.iter().map(|w| json!({
                "task":w.task,"session":w.session,"name":w.name,"role":w.role,"state":w.state,
                "scope":w.scope,"after":w.after,"tip":w.tip,"base":w.base,"replaces":w.replaces,
                "repo":w.repo,"harness":w.harness,"model":w.model,"effort":w.effort,
                "note":base::clip(&w.note, 240).text
            })).collect());
        } else {
            view["candidate"] = candidate_of(goal, caller).into();
            // No tickets or reports of peers, even on an explicit refresh.
            view["workers"] = Value::Array(goal.workers.iter().filter(|w| w.session == caller)
                .map(|w| json!({"task":w.task,"role":w.role,"state":w.state,"brief":w.brief,
                    "scope":w.scope,"base":w.base,"ticket":w.ticket,"note":base::clip(&w.note, 240).text}))
                .collect());
        }
        json!({"goal":view})
    }
}

/// Of the repository this conversation works in.
fn candidate_of(goal: &Goal, caller: SessionId) -> String {
    let repo = goal.workers.iter().find(|w| w.session == caller).and_then(|w| w.repo);
    goal.root(repo).map_or_else(|_| goal.candidate.clone(), |root| root.candidate)
}

impl Request {
    pub fn current(&self, goal: &Goal, caller: Option<SessionId>) -> bool {
        let revision = self.revision;
        if revision > goal.revision {
            return false;
        }
        let basis = if goal.basis == 0 { goal.revision } else { goal.basis };
        match &self.command {
            // The assigned session, single-use ticket, role and state are checked
            // in report(). Keep the direct steering fence for old clients.
            Command::Report { .. } => revision == 0 || revision >= goal.direction,
            // A commit names the candidate it starts from.
            Command::Add { .. } | Command::Commit { .. } if caller.is_some() => true,
            // These name the exact tip, candidate or document. Another worker that reports
            // meanwhile changes nothing about it, a message of the person may.
            Command::Integrate { .. } | Command::Result { .. } if caller.is_some() => {
                revision >= goal.direction
            }
            Command::Dispatch { child, .. } | Command::Hold { child, .. } => {
                revision == 0 || goal.worker(*child).is_ok_and(|w| w.changed <= revision)
            }
            // These name what they are about: a question, a candidate, or whether the goal is
            // paused. `apply` refuses if that has changed. An agent that reports in the same
            // moment changes nothing about it.
            Command::Tell { .. }
            | Command::Decide { .. }
            | Command::Defer { .. }
            | Command::Accept { .. }
            | Command::Pause { .. } => revision > 0,
            _ => revision >= basis,
        }
    }
}

impl Goal {
    /// Compact acknowledgement. A worker sees its own checkpoint and the lead
    /// sees exactly which other owners changed between its calls.
    pub fn updates(&self, caller: SessionId, since: u32) -> Value {
        let lead = self.session == caller;
        let workers: Vec<_> = self
            .workers
            .iter()
            .filter(|w| if lead { w.changed > since } else { w.session == caller })
            .map(|w| json!({"task":w.task,"session":w.session,"state":w.state,"tip":w.tip}))
            .collect();
        let mut updates = json!({"candidate":candidate_of(self, caller),"workers":workers});
        if lead && !self.repos.is_empty() {
            updates["repos"] = Value::Array(
                self.repos
                    .iter()
                    .map(|r| json!({"repo":r.repo,"name":r.name,"candidate":r.candidate}))
                    .collect(),
            );
        }
        if lead {
            updates["changes"] = Value::Array(
                self.moments
                    .iter()
                    .filter(|m| m.revision > since)
                    .take(6)
                    .map(|m| json!(m.text))
                    .collect(),
            );
        }
        updates
    }
}
