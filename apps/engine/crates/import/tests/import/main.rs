//! What arrives, from databases of several versions with real repositories.
#![allow(clippy::unwrap_used)]

mod old;

use base::{SessionId, TaskId};
use import::Report;
use old::{Old, VERSIONS, at, ms};
use serde_json::{Value, json};
use std::{fs, time::Duration};
use store::{OptionalExtension, Store};

async fn column(store: &Store, sql: String) -> Value {
    let read = store.read(move |db| {
        Ok(db
            .query_row(&sql, [], |row| {
                Ok(match row.get_ref(0)? {
                    store::rusqlite::types::ValueRef::Null => Value::Null,
                    store::rusqlite::types::ValueRef::Integer(number) => number.into(),
                    store::rusqlite::types::ValueRef::Real(number) => number.into(),
                    value => value.as_str()?.into(),
                })
            })
            .optional()?)
    });
    read.await.unwrap().unwrap_or(Value::Null)
}
async fn session(store: &Store, id: i64, what: &str) -> Value {
    column(store, format!("SELECT {what} FROM session WHERE id = {id}")).await
}

/// One of everything, as somebody who used it for a while has it.
fn a_full_life(old: &Old) -> String {
    let first = old.repository("app");
    let root = old.path("app");
    let place = |name: &str| old.text(&format!("trees/{name}"));
    old.git(&root, &["worktree", "add", "-q", "-b", "fix-login", &place("one")]);
    old.git(&root, &["worktree", "add", "-q", "--detach", &place("two")]);
    old.git(&root, &["worktree", "add", "-q", "-b", "own", &place("own")]);
    old.git(&root, &["worktree", "add", "-q", "-b", "gone", &place("gone")]);
    old.git(&root, &["worktree", "add", "-q", "-b", "kept", &place("kept")]);
    old.git(&root, &["worktree", "add", "-q", "--detach", &place("used")]);
    fs::remove_dir_all(old.path("trees/gone")).unwrap();
    fs::write(old.path("trees/kept/a.txt"), "edited\n").unwrap();

    old.project(1, "App");
    old.project(2, "app");
    old.add("projects", json!({ "id": 3, "name": "Missions", "hidden": 1, "created_at": at(3), "updated_at": at(3) }));
    old.repo(1, 1, "app");
    old.repo(2, 2, "nowhere");
    old.repo(3, 3, "app");
    let looks =
        json!({ "appearance": { "look": "emoji", "hue": "plum", "emoji": "🦊", "new": 1 } });
    old.add(
        "desktop_workspace_metadata",
        json!({ "kind": "project", "resource_id": 1, "value": looks }),
    );
    old.add(
        "desktop_workspace_metadata",
        json!({ "kind": "task", "resource_id": 11, "value": { "stage": "waiting" } }),
    );
    for (id, name, ours) in [
        (1, "one", true),
        (2, "two", true),
        (3, "own", false),
        (4, "gone", true),
        (5, "kept", true),
        (6, "used", true),
    ] {
        old.checkout(id, "app", &format!("trees/{name}"), ours);
    }
    old.task(10, 1, "app", json!({ "is_default": true, "name": "main" }));
    old.task(11, 1, "trees/one", json!({ "pool_worktree_id": 1, "task_branch": "old-name", "starting_commit": first, "task_draft": "next", "task_request_id": "r-11" }));
    old.task(12, 1, "trees/two", json!({ "link_status": "unlinked", "task_branch": "done", "starting_commit": first, "final_commit": first, "archived_at": at(50) }));
    old.task(13, 1, "trees/own", json!({ "pool_worktree_id": 3, "starting_commit": first }));
    old.task(
        14,
        1,
        "trees/gone",
        json!({ "pool_worktree_id": 4, "starting_commit": first, "task_branch": "gone" }),
    );
    old.task(15, 1, "trees/kept", json!({ "pool_worktree_id": 5, "final_commit": first, "starting_commit": first, "archived_at": at(50) }));
    old.task(16, 1, "", json!({ "link_status": "unlinked", "task_state": "failed", "task_error": { "code": "worktree_limit_reached", "message": "There are too many." }, "task_config": { "mode": "new", "branchName": "later", "baseRef": "main" } }));
    old.task(17, 1, "", json!({ "checkout_mode": "directory", "name": "a folder" }));
    old.task(18, 1, "", json!({ "link_status": "unlinked", "task_state": "preparing", "task_config": { "mode": "new", "branchName": "begun", "baseRef": "refs/heads/main" } }));
    first
}

