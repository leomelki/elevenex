//! What clients receive. `apps/renderer/src/app/backend/http/workspace-values.ts`
//! refuses anything else.

use super::world::{World, new_task, write};
use crate::{BranchSearch, Limits, StartWith, TaskQuery};
use serde_json::{Value, json};

fn sent(value: &impl serde::Serialize) -> Value {
    serde_json::to_value(value).unwrap()
}

#[tokio::test]
async fn replies_have_the_shape_of_the_shared_types() {
    let world = World::with(Limits { checkouts: Some(1), ..Limits::default() }).await;
    let (repo, root) = world.repo().await;
    let task = world.task(repo, "Shape").await;
    let folder = world.root(task.id).await;
    write(&folder, "a.txt", "one\n");
    let time = |value: &Value| {
        let text = value.as_str().unwrap();
        assert!(text.len() == 24 && text.ends_with('Z') && text.as_bytes()[10] == b'T', "{text}");
        value.clone()
    };
    let ready = sent(&world.work.task(task.id).await.unwrap());
    assert_eq!(
        ready,
        json!({
            "id": 1, "projectId": 1, "repoId": 1, "name": "Shape", "branchName": "shape",
            "stage": "active", "state": "ready", "projectName": "project", "repoName": "repo",
            "projectRepositoryCount": 1, "position": 0.0, "archivedAt": null, "updatedAt": time(&ready["updatedAt"]),
        })
    );
    let summary = sent(&world.work.git_summary(task.id).await.unwrap());
    let revision = summary["changesRevision"].as_str().unwrap();
    assert!(revision.len() == 64 && revision.bytes().all(|b| b.is_ascii_hexdigit()));
    assert_eq!(
        summary,
        json!({
            "taskId": 1, "branch": "shape", "upstream": null, "ahead": 0, "behind": 0, "files": 1,
            "additions": 0, "deletions": 1, "conflicted": false, "changesRevision": revision,
        })
    );
    assert_eq!(
        sent(&world.work.close_preview(task.id).await.unwrap()),
        json!({
            "taskId": 1, "sessions": 1, "running": 0, "terminals": 0, "actions": 0, "apps": 0,
            "unpushed": 0, "uncommitted": 1,
        })
    );

    let failed = world.work.create_task(new_task(repo, "Too many")).await.unwrap();
    world.failed(failed.id).await;
    let failed = sent(&world.work.task(failed.id).await.unwrap());
    assert_eq!(failed["setupStep"], "checkout");
    let issue = &failed["setupIssue"];
    assert_eq!(
        *issue,
        json!({
            "code": "other", "message": issue["message"], "canUseSnapshot": false,
            "canExceedWorktreeLimit": true,
        })
    );
    let external = world.on(repo, "Main", StartWith::Branch("main".into())).await;
    let issue = &sent(&external)["setupIssue"];
    assert_eq!(
        *issue,
        json!({
            "code": "external-checkout", "message": issue["message"],
            "canUseSnapshot": true, "workspacePath": root.to_str(),
        })
    );

    world.finish(task.id).await;
    let page = sent(
        &world
            .work
            .tasks(TaskQuery { finished: true, limit: 1, ..TaskQuery::default() })
            .await
            .unwrap(),
    );
    assert_eq!(page["nextCursor"], Value::Null);
    let closed = &page["items"][0];
    assert_eq!(closed["state"], "finished");
    time(&closed["archivedAt"]);
    assert_eq!(closed["keptWorkspace"]["path"], json!(folder));

    let project = sent(&world.work.project(task.project_id).await.unwrap());
    assert_eq!(
        project,
        json!({
            "project": { "id": 1, "name": "project", "agentInstructions": null },
            "repositories": { "nextCursor": null, "items": [
                { "id": 1, "projectId": 1, "name": "repo", "path": root, "defaultBase": null }
            ] },
        })
    );
    let search = BranchSearch { remote: true, limit: 10, ..BranchSearch::default() };
    let branches = sent(&world.work.branches(repo, search).await.unwrap());
    assert_eq!(
        branches[0],
        json!({
            "name": "main", "ref": "refs/heads/main", "current": true, "isDefault": true,
            "defaultBase": "refs/heads/main", "heldTaskName": "Main",
        })
    );
    // To hand to the real validators: see the report of this crate.
    if let Some(path) = std::env::var_os("ELEVENEX_WORK_SHAPES") {
        let all = json!({
            "tasks": [ready, failed, sent(&external), closed], "page": page, "summary": summary,
            "project": project, "branches": branches,
        });
        std::fs::write(path, all.to_string()).unwrap();
    }
}
