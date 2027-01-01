use super::world::{World, new_task};
use crate::{NewStart, Recovery, Retry, StartState, State, Task, TaskStart};
use base::{RepoId, SessionId, TaskId};

const TEXT: &str = "Fix the login\nand test it";

fn message(digest: &str) -> NewStart {
    NewStart { digest: digest.into(), text: TEXT.into(), files: "[]".into(), agent: "{}".into() }
}

impl World {
    async fn accept(&self, repo: RepoId, request: &str) -> Task {
        let new = crate::NewTask { request_id: request.into(), ..new_task(repo, "Fix the login") };
        self.work.accept_start(new, message("one")).await.unwrap()
    }
    /// The conversation that the message is for.
    async fn attach(&self, task: TaskId) -> SessionId {
        let made = self.store.write(move |db| {
            db.execute(
                "INSERT INTO session (task_id, harness, created_at, updated_at) VALUES (?1, 'x', 0, 0)",
                [task.get()],
            )?;
            Ok(SessionId::from_row(db.last_insert_rowid()))
        });
        let session = made.await.unwrap();
        self.work.attach_start(task, session).await.unwrap();
        session
    }
    async fn held(&self, task: TaskId) -> Option<TaskStart> {
        self.work.task(task).await.unwrap().start
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_is_held_from_its_request_to_its_delivery() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let task = world.accept(repo, "r-1").await;
    let shown = serde_json::to_value(&task).unwrap();
    let held = serde_json::json!({ "requestId": "r-1", "text": TEXT, "state": "waiting" });
    assert_eq!(shown["start"], held);
    // Nothing is prepared before the conversation exists.
    world.work.begin(task.id);
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert_eq!(world.work.task(task.id).await.unwrap().state, State::Preparing);
    let known = world.work.started("r-1", "one").await.unwrap().unwrap();
    assert_eq!((known.task, known.session, known.repo), (task.id, None, repo));
    assert!(world.work.started("r-1", "two").await.unwrap_err().has_code("request-reused"));
    assert!(world.work.started("r-2", "one").await.unwrap().is_none());

    let session = world.attach(task.id).await;
    let ready = world.ready(task.id).await;
    assert_eq!(ready.start.unwrap().state, StartState::Waiting);
    assert_eq!(world.count("SELECT count(*) FROM session").await, 1);
    let held = world.work.held_start(task.id).await.unwrap().unwrap();
    assert!(held.ready && !held.failed && held.session == Some(session) && held.attempt == 1);

    // The first request of a try counts, and another try has another one.
    let handed = async |text: &str| world.work.hand_over_start(task.id, text.into()).await.unwrap();
    assert_eq!(handed("a").await.as_deref(), Some("a"));
    assert_eq!(handed("b").await.as_deref(), Some("a"));
    world.work.fail_start(task.id, "No agent.").await.unwrap();
    let failed = world.held(task.id).await.unwrap();
    assert_eq!((failed.state, failed.message.as_deref()), (StartState::Failed, Some("No agent.")));
    assert_eq!(handed("c").await, None, "nobody hands over a failed one");
    world.work.retry_task(task.id, Retry::default()).await.unwrap();
    assert_eq!(world.held(task.id).await.unwrap().state, StartState::Waiting);
    assert_eq!(handed("c").await.as_deref(), Some("c"));
    assert_eq!(world.work.held_start(task.id).await.unwrap().unwrap().attempt, 2);

    world.work.finish_start(task.id).await.unwrap();
    let over = serde_json::to_value(world.work.task(task.id).await.unwrap()).unwrap();
    assert!(over.get("start").is_none());
    assert_eq!(world.work.started("r-1", "one").await.unwrap().unwrap().session, Some(session));
    assert_eq!(world.count("SELECT length(text) FROM start").await, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_workspace_keeps_the_message_and_closing_drops_it() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let task = world.accept(repo, "r-1").await;
    let away = world.path("away");
    std::fs::rename(&root, &away).unwrap();
    world.attach(task.id).await;
    world.failed(task.id).await;
    let held = world.held(task.id).await.unwrap();
    assert_eq!((held.state, held.text.as_str()), (StartState::Failed, TEXT));
    assert!(held.message.unwrap().contains("no longer exists"));
    std::fs::rename(&away, &root).unwrap();
    world.work.retry_task(task.id, Retry::default()).await.unwrap();
    assert_eq!(world.ready(task.id).await.start.unwrap().state, StartState::Waiting);

    assert!(world.finish(task.id).await.start.is_none());
    assert!(world.work.held_starts().await.unwrap().is_empty());
    world.work.reopen_task(task.id).await.unwrap();
    assert!(world.ready(task.id).await.start.is_none(), "opening it again sends nothing");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_survives_a_crash_wherever_it_is() {
    let mut world = World::new().await;
    let (repo, _) = world.repo().await;
    let task = world.accept(repo, "r-1").await.id;
    world.restart().await;
    assert_eq!(world.work.held_starts().await.unwrap(), [task]);
    let held = world.work.held_start(task).await.unwrap().unwrap();
    assert!(held.session.is_none() && held.text == TEXT);
    world.stop_at("reserved");
    world.attach(task).await;
    world.reached().await;
    world.restart().await;
    world.ready(task).await;
    world.work.hand_over_start(task, "exactly this".into()).await.unwrap();
    world.restart().await;
    let held = world.work.held_start(task).await.unwrap().unwrap();
    assert_eq!(held.handover.as_deref(), Some("exactly this"));
}

/// Git that answers slowly is a remote that does.
fn slow_remote(world: &World, seconds: u32) {
    let config = world.path("gitconfig");
    let pack = format!("sleep {seconds}; git-upload-pack");
    let more = format!("[remote \"origin\"]\n\tuploadpack = {pack:?}\n");
    std::fs::write(&config, std::fs::read_to_string(&config).unwrap() + &more).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_start_does_not_wait_for_the_remote_but_keeps_up_with_it() {
    let world = World::new().await;
    let (repo, root, seed) = world.cloned().await;
    let known = world.git(&root, &["rev-parse", "HEAD"]);
    let newer = world.commit(&seed, "newer.txt");
    world.git(&seed, &["push", "--quiet", "origin", "main"]);
    let begin = async |request: &str| {
        let task = world.accept(repo, request).await.id;
        world.attach(task).await;
        world.ready(task).await;
        let (head, facts) = (world.root(task).await, world.work.task_facts(task).await.unwrap());
        let head = world.git(&head, &["rev-parse", "HEAD"]);
        assert_eq!(facts.start_commit.unwrap().to_string(), head);
        head
    };
    // Long enough without asking the remote that the checkout waits a moment.
    let log = root.join(".git/logs/refs/remotes/origin/main");
    let old = std::time::SystemTime::now() - std::time::Duration::from_secs(9 * 3600);
    let _ = std::fs::remove_file(&log);
    if let Ok(file) = std::fs::File::options().append(true).open(root.join(".git/FETCH_HEAD")) {
        file.set_modified(old).unwrap();
    }
    assert_eq!(begin("r-1").await, newer);

    let latest = world.commit(&seed, "latest.txt");
    world.git(&seed, &["push", "--quiet", "origin", "main"]);
    world.git(&root, &["update-ref", "refs/remotes/origin/main", &known]);
    slow_remote(&world, 20);
    let mut world = world;
    world.restart().await;
    let began = std::time::Instant::now();
    std::fs::write(root.join(".git/FETCH_HEAD"), "").unwrap();
    let task = world.accept(repo, "r-2").await.id;
    world.attach(task).await;
    world.ready(task).await;
    let head = world.git(&world.root(task).await, &["rev-parse", "HEAD"]);
    assert_eq!(head, known, "it began from what was here, not from {latest}");
    assert!(began.elapsed().as_secs() < 15, "{:?}", began.elapsed());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_repository_with_an_unusual_branch_works_too() {
    let world = World::new().await;
    let root = world.folder("odd");
    world.git(&root, &["branch", "--move", "main", "production"]);
    let repo = world.link("odd", &root).await;
    let new = crate::NewTask { request_id: "r-1".into(), ..new_task(repo, "Main") };
    let task = world.work.accept_start(new, message("one")).await.unwrap().id;
    world.attach(task).await;
    let ready = world.ready(task).await;
    assert_eq!(ready.branch_name, "main-2", "never a branch that looks shared");
    assert!(world.work.private_branch(task, "main-2").await.unwrap());
    let retry = Retry { recovery: Some(Recovery::ExceedWorktreeLimit), start: None };
    assert!(world.work.retry_task(task, retry).await.unwrap_err().has_code("task-changed"));
}
