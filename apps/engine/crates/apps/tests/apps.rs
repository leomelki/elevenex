//! Runs with a helper that only pretends: `helper.mjs`.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use apps::{
    Apps, Asking, HEADER, Later, Launch, Options, Packet, Problem, Program, Row, State, System,
    What, World,
};
use base::{Bus, Error, Life, Result, SessionId, TaskId, TaskResource, Topic};
use proc::{Environment, Environments};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use store::Store;
use tempfile::TempDir;

struct Checkout(PathBuf);
impl World for Checkout {
    fn checkout(&self, task: TaskId) -> Later<'_, Result<PathBuf>> {
        let known = task.get() < 9;
        Box::pin(async move {
            known.then(|| self.0.clone()).ok_or_else(|| Error::not_found("There is no such task."))
        })
    }
}

struct Bench {
    apps: Apps,
    store: Store,
    bus: Bus,
    life: Life,
    folder: TempDir,
}

const TASK: TaskId = TaskId::from_row(1);
const ME: SessionId = SessionId::from_row(1);
const SOON: Duration = Duration::from_secs(20);

async fn node() -> PathBuf {
    Environment::current().find("node").await.expect("these tests need Node.js")
}

async fn open(store: &Store, folder: &Path, helper: bool) -> (Apps, Bus, Life) {
    let (bus, life) = (Bus::new(), Life::new());
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/helper.mjs");
    let program = Program {
        system: System::Windows,
        helper: node().await,
        before: vec![script.into()],
        ffmpeg: None,
    };
    let options = Options {
        store: store.clone(),
        bus: bus.clone(),
        life: life.clone(),
        environments: Environments::fixed(Environment::current()),
        world: Arc::new(Checkout(folder.join("checkout"))),
        data: folder.join("apps"),
        program: helper.then_some(program),
    };
    (Apps::open(options).await.unwrap(), bus, life)
}

async fn bench() -> Bench {
    let folder = testkit::folder().unwrap();
    std::fs::create_dir(folder.path().join("checkout")).unwrap();
    let store = Store::open(&folder.path().join("engine.db")).await.unwrap();
    store
        .write(|db| {
            // Rows of other crates, as far as the foreign keys need them.
            db.execute_batch(
                "INSERT INTO project (name, created_at, updated_at) VALUES ('p', 0, 0);
                 INSERT INTO repo (project_id, name, path, common_dir, created_at) VALUES (1, 'r', '/r', '/r', 0);
                 INSERT INTO task (repo_id, name, branch, state, setup, position, created_at, updated_at)
                 VALUES (1, 't', 'b', 'ready', '{}', 1, 0, 0);
                 INSERT INTO session (task_id, harness, created_at, updated_at) VALUES (1, 'x', 0, 0);",
            )?;
            Ok(())
        })
        .await
        .unwrap();
    let (apps, bus, life) = open(&store, folder.path(), true).await;
    Bench { apps, store, bus, life, folder }
}

fn asking(act: &str, ask: bool) -> Asking {
    Asking {
        task: TASK,
        session: ME,
        request: act.into(),
        launch: Launch {
            name: act.into(),
            what: What::Program(vec!["node".into(), act.into()]),
            folder: None,
            display: None,
        },
        ask,
    }
}

impl Bench {
    async fn start(&self, act: &str) -> Row {
        self.apps.start(asking(act, false)).await.unwrap()
    }
    async fn until(&self, id: &str, enough: impl Fn(&Row) -> bool + Send + Copy) -> Row {
        let row = self.apps.wait(TASK, id, SOON, enough).await.unwrap();
        assert!(enough(&row), "{row:?}");
        row
    }
    async fn running(&self, act: &str) -> Row {
        let row = self.start(act).await;
        self.until(&row.id, |row| row.state == State::Running && row.window == Some(true)).await
    }
    async fn printed(&self, id: &str, words: &str) -> String {
        let mut cursor = 0;
        let reading = async {
            loop {
                let text = self.apps.output(TASK, id, Some(0), 1 << 20).await.unwrap();
                if text.text.contains(words) {
                    return text.text;
                }
                self.apps.until_printed(TASK, id, std::mem::replace(&mut cursor, text.next)).await;
            }
        };
        tokio::time::timeout(SOON, reading).await.unwrap_or_else(|_| panic!("no {words}"))
    }
}

