//! What changes in the workspace, as it happens.
//!
//! A window reads what it shows once and then follows this stream, which
//! brings the rows that changed. It may stop and go on where it was: what it
//! missed comes as one change. If that is not known any more, it is told to
//! read everything again.

use super::sessions::Shown;
use crate::{
    app::App,
    glue::{Activity, Look, activity},
    web::{Access, Answer, Call, Route, Within, sse},
};
use base::{Result, SessionId, TaskId, Topic};
use futures_util::future::{BoxFuture, try_join_all};
use rustc_hash::FxHashSet;
use serde::{Deserialize, Serialize};
use std::{future::pending, sync::Arc, time::Duration};
use tokio::time::Instant;
use work::{GitSummary, Task};

pub fn routes() -> Vec<Route> {
    vec![Route::get("/api/desktop-workspace/events", Access::Workspace, open).within(Within::Open)]
}

/// What happens together arrives together.
const GATHER: Duration = Duration::from_millis(8);
/// With more than this, reading the lists is less work than going through it.
const MOST: usize = 256;

/// `WorkspaceChange` in `packages/shared`. What is left out has not changed.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Change {
    /// Anything may have changed.
    #[serde(skip_serializing_if = "is_false")]
    reset: bool,
    /// The list of projects, or what is shown of one.
    #[serde(skip_serializing_if = "is_false")]
    projects: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    activity: Option<Activity>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tasks: Vec<Task>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    sessions: Vec<Shown>,
    /// Conversations that were deleted.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    gone: Vec<SessionId>,
    /// Tasks whose terminals, apps or documents changed.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    leads: Vec<TaskId>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    terminals: Vec<TaskId>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    apps: Vec<TaskId>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    artefacts: Vec<TaskId>,
    /// What agents opened just now in the task that the window shows.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    opened: Vec<Opened>,
    /// The checkout of the task that the window shows.
    #[serde(skip_serializing_if = "Option::is_none")]
    git: Option<GitSummary>,
    #[serde(skip_serializing_if = "is_false")]
    git_failed: bool,
    /// What the agents of the goal that the window shows are doing now.
    #[serde(skip_serializing_if = "Option::is_none")]
    doing: Option<Vec<Doing>>,
}

#[derive(Clone, PartialEq, Serialize)]
struct Doing {
    session: SessionId,
    detail: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Opened {
    run_id: String,
    task_id: TaskId,
    session_id: SessionId,
}

fn is_false(value: &bool) -> bool {
    !value
}

impl Change {
    fn is_empty(&self) -> bool {
        let Self { reset, projects, activity, tasks, sessions, gone, .. } = self;
        let Self { terminals, apps, artefacts, opened, git, git_failed, doing, .. } = self;
        !(*reset || *projects || *git_failed || activity.is_some() || git.is_some())
            && [terminals, apps, artefacts].iter().all(|tasks| tasks.is_empty())
            && tasks.is_empty()
            && sessions.is_empty()
            && gone.is_empty()
            && self.leads.is_empty()
            && doing.is_none()
            && opened.is_empty()
    }
}

async fn open(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Asked {
        /// The one the window shows.
        task: Option<TaskId>,
    }
    let Asked { task } = call.query()?;
    let seen = sse::position(&call).and_then(|position| app.revision_of(position));
    let shown = task.map(|task| Watched::new(&app, task));
    let team = task.map(Team::new);
    Ok(sse::answer(call, Events { app, seen, activity: None, shown, team }))
}

struct Events {
    app: Arc<App>,
    /// `None` until the window can know what it has not been told.
    seen: Option<u64>,
    /// As the window was told last.
    activity: Option<Activity>,
    shown: Option<Watched>,
    team: Option<Team>,
}

impl sse::Source for Events {
    async fn next(&mut self) -> Result<sse::Event> {
        loop {
            let (now, topics) = match self.seen {
                Some(seen) => self.app.bus.since(seen),
                None => (self.app.bus.revision(), None),
            };
            let change = match topics.filter(|topics| topics.len() <= MOST) {
                Some(topics) if topics.is_empty() => Change::default(),
                Some(topics) => self.changed(&topics).await?,
                None => {
                    if let Some(shown) = &mut self.shown {
                        shown.git.changed();
                    }
                    Change { reset: true, ..Change::default() }
                }
            };
            self.seen = Some(now);
            if let Some(activity) = &change.activity {
                self.activity = Some(activity.clone());
            }
            if !change.is_empty() {
                return self.event(&change);
            }
            tokio::select! {
                () = self.app.bus.past(now) => tokio::time::sleep(GATHER).await,
                git = look(&mut self.shown) => {
                    let (git, git_failed) = (git.clone(), git.is_none());
                    return self.event(&Change { git, git_failed, ..Change::default() });
                }
                doing = work_of(&self.app, &mut self.team) => {
                    return self.event(&Change { doing: Some(doing), ..Change::default() });
                }
            }
        }
    }
}

async fn look(shown: &mut Option<Watched>) -> Option<GitSummary> {
    match shown {
        Some(shown) => shown.git.next().await,
        None => pending().await,
    }
}

async fn work_of(app: &App, team: &mut Option<Team>) -> Vec<Doing> {
    match team {
        Some(team) => team.next(app).await,
        None => pending().await,
    }
}

impl Events {
    fn event(&self, change: &Change) -> Result<sse::Event> {
        let seen = self.seen.unwrap_or_default();
        sse::Event::new(&self.app.position(seen), "change", change)
    }