#[tokio::test(flavor = "multi_thread")]
async fn tasks_arrive_as_they_are_now() {
    for (version, schema) in VERSIONS {
        let mut old = Old::new(schema);
        a_full_life(&old);
        old.crash();
        let before = old.files();
        let store = old.take_over().await.unwrap();
        assert_eq!(old.files(), before, "{version}: the earlier files were changed");

        let report = Report::read(&store).await.unwrap().unwrap();
        assert_eq!(report.failed, None, "{version}");
        let came = (report.projects, report.repositories, report.open_tasks, report.closed_tasks);
        assert_eq!(came, (2, 2, 5, 2), "{version}: {report:?}");

        let work = old.work(&store);
        let projects = work.projects(false, 10, None).await.unwrap().items;
        let names: Vec<_> = projects.iter().map(|project| project.name.as_str()).collect();
        assert_eq!(names, ["App", "app (2)"]);
        let look = serde_json::to_value(&projects[0].appearance).unwrap();
        assert_eq!(look, json!({ "look": "emoji", "hue": "plum", "emoji": "🦊" }));
        let detail = work.project(projects[0].id).await.unwrap();
        assert_eq!(detail.repositories.items[0].default_base.as_deref(), Some("refs/heads/main"));

        let all = |finished| work::TaskQuery { finished, limit: 100, ..Default::default() };
        let ids = |page: work::Page<work::Task>| {
            page.items.iter().map(|task| task.id.get()).collect::<Vec<_>>()
        };
        let open = ids(work.tasks(all(false)).await.unwrap());
        assert_eq!(open, [18, 16, 14, 13, 11], "{version}: the newest is at the top");

        let ready = work.task(TaskId::from_row(11)).await.unwrap();
        assert_eq!((ready.state, &*ready.branch_name), (work::State::Ready, "fix-login"));
        assert_eq!(ready.stage, work::Stage::Waiting);
        let place = work.checkout(TaskId::from_row(11)).await.unwrap();
        assert_eq!(place.path, old.path("trees/one"));
        assert_eq!(work.draft(TaskId::from_row(11)).await.unwrap(), "next");

        let own = work.task_facts(TaskId::from_row(13)).await.unwrap();
        assert!(own.external && own.task.state == work::State::Ready, "{own:?}");

        let missing = work.task(TaskId::from_row(14)).await.unwrap();
        assert_eq!((missing.state, &*missing.branch_name), (work::State::Failed, "gone"));
        let ways = missing.setup_issue.unwrap().workspace_recovery;
        assert_eq!(ways, Some(work::WorkspaceRecovery::Prepare));

        let never = work.task(TaskId::from_row(16)).await.unwrap();
        assert!(never.setup_issue.unwrap().message.contains("There are too many."));
        // Closed in the same moment, and still two different moments.
        assert_eq!(ids(work.tasks(all(true)).await.unwrap()), [15, 12]);
        let times = "SELECT count(DISTINCT finished_at) FROM task WHERE finished_at IS NOT NULL";
        assert_eq!(column(&store, times.into()).await, 2);
        let kept = "SELECT worktree_id || ' ' || (issue ->> 'reason') FROM task WHERE id = 15";
        let kept = column(&store, kept.into()).await;
        assert_eq!(kept, "5 It had changes that are not committed.");
        store.close().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn tasks_go_on_in_this_engine() {
    let mut old = Old::new(VERSIONS[2].1);
    a_full_life(&old);
    old.stop();
    let store = old.take_over().await.unwrap();
    let work = old.work(&store);
    work.start(work::Hooks {
        resources: vec![],
        conversations: std::sync::Arc::new(Quiet),
        watcher: None,
    });
    let settled =
        async |id: i64| work.settled(TaskId::from_row(id), Duration::from_secs(60)).await.unwrap();
    // What was being prepared goes on, in the checkout nobody has. `used` is
    // not taken: nobody knows how it was left.
    let begun = settled(18).await;
    assert_eq!((begun.state, &*begun.branch_name), (work::State::Ready, "begun"), "{begun:?}");
    let place = work.checkout(begun.id).await.unwrap();
    assert_eq!(place.path, old.path("trees/two"));

    let again = |id: i64| work.retry_task(TaskId::from_row(id), work::Retry::default());
    again(16).await.unwrap();
    let later = settled(16).await;
    assert_eq!((later.state, &*later.branch_name), (work::State::Ready, "later"), "{later:?}");
    again(14).await.unwrap();
    let gone = settled(14).await;
    assert_eq!((gone.state, &*gone.branch_name), (work::State::Ready, "gone"), "{gone:?}");

    // Closed ones open where they were: with their edits, or on their branch.
    old.git(&old.path("app"), &["branch", "done"]);
    for (id, branch) in [(15, "kept"), (12, "done")] {
        work.reopen_task(TaskId::from_row(id)).await.unwrap();
        let task = settled(id).await;
        assert_eq!((task.state, &*task.branch_name), (work::State::Ready, branch), "{task:?}");
    }
    let kept = work.checkout(TaskId::from_row(15)).await.unwrap().path;
    assert_eq!(fs::read_to_string(kept.join("a.txt")).unwrap(), "edited\n");

    work.finish_task(TaskId::from_row(11), work::Consent::default()).await.unwrap();
    assert_eq!(settled(11).await.state, work::State::Finished);
    work.finish_task(TaskId::from_row(13), work::Consent::default()).await.unwrap();
    settled(13).await;
    assert_eq!(old.git(&old.path("trees/own"), &["branch", "--show-current"]), "own", "not ours");
    work.close(Duration::from_secs(5)).await;
    store.close().await;
}

/// Conversations that have nothing to do.
struct Quiet;
impl work::Conversations for Quiet {
    fn settle(&self, _: TaskId) -> work::Later<'_, base::Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn is_idle(&self, _: SessionId) -> bool {
        true
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn conversations_arrive_with_all_that_belongs_to_them() {
    let mut old = Old::new(VERSIONS[2].1);
    a_full_life(&old);
    let config = old.path("claude-config");
    fs::create_dir_all(config.join("projects/-x")).unwrap();
    fs::write(config.join("projects/-x/moved.jsonl"), "").unwrap();
    let pi = old.path("2026-01-01T00-00-00_from-name.jsonl");
    fs::write(&pi, "{\"type\":\"session\",\"id\":\"inside\"}\n{}\n").unwrap();
    let preset = |id: &str, name: &str, provider: &str, model: &str, default: bool| {
        json!({ "id": id, "name": name, "provider": provider, "model": model,
                "reasoningEffort": "high", "fastMode": true, "isDefault": default })
    };
    old.add(
        "app_settings",
        json!({
            "id": 1, "default_agent_provider": "claude", "created_at": at(0), "updated_at": at(0),
            "agent_model_presets": [preset("p1", "Best", "claude", "opus", true),
                                    preset("p1", " best ", "codex", "gpt", false),
                                    preset("p3", "Other", "gone", "x", true)],
            "default_model_by_provider": { "pi": "small" },
            "last_used_agent_config": { "provider": "codex", "model": "gpt", "reasoningEffort": "low", "fastMode": false },
            "claude_config_directories": [config.to_str().unwrap()],
            "run_time_limit_hours": 1.5,
        }),
    );
    let task = |id| Some(id);
    old.talk(20, 1, task(11), json!({ "claude_session_id": "c-20", "transcript_worktree_path": "/before", "last_completion_at": at(30), "has_unreviewed_completion": 1, "plan_mode": 1 }));
    old.talk(21, 1, task(11), json!({ "codex_session_id": "x-21", "parent_session_id": 20, "nesting_order": 4, "delegated_by_session_id": 20, "last_completion_at": at(31), "name": "a\nb" }));
    old.talk(22, 1, task(11), json!({ "claude_session_id": "moved", "parent_session_id": 21, "claude_model_selection": { "model": "haiku" } }));
    old.talk(23, 1, task(11), json!({ "active_agent_provider": "pi", "pi_session_path": pi.to_str().unwrap(), "plan_mode": 1, "status": "archived", "archived_by_task": 1 }));
    old.talk(24, 1, task(11), json!({ "active_agent_provider": "codex", "agent_selection": { "provider": "codex", "model": "big", "reasoningEffort": "max" }, "parent_session_id": 23, "status": "created", "name": null }));
    old.talk(25, 1, task(11), json!({ "active_agent_provider": "antigravity", "antigravity_session_id": "a-25", "antigravity_selection": { "model": "g", "mode": "auto", "plan": true } }));
    old.talk(26, 1, task(12), json!({ "opencode_session_id": "ses_26", "active_agent_provider": "opencode", "status": "archived", "archived_by_task": 1 }));
    old.talk(27, 1, task(12), json!({ "claude_session_id": "c-27", "status": "archived" }));
    old.talk(28, 1, task(10), json!({ "claude_session_id": "c-28" }));
    old.talk(30, 1, None, json!({ "claude_session_id": "c-30" }));
    old.talk(31, 3, None, json!({ "surface": "agent" }));
    old.talk(32, 1, task(11), json!({ "is_temporary": 1 }));
    old.talk(34, 1, task(11), json!({ "surface": "embedded_review_chat" }));
    old.talk(33, 1, task(11), json!({ "active_agent_provider": "retired-agent" }));
    old.add("scratchpad_sections", json!({ "project_id": 1, "name": "n", "content": "text", "created_at": at(0), "updated_at": at(0) }));
    old.stop();
    let store = old.take_over().await.unwrap();

    let report = Report::read(&store).await.unwrap().unwrap();
    assert_eq!((report.failed, report.conversations, report.presets), (None, 9, 3));
    let left: Vec<_> = report.left.iter().map(|left| (left.what.as_str(), left.count)).collect();
    assert_eq!(
        left,
        [
            ("conversations with the earlier assistant for several tasks", 1),
            ("side discussions of plans and changes", 1),
            ("conversations whose task was deleted", 1),
            ("temporary conversations", 1),
            ("conversations with agents that are not supported any more", 1),
            ("project notes", 1),
        ]
    );
    let selection = |model: Option<&str>, effort: Option<&str>, fast: bool| {
        json!({ "model": model, "effort": effort, "fast": fast }).to_string()
    };
    let is = async |id: i64, what: &str, expected: Value| {
        assert_eq!(session(&store, id, what).await, expected, "{what} of {id}");
    };
    let same = async |id: i64, model, effort, fast| {
        let saved = session(&store, id, "selection").await;
        let saved: Value = serde_json::from_str(saved.as_str().unwrap()).unwrap();
        let expected: Value = serde_json::from_str(&selection(model, effort, fast)).unwrap();
        assert_eq!(saved, expected, "selection of {id}");
    };
    is(20, "harness || ' ' || native_id || ' ' || cwd", json!("claude c-20 /before")).await;
    is(20, "completed_kind || ' ' || completed_at", json!(format!("done {}", ms(30)))).await;
    is(20, "seen_at", Value::Null).await;
    is(20, "plan", json!(1)).await;
    is(20, "started_at", json!(ms(20))).await;
    same(20, Some("opus"), Some("high"), true).await;
    // The row said Claude, but Codex had been used.
    is(21, "harness || ' ' || native_id", json!("codex x-21")).await;
    is(
        21,
        "name || ' ' || nest_order || ' ' || parent_id || ' ' || delegated_by",
        json!("a b 4 20 20"),
    )
    .await;
    is(21, "seen_at", json!(ms(31))).await;
    same(21, Some("gpt"), Some("low"), false).await;
    is(22, "parent_id", json!(20)).await;
    is(22, "native_state ->> 'config'", json!(config.to_str().unwrap())).await;
    same(22, Some("haiku"), None, false).await;
    is(
        23,
        "native_id || ' ' || (native_state ->> 'file')",
        json!(format!("inside {}", pi.display())),
    )
    .await;
    is(
        23,
        "archived_by || ' ' || archived_at || ' ' || plan",
        json!(format!("person {} 0", ms(24))),
    )
    .await;
    same(23, Some("small"), None, false).await;
    is(24, "parent_id", Value::Null).await;
    is(24, "started_at", Value::Null).await;
    is(24, "name", Value::Null).await;
    same(24, Some("big"), Some("max"), false).await;
    is(25, "permission_mode || ' ' || plan", json!("auto 1")).await;
    is(26, "archived_at", Value::Null).await;
    is(27, "archived_by", json!("person")).await;
    let outside = "SELECT name || ' ' || state || ' ' || finished_at FROM task WHERE id = 10";
    let outside = column(&store, outside.into()).await;
    assert_eq!(outside, format!("Conversations outside of tasks finished {}", ms(29)));

    // 34 stayed behind, and no new one is mistaken for it.
    let next = "SELECT seq FROM sqlite_sequence WHERE name = 'session'";
    assert_eq!(column(&store, next.into()).await, 34);

    let presets: store::Setting<session::Presets> = store.setting("session.presets").await.unwrap();
    let names: Vec<_> = presets.value.presets.iter().map(|preset| &*preset.name).collect();
    assert_eq!(names, ["Best", "best 2", "pi default"]);
    assert_eq!(presets.value.harness.as_deref(), Some("claude"));
    assert_eq!(presets.value.defaults.keys().collect::<Vec<_>>(), ["claude", "pi"]);
    assert_ne!(presets.value.presets[0].id, presets.value.presets[1].id);
    let limit: store::Setting<session::Preferences> =
        store.setting("session.preferences").await.unwrap();
    assert!((limit.value.turn_limit_hours - 1.5).abs() < 0.001);
    store.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn documents_and_attachments_can_still_be_read() {
    let mut old = Old::new(VERSIONS[2].1);
    a_full_life(&old);
    old.talk(20, 1, Some(11), json!({ "claude_session_id": "c-20" }));
    old.talk(21, 1, Some(11), json!({ "is_temporary": 1 }));
    let picture = [b"\x89PNG\r\n\x1a\n".as_slice(), &[7; 40]].concat();
    let encoded = base64::Engine::encode(&base64::prelude::BASE64_STANDARD, &picture);
    let paper = |seq: i64, id: &str, format: &str, content: &str, more: Value| {
        let mut row = json!({
            "revision": seq, "task_id": 11, "artefact_id": id, "current": true, "session_id": 20,
            "title": id, "folder": ["Reports"], "entry": false, "format": format, "parts": [],
            "published_at": at(seq), "bytes": content.len(), "content": content, "fingerprint": "f",
        });
        row.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        old.add("task_artefacts", row);
    };
    paper(1, "report", "markdown", "# One", json!({ "current": false, "version": 1 }));
    let part = json!([{ "id": "a", "label": "A" }]);
    paper(
        2,
        "report",
        "markdown",
        "# Two",
        json!({ "version": 2, "version_label": "second", "parts": part }),
    );
    let bundle =
        json!({ "entryPage": "start.html", "files": [{ "path": "img/a.png", "base64": encoded }] });
    paper(3, "site", "html", "<p>x</p>", json!({ "bundle": bundle }));
    paper(
        4,
        "shot",
        "image",
        &format!("data:image/png;base64,{encoded}"),
        json!({ "session_id": 21 }),
    );
    paper(5, "broken", "image", "data:image/png;base64,?", json!({}));
    let upload = old.path("data/chat-attachments/20/0b0e3f4e-0000-4000-8000-000000000001");
    fs::create_dir_all(&upload).unwrap();
    fs::write(upload.join("a.png"), &picture).unwrap();
    fs::write(upload.join(".partial"), "x").unwrap();
    fs::create_dir_all(old.path("data/chat-attachments/77/x")).unwrap();
    old.crash();
    let store = old.take_over().await.unwrap();
    let report = Report::read(&store).await.unwrap().unwrap();
    assert_eq!((report.failed.clone(), report.artefacts, report.attachments), (None, 4, 1));
    assert_eq!(report.left[1].what, "artefacts whose contents are damaged");
    assert_eq!(report.earlier_uploads(), Some(old.folder.path().join("data/chat-attachments")));

    let folder = old.folder.path().join("engine/artefacts");
    let artefacts = files::Artefacts::new(folder, store.clone(), base::Bus::new());
    let task = TaskId::from_row(11);
    let list = artefacts.list(task, None).await.unwrap().items;
    let list: Vec<_> = list.iter().map(|a| (a.id.as_str(), a.revision)).collect();
    assert_eq!(list, [("shot", 1), ("site", 1), ("report", 2)]);
    let read = async |id: &str, revision, path| {
        let artefact = artefacts.find(task, id, revision).await.unwrap();
        artefacts.contents(&artefact, path).await.unwrap()
    };
    assert_eq!(read("report", Some(1), None).await.bytes, "# One");
    assert_eq!(read("report", None, None).await.bytes, "# Two");
    assert_eq!(read("site", None, None).await.content_type, "text/html");
    assert_eq!(read("site", None, Some("img/a.png")).await.bytes, picture);
    assert_eq!(read("shot", None, None).await.content_type, "image/png");
    let copy = "engine/attachments/20/0b0e3f4e-0000-4000-8000-000000000001";
    assert_eq!(fs::read(old.path(copy).join("a.png")).unwrap(), picture);
    assert_eq!(fs::read_dir(old.path(copy)).unwrap().count(), 1);
    store.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn remote_projects_belong_to_the_release_server_only() {
    let mut old = Old::new(VERSIONS[2].1);
    old.project(1, "On the server");
    old.stop();
    let home = old.path(if cfg!(windows) { "Elevenex" } else { ".elevenex" });
    let source = home.join("desktop-remote/data");
    fs::create_dir_all(&source).unwrap();
    let db = source.join("elevenex.db");
    fs::copy(old.path("data/elevenex.db"), &db).unwrap();
    let before = fs::read(&db).unwrap();
    for (server, expected) in [("server-dev/checkout", false), ("server", true)] {
        let data = home.join(server).join("data");
        let store = Store::open(&data.join("engine.db")).await.unwrap();
        import::take_over(&store, &old.of_git(), &data).await.unwrap();
        let report = Report::read(&store).await.unwrap();
        assert_eq!(report.is_some(), expected);
        if let Some(report) = report {
            assert_eq!(report.from, source);
            assert_eq!(report.projects, 1);
            assert_eq!(column(&store, "SELECT name FROM project".into()).await, "On the server");
        }
        store.close().await;
    }
    assert_eq!(fs::read(db).unwrap(), before);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_earlier_engine_that_runs_is_left_alone() {
    let mut old = Old::new(VERSIONS[2].1);
    a_full_life(&old);
    // Idle, as it is most of the time: no transaction is open.
    let refused = old.take_over().await.err().unwrap();
    assert!(refused.has_code("earlier-engine-running"), "{refused:?}");
    old.project(9, "it still writes");
    // It ends while this one waits.
    let db = old.db.take().unwrap();
    let ends = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(1500));
        drop(db);
    });
    let store = old.take_over().await.unwrap();
    ends.join().unwrap();
    assert_eq!(Report::read(&store).await.unwrap().unwrap().projects, 3);
    store.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn it_happens_once_and_all_or_nothing() {
    let mut old = Old::new(VERSIONS[2].1);
    a_full_life(&old);
    let blocked = old.folder.path().join("engine/artefacts");
    old.add("task_artefacts", json!({
        "revision": 1, "task_id": 11, "artefact_id": "a", "current": 1, "title": "a", "folder": [],
        "entry": 0, "format": "text", "parts": [], "published_at": at(1), "bytes": 1,
        "content": "x", "fingerprint": "f",
    }));
    old.stop();
    // Everything was folded into one file. Nothing of ours stays beside it.
    let before = old.files();
    assert_eq!(before.len(), 1);
    fs::create_dir_all(blocked.parent().unwrap()).unwrap();
    fs::write(&blocked, "in the way").unwrap();
    let store = old.take_over().await.unwrap();
    let report = Report::read(&store).await.unwrap().unwrap();
    assert_eq!(report.failed.as_deref(), Some("The artefacts folder could not be created."));
    assert_eq!(column(&store, "SELECT count(*) FROM project".into()).await, 0);
    assert_eq!(report.earlier_uploads(), None);
    store.close().await;

    assert!(old.files() == before);

    fs::remove_file(&blocked).unwrap();
    let store = old.take_over().await.unwrap();
    assert_eq!(Report::read(&store).await.unwrap().unwrap().projects, 2);
    let gone = |db: &store::Transaction<'_>| Ok(db.execute("DELETE FROM project", [])?);
    store.write(gone).await.unwrap();
    store.close().await;
    // Deleted on purpose. They do not come back.
    let store = old.take_over().await.unwrap();
    assert_eq!(column(&store, "SELECT count(*) FROM project".into()).await, 0);
    store.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_that_is_no_database_does_not_stop_the_engine() {
    let mut old = Old::new(VERSIONS[2].1);
    old.stop();
    fs::write(
        old.path("data/elevenex.db"),
        "not a database, but long enough to look at".repeat(99),
    )
    .unwrap();
    let store = old.take_over().await.unwrap();
    let report = Report::read(&store).await.unwrap().unwrap();
    assert!(report.failed.is_some());
    store.close().await;
}

/// Many attachments take longer than whoever starts the engine waits, so an
/// attempt goes on where the last one was cut off. A file nobody can read is no
/// reason to leave everything else behind.
#[tokio::test(flavor = "multi_thread")]
async fn attachments_are_copied_once_and_none_holds_up_the_rest() {
    let mut old = Old::new(VERSIONS[2].1);
    a_full_life(&old);
    old.talk(20, 1, Some(11), json!({ "claude_session_id": "c-20" }));
    let upload = old.path("data/chat-attachments/20/one");
    fs::create_dir_all(&upload).unwrap();
    for name in ["copied.txt", "cut-off.txt", "locked.txt"] {
        fs::write(upload.join(name), "from before").unwrap();
    }
    let copies = old.path("engine/attachments/20/one");
    fs::create_dir_all(&copies).unwrap();
    // The first attempt got this far. A copy cannot be written a second time.
    let copied = copies.join("copied.txt");
    fs::write(&copied, "from before").unwrap();
    let mut only_read = fs::metadata(&copied).unwrap().permissions();
    only_read.set_readonly(true);
    fs::set_permissions(&copied, only_read).unwrap();
    fs::write(copies.join("cut-off.txt"), "from b").unwrap();
    let _lock = out_of_reach(&upload.join("locked.txt"));
    old.stop();

    let store = old.take_over().await.unwrap();
    let report = Report::read(&store).await.unwrap().unwrap();
    assert_eq!((report.failed, report.projects, report.attachments), (None, 2, 2));
    let left: Vec<_> = report.left.iter().map(|left| (left.what.as_str(), left.count)).collect();
    assert_eq!(left, [("attachments that could not be read", 1)]);
    assert_eq!(fs::read_to_string(copies.join("cut-off.txt")).unwrap(), "from before");
    assert_eq!(fs::read_dir(&copies).unwrap().count(), 2);
    store.close().await;
    #[expect(clippy::permissions_set_readonly_false, reason = "it is about to be deleted")]
    let writable = {
        let mut permissions = fs::metadata(&copied).unwrap().permissions();
        permissions.set_readonly(false);
        permissions
    };
    fs::set_permissions(&copied, writable).unwrap();
}

/// Nobody can read the file for as long as the result exists.
#[cfg(windows)]
fn out_of_reach(file: &std::path::Path) -> fs::File {
    use std::os::windows::fs::OpenOptionsExt;
    fs::OpenOptions::new().read(true).share_mode(0).open(file).unwrap()
}
#[cfg(unix)]
fn out_of_reach(file: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(file, fs::Permissions::from_mode(0)).unwrap();
}
