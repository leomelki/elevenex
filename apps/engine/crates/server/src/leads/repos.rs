//! The repositories of a goal. Each has one ordinary task, whose private branch
//! collects what was done there. Home has the task of the lead itself. The
//! others get theirs when the lead first gives out work in them, and nobody
//! but the engine writes there.

use super::{Leads, model::*, naming, team::overlaps};
use base::{Error, RepoId, Result, TaskId};
use futures_util::future::{join_all, try_join_all};
use git::{NewCommit, Oid, Pick, RepoPath};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use store::{OptionalExtension, params};
use work::{FoundRepository, NewTask, Recovery, Retry, Source, StartWith, State as TaskState};

/// What a client shows of one goal.
const MOST: usize = 20;
/// Tasks and other repositories together. With home this is all that closing ends.
pub(super) const TEAM: usize = 64;
const PAGE: usize = 50;
/// What a lead is told of at once.
const LIKELY: usize = 12;
pub(super) const SETTLE: Duration = Duration::from_secs(90);

/// A repository that is linked to a project.
struct Known {
    id: RepoId,
    name: String,
    path: String,
    common_dir: String,
}

impl Known {
    const COLUMNS: &str = "r.id, r.name, r.path, r.common_dir";

    fn read(row: &store::Row<'_>) -> store::rusqlite::Result<Self> {
        Ok(Self {
            id: RepoId::from_row(row.get(0)?),
            name: row.get(1)?,
            path: row.get(2)?,
            common_dir: row.get(3)?,
        })
    }
}

/// How agents see a repository that is linked. The tasks of the goal's branches are `?2`.
const LISTED: &str = "r.id, r.name, r.path, p.name, r.common_dir IN (
    SELECT o.common_dir FROM task t JOIN repo o ON o.id=t.repo_id
    WHERE t.id IN (SELECT value FROM json_each(?2)))";

fn listed(row: &store::Row<'_>) -> store::rusqlite::Result<Value> {
    Ok(json!({"id":row.get::<_,i64>(0)?, "name":row.get::<_,String>(1)?,
        "path":row.get::<_,String>(2)?, "project":row.get::<_,String>(3)?,
        "inGoal":row.get::<_,bool>(4)?.then_some(true)}))
}