#[tokio::test]
async fn an_app_runs_until_it_is_stopped() {
    let bench = bench().await;
    let mut changes = bench.bus.subscribe();
    let row = bench.running("stay").await;
    assert_eq!(changes.next().await.unwrap().topic, Topic::Apps(TASK));
    assert_eq!(bench.apps.running(TASK), 1);
    let scratch = bench.folder.path().join("apps").join(&row.id);
    assert!(scratch.is_dir());
    bench.printed(&row.id, &format!("run {}", row.id)).await;

    let stopped = bench.apps.stop(TASK, &row.id).await.unwrap();
    assert_eq!((stopped.state, stopped.exit_code), (State::Stopped, None));
    assert_eq!(bench.apps.running(TASK), 0);
    assert!(!scratch.exists(), "its private folder went with it");
    // Now from the record.
    assert_eq!(bench.apps.get(TASK, &row.id).await.unwrap().state, State::Stopped);
    let tail = bench.apps.output(TASK, &row.id, None, 1000).await.unwrap();
    assert_eq!(tail.text, format!("run {}\n", row.id));
    assert_eq!(bench.apps.stop(TASK, &row.id).await.unwrap().state, State::Stopped);
    assert!(bench.apps.view(TASK, &row.id).is_err());
}

#[tokio::test]
async fn says_how_it_ended() {
    let bench = bench().await;
    for (act, state, code, detail) in [
        ("exit:3", State::Exited, Some(3), None),
        ("exit:-1073741819", State::Exited, Some(-1_073_741_819), None),
        ("broken", State::Failed, None, Some("It is broken.")),
        (
            "crash",
            State::Failed,
            None,
            Some("The app's helper stopped unexpectedly, and the app with it."),
        ),
    ] {
        let row = bench.start(act).await;
        let row = bench.until(&row.id, |row| row.state.has_ended()).await;
        assert_eq!((row.state, row.exit_code, row.detail.as_deref()), (state, code, detail));
        let again = bench.apps.get(TASK, &row.id).await.unwrap();
        assert_eq!(row, again, "{act}");
    }
    let mut missing = asking("missing", false);
    missing.launch.what = What::Program(vec!["no-such-program".into()]);
    let row = bench.apps.start(missing).await.unwrap();
    let row = bench.until(&row.id, |row| row.state.has_ended()).await;
    assert_eq!(row.detail.unwrap(), "no-such-program is not installed or not on the PATH.");
}

#[tokio::test]
async fn a_repeated_request_starts_nothing() {
    let bench = bench().await;
    let (one, two) = tokio::join!(bench.start("stay"), bench.start("stay"));
    assert_eq!(one.id, two.id);
    let mut other = asking("stay", false);
    other.launch.folder = Some("app".into());
    assert!(bench.apps.start(other).await.unwrap_err().has_code("request-reused"));
    bench.apps.stop(TASK, &one.id).await.unwrap();
    let after = bench.start("stay").await;
    assert_eq!((after.id, after.state), (one.id.clone(), State::Stopped));

    let again = bench.apps.again(TASK, &one.id).await.unwrap();
    assert_ne!(again.id, one.id);
    assert!(bench.apps.again(TASK, &again.id).await.unwrap_err().has_code("still-running"));
    assert_eq!(bench.apps.list(TASK).await.unwrap().len(), 2);
}

#[tokio::test]
async fn the_person_decides_first() {
    let bench = bench().await;
    let row = bench.apps.start(asking("stay", true)).await.unwrap();
    assert_eq!((row.state, bench.apps.running(TASK)), (State::Asking, 0));
    assert_eq!(row.command, ["node", "stay"]);
    assert!(bench.apps.allow(TaskId::from_row(2), &row.id).is_err(), "another task's");
    // Two clicks, one app.
    let decisions = [bench.apps.allow(TASK, &row.id), bench.apps.allow(TASK, &row.id)];
    assert_eq!(decisions.iter().filter(|decision| decision.is_ok()).count(), 1);
    bench.until(&row.id, |row| row.state == State::Running).await;
    assert!(bench.apps.decline(TASK, &row.id).await.is_err());

    let row = bench.apps.start(asking("exit:0", true)).await.unwrap();
    bench.apps.decline(TASK, &row.id).await.unwrap();
    assert_eq!(bench.apps.get(TASK, &row.id).await.unwrap().state, State::Declined);
    assert!(bench.apps.allow(TASK, &row.id).is_err());
}

#[tokio::test]
async fn waits_until_the_machine_is_ready() {
    let bench = bench().await;
    let row = bench.start("blocked").await;
    let row = bench.until(&row.id, |row| row.problem.is_some()).await;
    assert_eq!((row.state, row.problem), (State::Asking, Some(Problem::WindowsSession)));
    bench.apps.allow(TASK, &row.id).unwrap();
    let row = bench.until(&row.id, |row| row.state == State::Running).await;
    assert_eq!(row.problem, None);

    let (apps, ..) = open(&bench.store, &bench.folder.path().join("none"), false).await;
    let row = apps.start(asking("other", false)).await.unwrap();
    let row = apps.wait(TASK, &row.id, SOON, |row| row.problem.is_some()).await.unwrap();
    assert_eq!((row.state, row.problem), (State::Asking, Some(Problem::MissingHelper)));
}