    /// The rows are read now, so they are at least as new as what was announced.
    async fn changed(&mut self, topics: &[Topic]) -> Result<Change> {
        let app = &self.app;
        let mut change = Change::default();
        let (mut tasks, mut sessions) = (Vec::new(), Vec::new());
        for topic in topics {
            match *topic {
                Topic::Projects => change.projects = true,
                Topic::Lead(task) => change.leads.push(task),
                Topic::Task(task) => tasks.push(task),
                Topic::Session(_, session) => sessions.push(session),
                Topic::Terminals(task) => change.terminals.push(task),
                Topic::Apps(task) => change.apps.push(task),
                Topic::Artefacts(task) => change.artefacts.push(task),
                // Those who show settings read them from the conversation's stream.
                Topic::Settings
                | Topic::Git(_)
                | Topic::Chat(_)
                | Topic::History(_)
                | Topic::Changes(_)
                | Topic::Browser(_) => {}
            }
        }
        if change.projects || !tasks.is_empty() || !sessions.is_empty() {
            let now = activity(&app.store, &app.sessions).await?;
            change.activity = Some(now).filter(|now| self.activity.as_ref() != Some(now));
        }
        let read = tasks.into_iter().map(async |task| match app.work.task(task).await {
            // Gone with its project, which is announced as well.
            Err(error) if error.has_code("missing-task") => Ok(None),
            read => read.map(Some),
        });
        change.tasks = try_join_all(read).await?.into_iter().flatten().collect();
        if !sessions.is_empty() {
            let rows = app.sessions.rows(sessions.clone()).await?;
            let there: FxHashSet<_> = rows.iter().map(|row| row.id).collect();
            change.gone = sessions.into_iter().filter(|id| !there.contains(id)).collect();
            change.sessions = rows.into_iter().map(Shown::new).collect();
        }
        // Last, because this may be dropped at any await and called again.
        if let Some(team) = &mut self.team
            && !change.leads.is_empty()
        {
            team.members = None;
        }
        if let Some(shown) = &mut self.shown {
            let task = shown.task;
            if topics.iter().any(|topic| [Topic::Git(task), Topic::Task(task)].contains(topic)) {
                shown.git.changed();
            }
            if change.terminals.contains(&task) {
                change.opened = shown.opened(app);
            }
        }
        Ok(change)
    }
}

/// The task that the window shows.
struct Watched {
    task: TaskId,
    git: Checkout,
    /// Terminals that agents had open when the window began to look, and since.
    known: FxHashSet<String>,
}

impl Watched {
    fn new(app: &Arc<App>, task: TaskId) -> Self {
        let known = app.terminals.opened_by_agents(task).into_iter().map(|(run, _)| run);
        Self { task, git: Checkout::new(app, task), known: known.collect() }
    }

