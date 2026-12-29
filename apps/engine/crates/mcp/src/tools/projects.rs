//! Where am I, and what else is there.

use super::{
    Me,
    shape::{self, when, yes},
};
use crate::{
    args::{Within, args},
    tool::{Effect, Tool},
};
use base::{ProjectId, RepoId, Result, SessionId, TaskId};
use serde_json::{Value, json};
use session::{ListQuery, View};
use work::{BranchSearch, TaskQuery};

pub fn tools() -> Vec<Tool> {
    vec![
        Tool::new(
            "get_current_session",
            Effect::Reads,
            "Who you are in Elevenex: your session, task, branch, project and repository ids, and the conversations you started. Only needed when a tool wants an id you do not have.",
            current_session,
        ),
        Tool::new(
            "list_projects",
            Effect::Reads,
            "Projects on this machine with their repositories.",
            projects,
        ),
        Tool::new(
            "list_tasks",
            Effect::Reads,
            "Tasks of a project, open ones unless `finished`. With `query`, the 24 best matches by name or branch.",
            tasks,
        ),
        Tool::new(
            "find_branches",
            Effect::Reads,
            "Local and remote branches of a repository, best match first, and which task holds each.",
            branches,
        ),
        Tool::new(
            "list_sessions",
            Effect::Reads,
            "Conversations of a task with their status, newest first.",
            sessions,
        ),
    ]
}

args! { Nothing {} }

async fn current_session(me: Me, _: Nothing) -> Result<Value> {
    let row = me.row().await?;
    let task = me.engine.work.task_facts(row.task).await?;
    let delegates = me.engine.sessions.delegates(me.id).await?;
    let delegates: Vec<Value> = delegates.iter().map(shape::session).collect();
    Ok(json!({
        "session": shape::session(&row),
        "task": shape::facts(&task),
        "delegates": Some(delegates).filter(|delegates| !delegates.is_empty()),
    }))
}

args! { Projects {
    archived: bool = "Archived ones instead.",
    cursor: Option<String> = "",
} }

async fn projects(me: Me, args: Projects) -> Result<Value> {
    const PAGE: usize = 30;
    let work = &me.engine.work;
    let page = work.projects(args.archived, PAGE, args.cursor.as_deref()).await?;
    let mut projects = Vec::new();
    for project in &page.items {
        let repositories = work.project(project.id).await?.repositories.items;
        let repositories: Vec<Value> = repositories
            .iter()
            .map(|repository| {
                json!({
                    "repoId": repository.id,
                    "name": repository.name,
                    "path": repository.path,
                    "defaultBase": repository.default_base,
                })
            })
            .collect();
        projects.push(json!({
            "projectId": project.id, "name": project.name, "repositories": repositories,
        }));
    }
    Ok(json!({ "projects": projects, "cursor": page.next_cursor }))
}

args! { Tasks {
    project_id: Option<ProjectId> = "Yours if omitted.",
    query: Option<String> = "Words in the name or branch.",
    finished: bool = "",
    limit: Option<Within<1, 100>> = "30 if omitted.",
    cursor: Option<String> = "",
} }

async fn tasks(me: Me, args: Tasks) -> Result<Value> {
    let work = &me.engine.work;
    let project = match args.project_id {
        Some(project) => project,
        None => work.task(me.row().await?.task).await?.project_id,
    };
    if let Some(query) = args.query.filter(|query| !query.trim().is_empty()) {
        let found = work.search_tasks(&query, Some(project), args.finished).await?;
        let tasks: Vec<Value> = found
            .iter()
            .map(|task| json!({ "taskId": task.id, "name": task.name, "branch": task.branch_name }))
            .collect();
        return Ok(json!({ "tasks": tasks }));
    }
    let query = TaskQuery {
        project: Some(project),
        finished: args.finished,
        limit: args.limit.map_or(30, |limit| limit.0 as usize),
        cursor: args.cursor,
        from: None,
    };
    let page = work.tasks(query).await?;
    let tasks: Vec<Value> = page
        .items
        .iter()
        .map(|task| {
            json!({
                "taskId": task.id,
                "name": task.name,
                "branch": task.branch_name,
                "state": (!args.finished).then_some(task.state),
                "repo": (task.project_repository_count > 1).then_some(&task.repo_name),
                "temporary": yes(task.temporary),
                "updated": when(task.updated_at),
            })
        })
        .collect();
    Ok(json!({ "tasks": tasks, "cursor": page.next_cursor }))
}

args! { Branches {
    repo_id: Option<RepoId> = "Yours if omitted.",
    query: Option<String> = "Part of the name.",
    limit: Option<Within<1, 100>> = "20 if omitted.",
} }

async fn branches(me: Me, args: Branches) -> Result<Value> {
    let repo = match args.repo_id {
        Some(repo) => repo,
        None => me.engine.work.task(me.row().await?.task).await?.repo_id,
    };
    let search = BranchSearch {
        text: args.query.unwrap_or_default(),
        limit: args.limit.map_or(20, |limit| limit.0 as usize),
        remote: true,
    };
    let found = me.engine.work.branches(repo, search).await?;
    let base = found.iter().find_map(|branch| branch.default_base.clone());
    let branches: Vec<Value> = found
        .iter()
        .map(|branch| {
            json!({
                "name": branch.name,
                "ref": branch.full,
                "default": yes(branch.is_default),
                "task": branch.held_task_name,
            })
        })
        .collect();
    Ok(json!({ "branches": branches, "defaultBase": base }))
}

args! { SessionList {
    task_id: Option<TaskId> = "Yours if omitted.",
    nested_under: Option<SessionId> = "Those nested under this one instead of the top level.",
    archived: bool = "Archived ones instead.",
    limit: Option<Within<1, 100>> = "30 if omitted.",
    cursor: Option<String> = "",
} }

async fn sessions(me: Me, args: SessionList) -> Result<Value> {
    let sessions = &me.engine.sessions;
    let task = match (args.task_id, args.nested_under) {
        (Some(task), _) => task,
        (None, Some(parent)) => sessions.row(parent).await?.task,
        (None, None) => me.row().await?.task,
    };
    // Tells apart a task without conversations and one that does not exist.
    me.engine.work.task(task).await?;
    let view = match args.nested_under {
        Some(parent) => View::Children(parent),
        None if args.archived => View::Archived,
        None => View::Roots,
    };
    let limit = args.limit.map_or(30, |limit| limit.0 as usize);
    let page =
        sessions.ordinary_mcp_list(ListQuery { task, view, cursor: args.cursor, limit }).await?;
    let sessions: Vec<Value> = page.rows.iter().map(shape::session).collect();
    Ok(json!({ "sessions": sessions, "cursor": page.next }))
}
