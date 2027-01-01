//! How tasks and conversations look to an agent: ids that say whose they are,
//! and nothing it did not ask for.

use base::{Millis, clip};
use harness::{Ask, AskKind};
use serde_json::{Value, json};
use session::{Row, Status};
use work::{IssueCode, SetupIssue, Task, TaskFacts, WorkspaceRecovery};

/// To the minute, which is all anybody reads.
pub fn when(at: Millis) -> String {
    let iso = at.iso();
    format!("{}Z", iso.get(..16).unwrap_or(&iso))
}

/// Said when it is so, left out when it is not.
pub fn yes(so: bool) -> Option<bool> {
    so.then_some(true)
}

pub fn status(status: Status) -> &'static str {
    match status {
        Status::New => "new",
        Status::Queued => "paused",
        Status::Running => "running",
        Status::Waiting => "waiting",
        Status::Failed => "failed",
        // Whether a person has looked at it is not for agents to act on.
        Status::Unseen | Status::Done => "done",
        Status::Archived => "archived",
    }
}

pub fn session(row: &Row) -> Value {
    let activity = row.activity.as_ref().map(|activity| activity.detail.as_str());
    json!({
        "sessionId": row.id,
        "taskId": row.task,
        "name": row.name,
        "status": status(row.status),
        "activity": activity.filter(|detail| !detail.is_empty()),
        "harness": row.harness,
        "model": row.selection.model,
        "effort": row.selection.effort,
        "delegatedBy": row.delegated_by.as_ref().map(|by| by.id),
        "nested": Some(row.children.total).filter(|nested| *nested > 0),
        "backgroundCommands": Some(row.commands).filter(|commands| *commands > 0),
        "updated": when(row.updated_at),
    })
}

pub fn task(task: &Task) -> Value {
    json!({
        "taskId": task.id,
        "name": task.name,
        "branch": Some(&task.branch_name).filter(|branch| !branch.is_empty()),
        "state": task.state,
        "step": task.setup_step,
        "problem": task.setup_issue.as_ref().map(problem),
        "projectId": task.project_id,
        "repoId": task.repo_id,
        "repo": (task.project_repository_count > 1).then_some(&task.repo_name),
        "temporary": yes(task.temporary),
        "kept": task.kept_workspace,
        "updated": when(task.updated_at),
    })
}

/// With the recoveries as `retry_task` calls them.
fn problem(issue: &SetupIssue) -> Value {
    let offered = [
        (issue.code == IssueCode::ExternalCheckout, "use-existing"),
        (issue.can_use_snapshot, "snapshot"),
        (issue.can_exceed_worktree_limit, "exceed-worktree-limit"),
        (issue.can_use_saved_ref, "use-saved-ref"),
        (issue.workspace_recovery == Some(WorkspaceRecovery::RestoreBranch), "restore-branch"),
        (issue.workspace_recovery == Some(WorkspaceRecovery::NewWorkspace), "new-workspace"),
    ];
    let offered = offered.into_iter().filter_map(|(offered, name)| offered.then_some(name));
    json!({
        "message": issue.message,
        "path": issue.workspace_path,
        "recoveries": offered.collect::<Vec<_>>(),
        "savedCommit": issue.saved_commit,
    })
}

pub fn facts(facts: &TaskFacts) -> Value {
    let mut shown = task(&facts.task);
    shown["project"] = facts.task.project_name.as_str().into();
    shown["repo"] = facts.task.repo_name.as_str().into();
    // A released workspace may already belong to a different task.
    if facts.released_by.is_none() || facts.task.kept_workspace.is_some() {
        shown["path"] = json!(facts.path);
    }
    shown["external"] = json!(yes(facts.external));
    shown["startCommit"] = json!(facts.start_commit.map(|commit| commit.to_string()));
    shown["finalCommit"] = json!(facts.final_commit.map(|commit| commit.to_string()));
    shown["createdBy"] = json!(facts.created_by);
    shown["finishRequestedBy"] = json!(facts.finish_requested_by);
    shown["note"] = json!(facts.note);
    shown
}

/// A decision a conversation waits for, with what is needed to answer it.
pub fn decision(ask: &Ask) -> Value {
    let short = |text: &str| clip(text, 4_000).text.to_owned();
    let mut shown = match &ask.kind {
        AskKind::Permission { title, description, input, .. } => json!({
            "kind": "permission",
            "title": title,
            "description": Some(short(description)).filter(|text| !text.is_empty()),
            "input": short(input.as_str()),
        }),
        AskKind::Plan { text } => json!({ "kind": "plan", "text": short(text) }),
        AskKind::Questions { message, questions, .. } => json!({
            "kind": "questions",
            "message": Some(short(message)).filter(|text| !text.is_empty()),
            "questions": questions.iter().map(|question| json!({
                "id": question.id,
                "text": short(&question.text),
                "multiple": yes(question.multiple),
                "choices": question.choices.iter().map(|choice| &choice.label).collect::<Vec<_>>(),
            })).collect::<Vec<_>>(),
        }),
        AskKind::Confirm { title, source, description } => json!({
            "kind": "confirm", "title": title, "source": source, "description": short(description),
        }),
        AskKind::Link { message, url } => json!({ "kind": "link", "message": message, "url": url }),
        AskKind::Unsupported { message } => json!({ "kind": "unsupported", "message": message }),
    };
    shown["decisionId"] = (*ask.id).into();
    shown
}