    fn opened(&mut self, app: &App) -> Vec<Opened> {
        let open = app.terminals.opened_by_agents(self.task).into_iter();
        let new = open.filter(|(run, _)| self.known.insert(run.clone()));
        let opened = |(run_id, session_id)| Opened { run_id, task_id: self.task, session_id };
        new.map(opened).collect()
    }
}

/// The agents working on the goal of the task that the window shows. Lists only
/// hear when one starts or stops, because what it does changes all the time.
/// Somebody who looks at a plan wants to see it move, so while one is shown this
/// looks at memory now and then and tells what reads differently.
struct Team {
    task: TaskId,
    /// `None` until it is read, and again when a plan changed.
    members: Option<Vec<SessionId>>,
    told: Vec<Doing>,
    /// Not before this.
    rest: Instant,
}

const GLANCE: Duration = Duration::from_millis(1500);

impl Team {
    fn new(task: TaskId) -> Self {
        Self { task, members: None, told: Vec::new(), rest: Instant::now() }
    }

    /// Goes on where it was if it is dropped and called again.
    async fn next(&mut self, app: &App) -> Vec<Doing> {
        loop {
            tokio::time::sleep_until(self.rest).await;
            let members = match &self.members {
                Some(members) => members,
                None => {
                    // An unreadable plan is said where the plan is shown.
                    let members = app.leads.team(self.task).await.unwrap_or_default();
                    self.members.insert(members)
                }
            };
            if members.is_empty() {
                pending::<()>().await;
            }
            self.rest = Instant::now() + GLANCE;
            let doing = app.sessions.doing(members).into_iter();
            let doing: Vec<_> = doing.map(|(session, detail)| Doing { session, detail }).collect();
            if doing != self.told {
                self.told.clone_from(&doing);
                return doing;
            }
        }
    }
}

/// Reads the state of a checkout when it changes. The first change is told at
/// once; while they go on, looking takes a small part of the time.
struct Checkout {
    app: Arc<App>,
    task: TaskId,
    look: Option<Look>,
    reading: Option<BoxFuture<'static, (Option<Look>, Result<GitSummary>)>>,
    began: Instant,
    /// Not before this.
    rest: Instant,
    stale: bool,
    told: Option<Option<GitSummary>>,
}

/// Looking takes at most one ninth of the time.
const REST: u32 = 8;
const LONGEST_REST: Duration = Duration::from_secs(5);

impl Checkout {
    fn new(app: &Arc<App>, task: TaskId) -> Self {
        let now = Instant::now();
        let (app, look, told) = (app.clone(), None, None);
        Self { app, task, look, reading: None, began: now, rest: now, stale: true, told }
    }

    fn changed(&mut self) {
        self.stale = true;
    }

    /// The next state that differs from the last one. `None` if it cannot be read.
    /// Goes on where it was if it is dropped and called again.
    async fn next(&mut self) -> Option<GitSummary> {
        loop {
            let reading = match &mut self.reading {
                Some(reading) => reading,
                None if !self.stale => pending().await,
                None => {
                    tokio::time::sleep_until(self.rest).await;
                    self.stale = false;
                    self.began = Instant::now();
                    let (app, task, known) = (self.app.clone(), self.task, self.look.is_some());
                    self.reading.insert(Box::pin(async move {
                        if known {
                            return (None, app.work.git_summary(task).await);
                        }
                        let (look, summary) = app.lookers.look(task).await;
                        (Some(look), summary)
                    }))
                }
            };
            let (look, summary) = reading.await;
            self.reading = None;
            self.look = look.or(self.look.take());
            let rest = (self.began.elapsed() * REST).min(LONGEST_REST);
            self.rest = Instant::now() + rest;
            let summary = match summary {
                Ok(summary) => Some(summary),
                // The task itself says so.
                Err(error)
                    if ["task-preparing", "task-closed", "missing-task"]
                        .iter()
                        .any(|code| error.has_code(code)) =>
                {
                    continue;
                }
                Err(error) => {
                    tracing::info!(?error, task = %self.task, "a checkout could not be read");
                    None
                }
            };
            if self.told.as_ref() != Some(&summary) {
                self.told = Some(summary.clone());
                return summary;
            }
        }
    }
}