#[tokio::test]
async fn tells_the_truth_after_a_restart() {
    let bench = bench().await;
    let running = bench.running("stay").await;
    let waiting = bench.apps.start(asking("exit:0", true)).await.unwrap();
    // As if the engine had been killed: nobody records an end.
    let (apps, _, _life) = open(&bench.store, bench.folder.path(), true).await;
    assert_eq!(apps.get(TASK, &running.id).await.unwrap().state, State::Lost);
    assert_eq!(apps.running(TASK), 0);
    let row = apps.get(TASK, &waiting.id).await.unwrap();
    assert_eq!(row.state, State::Asking);
    apps.allow(TASK, &row.id).unwrap();
    let row = apps.wait(TASK, &row.id, SOON, |_| false).await.unwrap();
    assert_eq!((row.state, row.exit_code), (State::Exited, Some(0)));
}

#[tokio::test]
async fn a_closed_task_has_no_apps() {
    let bench = bench().await;
    let running = bench.running("stay").await;
    let waiting = bench.apps.start(asking("later", true)).await.unwrap();
    TaskResource::stop(&bench.apps, TASK).await.unwrap();
    for id in [&running.id, &waiting.id] {
        assert_eq!(bench.apps.get(TASK, id).await.unwrap().state, State::Stopped);
    }
    assert!(bench.apps.start(asking("new", false)).await.unwrap_err().has_code("task-closed"));
    assert!(bench.apps.again(TASK, &running.id).await.is_err());
    bench.apps.resume(TASK);
    let row = bench.apps.again(TASK, &running.id).await.unwrap();
    bench.until(&row.id, |row| row.state == State::Running).await;

    // The engine closes.
    bench.life.token().cancel();
    assert!(bench.apps.close(SOON).await);
    assert_eq!(bench.apps.get(TASK, &row.id).await.unwrap().state, State::Stopped);
    assert!(bench.life.close(SOON).await);
}

#[tokio::test]
async fn only_so_many_at_once() {
    let bench = bench().await;
    for n in 0..4 {
        bench.start(&format!("stay{n}")).await;
    }
    let full = bench.apps.start(asking("more", false)).await.unwrap_err();
    assert!(full.has_code("too-many-apps"));
    let waiting = bench.apps.start(asking("more", true)).await.unwrap();
    assert!(bench.apps.allow(TASK, &waiting.id).unwrap_err().has_code("too-many-apps"));
    assert_eq!(bench.apps.get(TASK, &waiting.id).await.unwrap().state, State::Asking);
}

/// Number, scene and whether it stands alone.
fn header(packet: &[u8]) -> (u32, u32, bool) {
    let number = |at: usize| u32::from_be_bytes(packet[at..at + 4].try_into().unwrap());
    assert_eq!(packet[8..12], [2, 128, 1, 224], "640 x 480");
    (number(0), number(4), packet[12] == 1)
}

async fn next(viewer: &mut apps::Viewer) -> Packet {
    let next = tokio::time::timeout(SOON, viewer.next()).await;
    next.expect("something comes").expect("the app runs")
}
async fn picture(viewer: &mut apps::Viewer) -> (u32, u32, bool) {
    loop {
        if let Packet::Picture(bytes) = next(viewer).await {
            assert_eq!(bytes.len(), HEADER + 4);
            return header(&bytes);
        }
    }
}
async fn words(viewer: &mut apps::Viewer) -> String {
    loop {
        if let Packet::Text(text) = next(viewer).await {
            return text;
        }
    }
}

