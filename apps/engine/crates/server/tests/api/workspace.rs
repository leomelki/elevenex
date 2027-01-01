use crate::world::{Events, World};
use http::Method;
use serde_json::{Value, json};

#[path = "threads.rs"]
mod threads;

const ROOT: &str = "/api/desktop-workspace";

impl World {
    /// A project with one repository. Returns its id and the repository's.
    pub async fn project(&self, name: &str) -> (i64, i64) {
        let path = self.repository(&format!("{name}-files"));
        let project = self.post(format!("{ROOT}/projects"), json!({ "name": name, "path": path }));
        let project = project.await.ok();
        let repo = project["repositories"]["items"][0]["id"].as_i64().unwrap();
        (project["project"]["id"].as_i64().unwrap(), repo)
    }
    /// A task that is ready to work in.
    pub async fn task(&self, repo: i64, name: &str) -> i64 {
        let new = json!({ "repoId": repo, "name": name, "requestId": name, "mode": "new" });
        let task = self.post(format!("{ROOT}/tasks"), new).await.ok();
        let id = task["id"].as_i64().unwrap();
        self.until(id, "ready").await;
        id
    }
    /// Follow the changes until the task is in this state.
    pub async fn until(&self, task: i64, state: &str) {
        let page = self.get(format!("{ROOT}/tasks?task={task}")).await.ok();
        let mut changes = self.changes(page["changes"].as_str(), "").await;
        let mut tasks = page["items"].as_array().unwrap().clone();
        loop {
            match tasks.iter().find(|row| row["id"] == task).map(|row| &row["state"]) {
                Some(now) if now == state => return,
                Some(now) if now == "failed" => panic!("{tasks:?}"),
                _ => {}
            }
            tasks = changes.next().await["tasks"].as_array().cloned().unwrap_or_default();
        }
    }
    /// What happens in the workspace, from a position on.
    pub async fn changes(&self, after: Option<&str>, query: &str) -> Events {
        let path = format!("{ROOT}/events{query}");
        let mut request = self.window_request(&self.token, Method::GET, &path, None);
        if let Some(after) = after {
            request.headers_mut().insert("last-event-id", after.parse().unwrap());
        }
        Events::new(self.send(request).await, false)
    }
    /// The conversation a task begins with.
    pub async fn session(&self, task: i64) -> i64 {
        let path = format!("{ROOT}/tasks/{task}/sessions?view=roots");
        let page = self.get(&path).await.ok();
        page["items"][0]["id"].as_i64().unwrap()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn from_a_folder_to_a_conversation_and_back() {
    let mut world = World::new().await;
    let free = format!("{ROOT}/projects/name-availability?name=Example");
    assert_eq!(world.get(&free).await.ok(), json!({ "available": true }));
    let (project, repo) = world.project("Example").await;
    assert_eq!(world.get(&free).await.ok(), json!({ "available": false }));

    let listed = world.get(format!("{ROOT}/projects?limit=50")).await.ok();
    assert_eq!(listed["activity"], json!({ "running": 0, "attention": 0, "projects": {} }));

    let task = world.task(repo, "First task").await;
    let tasks = world.get(format!("{ROOT}/tasks?projectId={project}&state=active")).await.ok();
    assert_eq!(tasks["items"][0]["id"], task);
    let found = world.get(format!("{ROOT}/task-search?query=first&state=active")).await.ok();
    assert_eq!(found[0]["id"], task);
    let asked = format!("{ROOT}/task-requests?repoId={repo}&requestId=First+task");
    assert_eq!(world.get(&asked).await.ok()["task"]["id"], task);
    let branches = world.get(format!("{ROOT}/branches?repoId={repo}&query=&limit=50")).await.ok();
    assert_eq!(branches.as_array().unwrap().len(), 2, "{branches}");

    let session = world.session(task).await;
    let created = world.post(format!("{ROOT}/sessions"), json!({ "taskId": task, "name": "Two" }));
    let second = created.await.ok();
    assert_eq!((&second["name"], &second["status"]), (&json!("Two"), &json!("queued")));
    let second = second["id"].as_i64().unwrap();

    let nest = format!("{ROOT}/tasks/{task}/sessions/{second}/parent");
    let nested = world.post(&nest, json!({ "parentSessionId": session })).await.ok();
    assert_eq!(nested["parentSessionId"], session);
    let children = format!("{ROOT}/tasks/{task}/sessions?view=children&parent={session}");
    assert_eq!(world.get(&children).await.ok()["items"][0]["id"], second);
    let elsewhere = format!("{ROOT}/tasks/999/sessions/{second}/parent");
    assert_eq!(world.post(&elsewhere, json!({ "parentSessionId": null })).await.status, 404);
    assert_eq!(world.post(&nest, json!({})).await.status, 400);

    let session_url = |action: &str| format!("{ROOT}/tasks/{task}/sessions/{second}/{action}");
    world.post(&session_url("archive"), json!({ "confirmStop": false })).await.ok();
    let archived = format!("{ROOT}/tasks/{task}/sessions?view=archived");
    assert_eq!(world.get(&archived).await.ok()["items"][0]["status"], "archived");
    let restored = world.post(&session_url("restore"), json!({})).await.ok();
    assert_eq!(restored["status"], "queued");
    world.post(&session_url("delete"), json!({})).await.ok();

    let preview = world.get(format!("{ROOT}/tasks/{task}/close-preview")).await.ok();
    assert_eq!((&preview["sessions"], &preview["running"]), (&json!(1), &json!(0)));
    let finish = format!("{ROOT}/tasks/{task}/finish");
    let finished = world.post(&finish, json!({ "confirmStop": false })).await.ok();
    assert_eq!(finished["state"], "finished");
    let reopened = world.post(format!("{ROOT}/tasks/{task}/reopen"), json!({})).await.ok();
    assert_ne!(reopened["state"], "finished");
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recovery_keeps_the_task_and_leaves_the_replaced_folder_alone() {
    let mut world = World::new().await;
    let (_, repo) = world.project("Recovery").await;
    let id = world.task(repo, "Recover").await;
    let session = world.session(id).await;
    let folder = world.checkout(id).await;
    let task = format!("{ROOT}/tasks/{id}");
    let retry = format!("{task}/retry");
    std::fs::remove_file(folder.join(".git")).unwrap();
    std::fs::write(folder.join("mine.txt"), "keep this").unwrap();
    let failed = world.get(&task).await.ok();
    assert_eq!(failed["setupIssue"]["workspaceRecovery"], "new-workspace");

    // Unknown or malformed choices must never silently become plain retries.
    for body in [
        json!({"recovery": "unknown"}),
        json!({"recovery": null}),
        json!({"recovery": "use-saved-ref", "savedCommit": 1}),
        json!({"savedCommit": "a".repeat(40)}),
    ] {
        assert_eq!(world.post(&retry, body.clone()).await.status, 400, "{body}");
    }
    // Valid choices for a different problem reach the task's consent check.
    for choice in
        ["use-existing", "snapshot", "exceed-worktree-limit", "restore-branch", "use-saved-ref"]
    {
        let reply = world.post(&retry, json!({"recovery": choice})).await;
        assert_eq!(reply.status, 409, "{choice}: {}", reply.json());
        assert_eq!(reply.json()["code"], "task-changed");
    }
    assert_eq!(world.get(&task).await.ok(), failed);
    let separate = json!({"recovery": "new-workspace"});
    world.post(&retry, separate.clone()).await.ok();
    world.until(id, "ready").await;
    assert_ne!(world.checkout(id).await, folder);
    assert_eq!(world.session(id).await, session);
    assert_eq!(std::fs::read_to_string(folder.join("mine.txt")).unwrap(), "keep this");
    assert_eq!(world.post(&retry, separate).await.status, 409);

    // A missing workspace needs only a plain retry, with no request body.
    std::fs::remove_dir_all(world.checkout(id).await).unwrap();
    let missing = world.get(&task).await.ok();
    assert_eq!(missing["setupIssue"]["workspaceRecovery"], "prepare");
    world.receive(world.window_request(&world.token, Method::POST, &retry, None)).await.ok();
    world.until(id, "ready").await;
    assert_eq!(world.session(id).await, session);
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_page_holds_what_was_asked_for() {
    let mut world = World::new().await;
    let (project, repo) = world.project("Pages").await;
    let (other, _) = world.project("Other").await;
    let mut tasks = vec![];
    for name in ["one", "two", "three"] {
        tasks.push(world.task(repo, name).await);
    }
    let [oldest, middle, newest] = tasks[..] else { panic!() };
    let read = async |query: String| world.get(format!("{ROOT}/tasks?limit=1{query}")).await.ok();
    let shown = |page: &Value| (page["items"][0]["id"].as_i64().unwrap(), page["earlier"].clone());
    let first = read(String::new()).await;
    assert_eq!(shown(&first), (newest, json!(false)));
    let next = read(format!("&cursor={}", first["nextCursor"].as_str().unwrap())).await;
    assert_eq!(shown(&next), (middle, json!(true)));
    assert_eq!(shown(&read(format!("&task={newest}")).await), (newest, json!(false)));
    assert_eq!(shown(&read(format!("&task={oldest}")).await), (oldest, json!(true)));
    // One that is not in this list does not matter.
    for elsewhere in
        [format!("&task=999&projectId={project}"), format!("&task={oldest}&state=finished")]
    {
        let page = read(elsewhere).await;
        assert_ne!(page["items"][0]["id"], oldest);
        assert_eq!(page["earlier"], false);
    }
    let elsewhere = read(format!("&task={oldest}&projectId={other}")).await;
    assert_eq!(elsewhere["items"], json!([]));

    // Its conversations come along, also one that nobody would list.
    let session = world.session(oldest).await;
    let archive = format!("{ROOT}/tasks/{oldest}/sessions/{session}/archive");
    world.post(archive, json!({ "confirmStop": false })).await.ok();
    let listed = read(format!("&task={oldest}")).await["items"][0]["sessions"].clone();
    assert_eq!(listed, json!({ "items": [], "nextCursor": null, "archived": true }));
    let listed =
        read(format!("&task={oldest}&session={session}")).await["items"][0]["sessions"].clone();
    assert_eq!(
        (&listed["items"][0]["id"], &listed["items"][0]["status"]),
        (&json!(session), &json!("archived"))
    );
    // The conversation of another task does not.
    let foreign = read(format!("&task={middle}&session={session}")).await;
    assert_ne!(foreign["items"][0]["sessions"]["items"][0]["id"], session);

    // Without a list, the one the task is in.
    let finish = format!("{ROOT}/tasks/{oldest}/finish");
    world.post(finish, json!({ "confirmStop": false })).await.ok();
    let closed = read(format!("&task={oldest}")).await;
    assert_eq!((shown(&closed), &closed["state"]), ((oldest, json!(false)), &json!("finished")));
    let projects = world.get(format!("{ROOT}/projects?limit=1&project={other}")).await.ok();
    assert_eq!((&projects["items"][0]["id"], &projects["earlier"]), (&json!(other), &json!(true)));
    world.close().await;
}

/// A window reads once and is told the rest, also what it missed.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn changes_arrive_as_rows() {
    let mut world = World::new().await;
    let (project, repo) = world.project("Live").await;
    let page = world.get(format!("{ROOT}/tasks")).await.ok();
    let mut changes = world.changes(page["changes"].as_str(), "").await;
    let new = json!({ "repoId": repo, "name": "Pushed", "requestId": "a", "mode": "new" });
    let task = world.post(format!("{ROOT}/tasks"), new).await.ok()["id"].clone();
    let (mut states, mut sessions) = (vec![], vec![]);
    while states.last() != Some(&json!("ready")) || sessions.is_empty() {
        let change = changes.next().await;
        for row in change["tasks"].as_array().into_iter().flatten() {
            assert_eq!((&row["id"], &row["projectId"]), (&task, &json!(project)));
            states.push(row["state"].clone());
        }
        sessions.extend(change["sessions"].as_array().into_iter().flatten().cloned());
        assert!(change.get("reset").is_none(), "{change}");
    }
    assert_eq!(states[0], "preparing");
    let session = sessions[0]["id"].as_i64().unwrap();

    // A turn, seen from the list. It lasts until it is told to go on: a short
    // one can be over before its beginning is told.
    let chat = format!("{ROOT}/tasks/{task}/sessions/{session}/chat");
    let id = crate::chat::uuid();
    let say = json!({ "type": "send", "text": "hi, wait", "queue": false, "deliveryId": id });
    world.post(&chat, say).await.ok();
    let mut running = vec![];
    for (status, waits) in [("running", true), ("review", false)] {
        let mut now = json!(null);
        while now != status {
            let change = changes.next().await;
            if let Some(row) = change["sessions"].as_array().and_then(|rows| rows.last()) {
                now = row["status"].clone();
            }
            running.extend(change.get("activity").map(|activity| activity["running"].clone()));
        }
        if waits {
            world.agent.go_on();
        }
    }
    assert_eq!(running, [json!(1), json!(0)], "counts are told when they change");

    // A window that was away hears of everything once.
    let away = changes.last_id.clone();
    drop(changes);
    let second = world.post(format!("{ROOT}/sessions"), json!({ "taskId": task, "name": "Two" }));
    let second = second.await.ok()["id"].as_i64().unwrap();
    let mut changes = world.changes(away.as_deref(), "").await;
    let missed = changes.next().await;
    assert_eq!(missed["sessions"][0]["id"], second, "{missed}");
    let delete = format!("{ROOT}/tasks/{task}/sessions/{second}/delete");
    world.post(delete, json!({})).await.ok();
    assert_eq!(changes.next().await["gone"], json!([second]));
    let update = format!("{ROOT}/projects/{project}/archive");
    world.post(update, json!({})).await.ok();
    while changes.next().await["projects"] != true {}

    // Without a position, or with one of another run, everything may be new.
    let position = changes.last_id.clone();
    assert_eq!(world.changes(None, "").await.next().await["reset"], true);
    world.restart().await;
    let mut changes = world.changes(position.as_deref(), "").await;
    assert_eq!(changes.next().await, json!({ "reset": true }));

    // A window that is closed ends its stream.
    let mut end = world.native_request(Method::DELETE, "/api/desktop-client/sessions", None);
    end.headers_mut().insert("x-elevenex-client-token", world.token.parse().unwrap());
    assert_eq!(world.receive(end).await.status, 204);
    assert!(changes.is_cut().await);
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_checkout_a_window_shows_is_followed() {
    let mut world = World::new().await;
    let (_, repo) = world.project("Followed").await;
    let task = world.task(repo, "Edit").await;
    let other = world.task(repo, "Unseen").await;
    let (checkout, unseen) = (world.checkout(task).await, world.checkout(other).await);
    let page = world.get(format!("{ROOT}/tasks")).await.ok();
    let mut changes = world.changes(page["changes"].as_str(), &format!("?task={task}")).await;
    let mut git = async |wanted: i64| loop {
        let change = changes.next().await;
        if let Some(git) = change.get("git") {
            assert_eq!(git["taskId"], task);
            if git["files"] == wanted {
                return git.clone();
            }
        }
    };
    let clean = git(0).await;
    std::fs::write(unseen.join("new.txt"), "new\n").unwrap();
    std::fs::write(checkout.join("new.txt"), "new\n").unwrap();
    let edited = git(1).await;
    assert_ne!(edited["changesRevision"], clean["changesRevision"]);
    let commit = json!({ "type": "commit", "message": "New file" });
    world.post(format!("{ROOT}/tasks/{task}/git"), commit).await.ok();
    assert_eq!(git(0).await["ahead"], 1);
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn commits_what_was_chosen() {
    let mut world = World::new().await;
    let (_, repo) = world.project("Commits").await;
    let task = world.task(repo, "Change files").await;
    let session = world.session(task).await;
    let checkout = world.checkout(task).await;
    std::fs::write(checkout.join("README.md"), "# Changed\n").unwrap();
    std::fs::write(checkout.join("new.txt"), "new\n").unwrap();

    let git = format!("{ROOT}/tasks/{task}/git");
    let summary = world.get(&git).await.ok();
    assert_eq!((&summary["files"], &summary["additions"]), (&json!(2), &json!(2)), "{summary}");

    let choice = json!({ "includeUnstaged": true, "excluded": ["new.txt"], "includedSecrets": [] });
    let mut asked = choice.clone();
    asked["query"] = json!("");
    let preview = world.post(format!("{ROOT}/tasks/{task}/commit-preview"), asked).await.ok();
    assert_eq!((&preview["total"], &preview["selected"]["files"]), (&json!(2), &json!(1)));
    assert_eq!((&preview["running"], &preview["runningCount"]), (&json!([]), &json!(0)));

    let files = format!("{ROOT}/tasks/{task}/review/files?comparison=uncommitted&offset=0");
    let page = world.get(&files).await.ok();
    assert_eq!(page["total"], 2, "{page}");
    let revision = page["revision"].as_str().unwrap();
    let file = format!(
        "{ROOT}/tasks/{task}/review/file?comparison=uncommitted&offset=0&revision={revision}&path=README.md"
    );
    let lines = world.get(&file).await.ok()["lines"].clone();
    assert_eq!(lines.as_array().unwrap().len(), 2, "{lines}");

    // A detached review sees this and nothing else.
    let review = world.open(json!({ "role": "review", "taskId": task })).await;
    let see = async |path: &str| {
        world.receive(world.window_request(&review, Method::GET, path, None)).await.status
    };
    assert_eq!(see(&files).await, 200);
    assert_eq!(see(&files.replace(&format!("tasks/{task}"), "tasks/999")).await, 403);
    assert_eq!(see(&git).await, 403);
    assert_eq!(see(&format!("{ROOT}/tasks/{task}/sessions/{session}/chat")).await, 403);

    let commit = json!({
        "type": "commit", "message": "", "selection": choice, "revision": preview["revision"],
    });
    let done = world.post(&git, commit.clone()).await.ok();
    assert_eq!((&done["files"], &done["ahead"]), (&json!(1), &json!(1)), "{done}");
    let log = std::process::Command::new("git")
        .current_dir(&checkout)
        .args(["log", "-1", "--format=%s", "--name-only"])
        .output()
        .unwrap();
    let log = String::from_utf8(log.stdout).unwrap();
    assert_eq!(
        log.split_whitespace().collect::<Vec<_>>(),
        ["Describe", "the", "change", "README.md"]
    );

    // What the person saw is gone, and the refusal says so.
    let stale = world.post(&git, commit).await;
    assert_eq!(stale.status, 409);
    assert!(stale.json()["code"].is_string(), "{}", stale.json());
    world.close().await;
}

impl World {
    pub async fn checkout(&self, task: i64) -> std::path::PathBuf {
        // Worktrees of a repository are listed by Git itself.
        let task = self.get(format!("{ROOT}/tasks/{task}")).await.ok();
        let branch = format!("branch refs/heads/{}", task["branchName"].as_str().unwrap());
        let project = task["projectId"].as_i64().unwrap();
        let project: Value = self.get(format!("{ROOT}/projects/{project}")).await.ok();
        let main = project["repositories"]["items"][0]["path"].as_str().unwrap().to_owned();
        let list = std::process::Command::new("git")
            .current_dir(main)
            .args(["worktree", "list", "--porcelain"])
            .output()
            .unwrap();
        let list = String::from_utf8(list.stdout).unwrap();
        let entry = list.split("\n\n").find(|entry| entry.contains(&branch)).expect("a checkout");
        entry.lines().next().unwrap().strip_prefix("worktree ").unwrap().into()
    }
}