/// One that is linked nowhere has no id. It is named by its path.
fn unlinked(found: FoundRepository) -> Value {
    json!({"name":found.name,"path":found.path})
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Search {
    /// Part of a name, folder or project.
    query: Option<String>,
    after: Option<RepoId>,
}

/// What a worker can use beside its own checkout.
pub(super) struct Beside {
    pub name: String,
    pub path: PathBuf,
    pub candidate: String,
}

/// The tasks in which the work of each repository comes together.
fn roots(goal: &Goal) -> Result<String> {
    Ok(serde_json::to_string(&goal.roots().iter().map(|root| root.task).collect::<Vec<_>>())?)
}

impl Leads {
    /// Those of the goal's own project first, and last what is linked nowhere.
    pub(super) async fn repos(&self, goal: &Goal, search: Search) -> Result<Value> {
        let query = search.query.unwrap_or_default().trim().to_lowercase();
        let roots = roots(goal)?;
        let (project, after, wanted) = (goal.project.get(), search.after, query.clone());
        let mut repos = self
            .store
            .read(move |db| {
                let mut select = db.prepare_cached(&format!(
                    "SELECT {LISTED}
                     FROM repo r JOIN project p ON p.id=r.project_id
                     WHERE p.archived_at IS NULL
                       AND (?3 IS NULL OR (r.project_id!=?1, r.id) >
                            (SELECT project_id!=?1, id FROM repo WHERE id=?3))
                       AND (?4='' OR instr(lower(r.name||' '||r.path||' '||p.name), ?4))
                     ORDER BY r.project_id!=?1, r.id LIMIT ?5"
                ))?;
                let rows = select.query_map(
                    params![project, roots, after.map(RepoId::get), wanted, PAGE as i64 + 1],
                    listed,
                )?;
                Ok(rows.collect::<Result<Vec<_>, _>>()?)
            })
            .await?;
        let next = (repos.len() > PAGE).then(|| repos[PAGE - 1]["id"].clone());
        repos.truncate(PAGE);
        let mut reply = json!({"next":next});
        if next.is_none() {
            let (found, searching) = self.elsewhere(&query).await?;
            repos.extend(found.into_iter().map(unlinked));
            if searching {
                // One that is missing may be there a moment later.
                reply["searching"] = true.into();
            }
        }
        reply["repos"] = repos.into();
        Ok(reply)
    }

    /// Git folders of this machine that no open project has, the last used first: what the
    /// search knows by now, and whether it goes on. Nobody waits for it. A repository whose
    /// worktree is linked, or that is linked by one, is not among them.
    async fn elsewhere(&self, query: &str) -> Result<(Vec<FoundRepository>, bool)> {
        let known = self.work.repositories(Duration::ZERO).await?;
        let named = |found: &FoundRepository| {
            format!("{} {}", found.name, found.path).to_lowercase().contains(query)
        };
        let free = known.repositories.into_iter().filter(|found| found.repo_id.is_none());
        Ok((free.filter(named).take(PAGE).collect(), known.searching))
    }

    /// What a lead knows without asking: home, the rest of its project, and then what was used
    /// last on this machine, linked or not.
    pub(super) async fn likely(&self, goal: &Goal) -> Result<Vec<Value>> {
        let known = self.work.repositories(Duration::ZERO).await?.repositories;
        // In the order of use, `null` for those without an id.
        let used = serde_json::to_string(&known.iter().map(|one| one.repo_id).collect::<Vec<_>>())?;
        let (project, roots) = (goal.project.get(), roots(goal)?);
        let linked = self
            .store
            .read(move |db| {
                let mut select = db.prepare_cached(&format!(
                    "SELECT {LISTED}, r.project_id=?1, u.key
                     FROM repo r JOIN project p ON p.id=r.project_id
                     LEFT JOIN json_each(?3) u ON u.value=r.id
                     WHERE p.archived_at IS NULL AND (r.project_id=?1 OR u.key IS NOT NULL
                       AND r.common_dir NOT IN (SELECT common_dir FROM repo WHERE project_id=?1))
                     ORDER BY 6 DESC, 5 DESC, u.key IS NULL, u.key, r.id LIMIT ?4"
                ))?;
                let rows =
                    select.query_map(params![project, roots, used, LIKELY as i64], |row| {
                        let (own, at): (bool, Option<i64>) = (row.get(5)?, row.get(6)?);
                        // All of its own project are before any other, in the order they come in.
                        Ok((if own { None } else { at }, listed(row)?))
                    })?;
                Ok(rows.collect::<Result<Vec<_>, _>>()?)
            })
            .await?;
        let free = (0..).zip(known).filter(|(_, one)| one.repo_id.is_none());
        let free = free.take(LIKELY).map(|(at, one)| (Some(at), unlinked(one)));
        let mut likely: Vec<_> = linked.into_iter().chain(free).collect();
        likely.sort_by_key(|(at, _)| *at);
        likely.truncate(LIKELY);
        Ok(likely.into_iter().map(|(_, repo)| repo).collect())
    }

    /// The branch a task belongs to. The first one in a repository makes it.
    pub(super) async fn root_for(
        &self,
        goal: &mut Goal,
        named: Option<&Named>,
        key: &str,
    ) -> Result<Root> {
        let Some(named) = named else { return goal.root(None) };
        let known = match self.known(goal, named).await? {
            Some(known) => known,
            None => self.link(goal, named).await?,
        };
        match self.used(goal, &known).await? {
            Some(root) => Ok(root),
            None => self.join(goal, known, key).await,
        }
    }

    /// `None` for a repository that no open project has.
    async fn known(&self, goal: &Goal, named: &Named) -> Result<Option<Known>> {
        let (id, text) = match named {
            Named::Id(id) => (Some(*id), ""),
            Named::Path(text) => (text.trim().parse().ok(), text.trim()),
        };
        let common_dir = match id {
            Some(_) => None,
            None => Some(self.opened(text).await?.0),
        };
        let project = goal.project.get();
        let found = self
            .store
            .read(move |db| {
                let sql = format!(
                    "SELECT {} FROM repo r JOIN project p ON p.id=r.project_id
                     WHERE p.archived_at IS NULL AND (r.id=?1 OR r.common_dir=?2)
                     ORDER BY r.project_id!=?3, r.id LIMIT 1",
                    Known::COLUMNS
                );
                let mut select = db.prepare_cached(&sql)?;
                let row = params![id.map(RepoId::get), common_dir, project];
                Ok(select.query_row(row, Known::read).optional()?)
            })
            .await?;
        match id {
            Some(id) if found.is_none() => Err(Error::not_found(format!(
                "No open project has repository {id}. Find one with lead_repos."
            ))
            .code("missing-repository")),
            _ => Ok(found),
        }
    }

    /// What identifies the repository, and its top folder.
    async fn opened(&self, folder: &str) -> Result<(String, String)> {
        if !Path::new(folder).is_absolute() {
            return Err(Error::invalid(
                "Name a repository by its id from lead_repos or the full path of its folder.",
            ));
        }
        let opened = self.git.open(folder).await?;
        let common = opened.repository.common_dir();
        let top = opened.worktree.as_ref().map_or(common, |worktree| worktree.root());
        let text = |path: &Path| {
            path.to_str().map(str::to_owned).ok_or_else(|| {
                Error::invalid("The folder has a name that is not valid text.").code("invalid-path")
            })
        };
        Ok((text(common)?, text(top)?))
    }

    async fn link(&self, goal: &Goal, named: &Named) -> Result<Known> {
        let Named::Path(folder) = named else { return Err(stale()) };
        let (_, path) = self.opened(folder.trim()).await?;
        match self.work.add_repository(goal.project, Source { path, ..Source::default() }).await {
            // Somebody else linked it just now.
            Err(error) if !error.has_code("repository-linked") => return Err(error),
            _ => {}
        }
        self.known(goal, named)
            .await?
            .ok_or_else(|| Error::internal("The repository was not added to the project."))
    }

    /// Several projects can have the same repository, each under an id of its own.
    async fn used(&self, goal: &Goal, known: &Known) -> Result<Option<Root>> {
        let roots = goal.roots();
        let tasks = serde_json::to_string(&roots.iter().map(|root| root.task).collect::<Vec<_>>())?;
        let common_dir = known.common_dir.clone();
        let task = self
            .store
            .read(move |db| {
                Ok(db
                    .prepare_cached(
                        "SELECT t.id FROM task t JOIN repo r ON r.id=t.repo_id
                         WHERE r.common_dir=?1 AND t.id IN (SELECT value FROM json_each(?2))",
                    )?
                    .query_row(params![common_dir, tasks], |row| row.get(0).map(TaskId::from_row))
                    .optional()?)
            })
            .await?;
        Ok(roots.into_iter().find(|root| Some(root.task) == task))
    }

    async fn join(&self, goal: &mut Goal, known: Known, key: &str) -> Result<Root> {
        if goal.repos.len() >= MOST || goal.workers.len() + goal.others().len() + 2 > TEAM {
            return Err(Error::conflict(
                "This goal is full. Use at most 20 repositories, and 64 tasks and other repositories together.",
            ));
        }
        let new = NewTask {
            repo: known.id,
            name: goal.title.clone(),
            start: StartWith::NewBranch { name: None, base: None },
            // Not the key of this request: one that failed halfway must not leave a second behind.
            request_id: format!("lead-{}-repo-{}", goal.task, known.id),
            creator: Some(goal.session),
            temporary: false,
            draft: String::new(),
        };
        let task = self.work.create_task(new).await?;
        match task.state {
            TaskState::Failed => drop(self.work.retry_task(task.id, Retry::default()).await?),
            TaskState::Finished => drop(self.work.reopen_task(task.id).await?),
            _ => {}
        }
        let (task, offline) = self.prepared(task.id).await?;
        self.stop(task.id).await?;
        let candidate = self.clean(task.id, &task.branch_name).await?;
        if goal.repos.is_empty() {
            let home = self.home_of(goal.task).await?;
            for worker in &mut goal.workers {
                worker.repo = Some(home.id);
            }
            goal.repos.push(Repo {
                repo: home.id,
                name: home.name,
                path: home.path,
                task: goal.task,
                branch: goal.branch.clone(),
                candidate: goal.candidate.clone(),
                published: goal.published.clone(),
            });
        }
        let note = if offline { " from its last fetch, its remote was not reached" } else { "" };
        goal.moment(MomentKind::Added, format!("Added {}{note}", known.name), None);
        goal.repos.push(Repo {
            repo: known.id,
            name: known.name,
            path: known.path,
            task: task.id,
            branch: task.branch_name,
            candidate,
            published: None,
        });
        // A proof from before says nothing about it.
        goal.invalidate();
        // Kept even if the task it was made for fails.
        self.record(goal, key.to_owned(), None).await?;
        self.renew_after_turn(goal).await;
        goal.root(Some(known.id))
    }

    async fn home_of(&self, task: TaskId) -> Result<Known> {
        self.store
            .read(move |db| {
                let sql = format!(
                    "SELECT {} FROM task t JOIN repo r ON r.id=t.repo_id WHERE t.id=?1",
                    Known::COLUMNS
                );
                Ok(db.query_row(&sql, [task.get()], Known::read)?)
            })
            .await
    }

    /// Wait for a checkout. If its remote cannot be reached it starts from what was
    /// fetched last, which is said: it is a private branch, and the work can go on.
    pub(super) async fn prepared(&self, id: TaskId) -> Result<(work::Task, bool)> {
        let mut task = self.work.settled(id, SETTLE).await?;
        let offline = task.setup_issue.as_ref().is_some_and(|issue| issue.can_use_saved_ref);
        if offline {
            let recovery = Some(Recovery::UseSavedRef { commit: None });
            self.work.retry_task(id, Retry { recovery, start: None }).await?;
            task = self.work.settled(id, SETTLE).await?;
        }
        if task.state == TaskState::Ready {
            return Ok((task, offline));
        }
        let reason = task
            .setup_issue
            .as_ref()
            .map_or("Checkout setup is incomplete.", |issue| issue.message.as_str());
        Err(Error::conflict(format!(
            "Task {id} could not be linked to the lead. {reason} Nothing was dispatched."
        )))
    }

    // Where each repository is.

    /// The commit of a clean checkout.
    pub(super) async fn tip(&self, root: &Root) -> Result<String> {
        self.clean(root.task, &root.branch).await.map_err(|error| {
            if !error.has_code("dirty-candidate") {
                return error;
            }
            Error::conflict(format!(
                "{} has uncommitted changes or is on another branch. Commit or restore them before continuing.",
                root.label()
            ))
            .code("dirty-candidate")
        })
    }

    /// Every repository with the commit its clean checkout is on.
    pub(super) async fn tips(&self, goal: &Goal) -> Result<Vec<(Root, String)>> {
        try_join_all(goal.roots().into_iter().map(async |root| {
            let tip = self.tip(&root).await?;
            Ok((root, tip))
        }))
        .await
    }

    /// Where the plan says each repository is, and where a clean checkout has moved on. Edits
    /// that the lead has not delivered yet do not matter while the commit is the same.
    pub(super) async fn reconciled(&self, goal: &Goal) -> Result<Vec<(Root, String)>> {
        try_join_all(goal.roots().into_iter().map(async |root| {
            let status = self.tree(root.task).await?.status().await?;
            let same = status.head.branch.as_deref() == Some(&root.branch)
                && status.head.commit.is_some_and(|tip| tip.to_string() == root.candidate)
                && status.operation.is_none();
            let tip = if same { root.candidate.clone() } else { self.tip(&root).await? };
            Ok((root, tip))
        }))
        .await
    }

    /// Whether every repository is clean and where the plan says.
    pub(super) async fn standing(&self, goal: &Goal) -> Result<bool> {
        Ok(self.tips(goal).await?.iter().all(|(root, tip)| root.candidate == *tip))
    }

    /// Whether this goal has put anything into the repository.
    pub(super) async fn changed(&self, root: &Root) -> Result<bool> {
        let start = self.work.task_facts(root.task).await?.start_commit;
        Ok(start.is_none_or(|start| start.to_string() != root.candidate))
    }

    /// An agent took the candidate of one repository for that of another, or an old one.
    pub(super) fn moved(goal: &Goal, root: &Root) -> Error {
        if goal.repos.is_empty() {
            return stale();
        }
        Error::conflict(format!(
            "{} is at {}. Name that candidate if it is the one you reviewed.",
            root.label(),
            root.candidate
        ))
        .code("stale-candidate")
    }

    // What a verifier sees of the others.

    /// A copy of every other repository this goal has changed, at its candidate.
    pub(super) async fn pin(
        &self,
        goal: &Goal,
        own: &Root,
        name: &str,
        key: &str,
    ) -> Result<Vec<Pin>> {
        let others = goal.repos.iter().filter(|repo| repo.task != own.task);
        let pins = others.map(async |other| {
            let root = goal.root(Some(other.repo))?;
            if self.tip(&root).await? != root.candidate {
                return Err(stale());
            }
            let task = if self.changed(&root).await? {
                let new = NewTask {
                    repo: other.repo,
                    name: base::clip(&format!("{name} · {}", other.name), 160).text.to_owned(),
                    start: StartWith::Snapshot(root.candidate.clone()),
                    request_id: format!("lead-{key}-{}", other.repo),
                    creator: Some(goal.session),
                    temporary: true,
                    draft: String::new(),
                };
                let (task, _) = self.prepared(self.work.create_task(new).await?.id).await?;
                self.stop(task.id).await?;
                Some(task.id)
            } else {
                None
            };
            let (repo, name) = (other.repo, other.name.clone());
            Ok(Pin { repo, name, candidate: root.candidate, task })
        });
        // All of them to the end, so that none is left behind when one fails.
        let (pins, failed): (Vec<_>, Vec<_>) =
            join_all(pins).await.into_iter().partition(Result::is_ok);
        let pins: Vec<_> = pins.into_iter().flatten().collect();
        if let Some(error) = failed.into_iter().find_map(Result::err) {
            self.release_pins(goal, &pins).await;
            return Err(error);
        }
        Ok(pins)
    }

    pub(super) async fn release_pins(&self, goal: &Goal, pins: &[Pin]) {
        join_all(pins.iter().filter_map(|pin| pin.task).map(async |task| {
            let released = async {
                self.work.finish_temporary(task, goal.session).await?;
                self.work.settled(task, SETTLE).await
            };
            // What a check left behind there stays for a person to look at.
            if let Err(error) = released.await {
                tracing::debug!(?error, %task, "leaving a pinned checkout in place");
            }
        }))
        .await;
    }

    /// Whether every repository is still where the verifier saw it.
    pub(super) async fn pinned(&self, goal: &Goal, worker: &Worker) -> Result<bool> {
        if !self.standing(goal).await? {
            return Ok(false);
        }
        let own = goal.root(worker.repo)?;
        for root in goal.roots().iter().filter(|root| root.task != own.task) {
            let pin = worker.pins.iter().find(|pin| Some(pin.repo) == root.repo);
            let same = match pin {
                Some(pin) => pin.candidate == root.candidate,
                // It joined later. Without any work in it there was nothing to see.
                None => !self.changed(root).await?,
            };
            if !same {
                return Ok(false);
            }
        }
        Ok(true)
    }

    pub(super) async fn beside(&self, pins: &[Pin]) -> Result<Vec<Beside>> {
        let pins = pins.iter().filter_map(|pin| Some((pin, pin.task?)));
        try_join_all(pins.map(async |(pin, task)| {
            let path = self.work.checkout(task).await?.path;
            Ok(Beside { name: pin.name.clone(), path, candidate: pin.candidate.clone() })
        }))
        .await
    }

    /// Where a worker finds what was combined in the other repositories so far. The person's own
    /// folders do not have it.
    pub(super) async fn combined(&self, goal: &Goal, own: &Root) -> Result<Vec<Beside>> {
        let others = goal.roots().into_iter().filter(|root| root.task != own.task);
        try_join_all(others.map(async |root| {
            let path = self.work.checkout(root.task).await?.path;
            Ok(Beside { name: root.name.unwrap_or_default(), path, candidate: root.candidate })
        }))
        .await
    }

    // A change by the lead itself.

    /// Commit exactly these files of the lead's own checkout, if nothing else changed there.
    pub(super) async fn commit(
        &self,
        goal: &mut Goal,
        files: Vec<String>,
        message: String,
        named: Option<&Named>,
        candidate: String,
    ) -> Result<()> {
        if !goal.limits.integrate {
            return Err(Error::forbidden("The person has disabled local integration."));
        }
        check(&message, 4000)?;
        if files.is_empty() || files.len() > 256 {
            return Err(Error::invalid("Name 1 to 256 files you changed."));
        }
        let root = match named {
            None => goal.root(None)?,
            Some(named) => {
                let known = self.known(goal, named).await?;
                let root = match &known {
                    Some(known) => self.used(goal, known).await?,
                    None => None,
                };
                root.ok_or_else(|| {
                    Error::conflict("You have no checkout of that repository, so nothing was committed. Give the change to a builder with lead_task and this repo.")
                })?
            }
        };
        if candidate != root.candidate {
            return Err(Self::moved(goal, &root));
        }
        let owner = goal.workers.iter().find(|w| {
            w.owns_files()
                && w.repo == root.repo
                && w.scope.iter().any(|scope| files.iter().any(|file| overlaps(scope, file)))
        });
        if let Some(owner) = owner {
            return Err(Error::conflict(format!(
                "{} owns some of these files. Integrate that result or pause the work first.",
                owner.name
            )));
        }
        let paths = files.iter().map(|file| RepoPath::parse(file)).collect::<Result<Vec<_>>>()?;
        let tree = self.tree(root.task).await?;
        let status = tree.status().await?;
        let here = status.head.branch.as_deref() == Some(&root.branch)
            && status.head.commit.map(|tip: Oid| tip.to_string()).as_ref() == Some(&candidate)
            && status.operation.is_none();
        if !here {
            return Err(Error::conflict(format!(
                "{} has moved. Check its branch, then reconcile it with lead_plan.",
                root.label()
            ))
            .code("dirty-candidate"));
        }
        if status.changes.is_empty()
            && root.task != goal.task
            && self.coordination.is_outdated(goal.task)
        {
            return Err(Error::conflict(format!(
                "Nothing changed in {}. It joined during this turn, and your agent may not write there before the next one. Give the change to a builder, or end this turn first.",
                root.name.as_deref().unwrap_or_default()
            ))
            .code("folder-pending"));
        }
        let others: Vec<_> = status.changes.iter().filter(|c| !paths.contains(&c.path)).collect();
        if !others.is_empty() {
            let shown = others.iter().take(8).map(|change| change.path.to_string());
            return Err(Error::conflict(format!(
                "Nothing was committed, because {} also changed. Name what is yours and restore only your own edits.",
                shown.collect::<Vec<_>>().join(", ")
            ))
            .code("more-changes"));
        }
        let title = message.lines().next().unwrap_or_default().to_owned();
        let subject = naming::subject(&message);
        let files = paths.into_iter().map(Pick::file).collect();
        let commit = NewCommit { message, files, on: status.head.commit };
        self.work.commit(root.task, commit, false).await?;
        // Also if a hook left something behind, which the next step will find.
        let tip = tree.head().await?.commit.ok_or_else(stale)?;
        if goal.criteria.is_empty() {
            // A small change needs no plan of its own before it.
            goal.criteria = vec![naming::cut(&subject, OUTCOME)];
            goal.summary = naming::cut(&subject, 60);
            goal.next = "Have it checked independently".into();
            goal.moment(MomentKind::Plan, "Planned 1 check".into(), None);
            self.call_it(goal, naming::cut(&subject, TITLE)).await;
        }
        goal.progressed(title, None);
        goal.advance(root.task, tip.to_string());
        Ok(())
    }
}