#[tokio::test]
async fn shows_no_more_than_is_looked_at() {
    let bench = bench().await;
    let row = bench.running("stay").await;
    let mut viewer = bench.apps.view(TASK, &row.id).unwrap();
    assert_eq!(words(&mut viewer).await, r#"{"sight":"starting"}"#);
    assert_eq!(picture(&mut viewer).await, (1, 1, true));
    assert_eq!(picture(&mut viewer).await, (2, 1, false));
    assert_eq!(picture(&mut viewer).await, (3, 1, false));
    // The helper waits for whoever looks.
    let silent = tokio::time::timeout(Duration::from_millis(300), picture(&mut viewer)).await;
    assert!(silent.is_err());
    viewer.say(r#"{"seen":2}"#).unwrap();
    assert_eq!(picture(&mut viewer).await.0, 4);
    assert_eq!(picture(&mut viewer).await.0, 5);

    // Another one starts with a picture of its own. The first one is not asked to.
    let mut other = bench.apps.view(TASK, &row.id).unwrap();
    assert_eq!(words(&mut other).await, r#"{"sight":"live"}"#);
    viewer.say(r#"{"seen":5}"#).unwrap();
    let (first, _, whole) = picture(&mut other).await;
    assert!(whole && first > 5);
    drop(viewer);
    // Now it alone sets the pace.
    let mut last = first;
    for _ in 0..20 {
        other.say(&format!(r#"{{"seen":{last}}}"#)).unwrap();
        last = picture(&mut other).await.0;
    }
    assert_eq!(bench.apps.picture(TASK, &row.id).await.unwrap()[..], *b"a png");
    bench.apps.stop(TASK, &row.id).await.unwrap();
    while other.next().await.is_some() {}
}

#[tokio::test]
async fn whoever_is_slow_misses_pictures_and_catches_up() {
    let bench = bench().await;
    let row = bench.running("eager").await;
    let mut viewer = bench.apps.view(TASK, &row.id).unwrap();
    let mut expected = 1;
    // It says nothing, so nothing comes after the eighth.
    while let Ok((number, ..)) =
        tokio::time::timeout(Duration::from_millis(500), picture(&mut viewer)).await
    {
        assert_eq!(number, expected);
        expected += 1;
    }
    assert_eq!(expected, 9);
}

#[tokio::test]
async fn passes_on_what_people_do() {
    let bench = bench().await;
    let row = bench.running("stay").await;
    let mut viewer = bench.apps.view(TASK, &row.id).unwrap();
    let act = |scene: u32, input: &str| format!(r#"{{"scene":{scene},"input":{input}}}"#);
    let down = r#"{"kind":"down","x":20,"y":30,"button":0}"#;
    viewer.say(&act(1, down)).unwrap();
    assert_eq!(words(&mut viewer).await, r#"{"sight":"starting"}"#);
    assert_eq!(words(&mut viewer).await, r#"{"refused":"unavailable"}"#, "nothing was shown yet");
    let (_, scene, _) = picture(&mut viewer).await;
    viewer.say(&act(scene, down)).unwrap();
    viewer.say(&act(scene, r#"{"kind":"text","text":"é"}"#)).unwrap();
    let printed = bench.printed(&row.id, "text 1 00e9").await;
    assert!(printed.contains("down 1 20 30 0\n"), "{printed}");
    assert!(!printed.contains("release"));

    // Somebody else takes over: nothing stays pressed.
    let mut other = bench.apps.view(TASK, &row.id).unwrap();
    viewer.say(r#"{"seen":3}"#).unwrap();
    picture(&mut other).await;
    other.say(&act(scene, r#"{"kind":"key","code":"Tab","down":true}"#)).unwrap();
    let printed = bench.printed(&row.id, "key 1 Tab 1").await;
    assert!(printed.ends_with("release\nkey 1 Tab 1\n"), "{printed}");

    other.say(&act(scene, r#"{"kind":"down","x":7,"y":1,"button":0}"#)).unwrap();
    while words(&mut other).await != r#"{"refused":"foreground"}"# {}
    other.say(&act(scene + 1, down)).unwrap();
    assert_eq!(words(&mut other).await, r#"{"refused":"unavailable"}"#, "for another window");
    other.say(&act(scene + 1, r#"{"kind":"up","x":7,"y":1,"button":0}"#)).unwrap();
    for bad in ["{}", "watch", r#"{"scene":1,"input":{"kind":"still"}}"#, r#"{"seen":-1}"#] {
        assert!(other.say(bad).is_err(), "{bad}");
    }
    drop(other);
    bench.printed(&row.id, "key 1 Tab 1\ndown 1 7 1 0\nup 0 7 1 0\nrelease\n").await;

    viewer.say(&act(scene, r#"{"kind":"down","x":666,"y":1,"button":0}"#)).unwrap();
    while words(&mut viewer).await != r#"{"sight":"waiting"}"# {}
}

#[tokio::test]
async fn says_whether_there_is_a_window() {
    let bench = bench().await;
    let row = bench.start("hidden").await;
    let row = bench.until(&row.id, |row| row.state == State::Running).await;
    assert_eq!((row.window, row.is_up()), (Some(false), false));
    let none = bench.apps.picture(TASK, &row.id).await.unwrap_err();
    assert!(none.has_code("no-window"));
    assert!(bench.running("stay").await.is_up());
}
