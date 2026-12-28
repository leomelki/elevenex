//! A real app with the real helper. Needs a desktop that is not locked, and for
//! some seconds shows a small window there:
//! From the repository root in PowerShell, build the helper and run the test:
//! ```powershell
//! $env:ELEVENEX_APP_HOST = node --input-type=module -e "import { buildAppHost } from './scripts/app-host.mjs'; console.log(await buildAppHost(process.cwd()))"
//! cargo test --manifest-path apps/engine/Cargo.toml -p apps --test windows -- --ignored
//! ```
#![cfg(windows)]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use apps::{
    Apps, Asking, HEADER, Later, Launch, Options, Packet, Program, Row, State, Viewer, What, World,
};
use base::{Bus, Life, Result, SessionId, TaskId, TaskResource};
use proc::{Environment, Environments};
use std::{path::PathBuf, sync::Arc, time::Duration};
use store::Store;

const TASK: TaskId = TaskId::from_row(1);
const SOON: Duration = Duration::from_secs(30);

struct Here(PathBuf);
impl World for Here {
    fn checkout(&self, _: TaskId) -> Later<'_, Result<PathBuf>> {
        Box::pin(async { Ok(self.0.clone()) })
    }
}

async fn printed(apps: &Apps, id: &str, words: &str) -> String {
    let waiting = async {
        let mut cursor = 0;
        loop {
            let output = apps.output(TASK, id, Some(0), 1 << 20).await.unwrap();
            if output.text.contains(words) || apps.get(TASK, id).await.unwrap().state.has_ended() {
                return output.text;
            }
            apps.until_printed(TASK, id, std::mem::replace(&mut cursor, output.next)).await;
        }
    };
    let text = tokio::time::timeout(SOON, waiting).await.unwrap_or_else(|_| panic!("no {words}"));
    assert!(text.contains(words), "{words} is not in: {text}");
    text
}
async fn running(process: &str) -> bool {
    let filter = format!("PID eq {process}");
    let out = tokio::process::Command::new("tasklist").args(["/NH", "/FI", &filter]).output();
    String::from_utf8_lossy(&out.await.unwrap().stdout).contains(process)
}

/// Looks like the desktop does: says what it has seen, remembers the last scene.
struct Eyes {
    viewer: Viewer,
    scene: u32,
    size: (u16, u16),
}
impl Eyes {
    async fn next(&mut self) -> (u32, bool) {
        loop {
            let packet = tokio::time::timeout(SOON, self.viewer.next()).await.unwrap().unwrap();
            let Packet::Picture(bytes) = packet else { continue };
            let number = |at: usize| u32::from_be_bytes(bytes[at..at + 4].try_into().unwrap());
            let side = |at: usize| u16::from_be_bytes([bytes[at], bytes[at + 1]]);
            self.viewer.say(&format!(r#"{{"seen":{}}}"#, number(0))).unwrap();
            (self.scene, self.size) = (number(4), (side(8), side(10)));
            assert_eq!(bytes[HEADER..HEADER + 3], [0, 0, 0], "Annex B");
            return (number(0), bytes[12] == 1);
        }
    }
    /// Until nothing moves for a moment.
    async fn settle(&mut self) {
        while tokio::time::timeout(Duration::from_millis(400), self.next()).await.is_ok() {}
    }
    fn act(&self, input: &str) {
        self.viewer.say(&format!(r#"{{"scene":{},"input":{{{input}}}}}"#, self.scene)).unwrap();
    }
    async fn click(&self, (x, y): (u16, u16)) {
        for (kind, button) in [("move", ""), ("down", r#","button":0"#), ("up", r#","button":0"#)] {
            self.act(&format!(r#""kind":"{kind}","x":{x},"y":{y}{button}"#));
            // A person takes that long, and what opens meanwhile is there already.
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
    }
    fn key(&self, code: &str, letter: Option<char>, down: bool) {
        let letter = letter.map(|c| format!(r#","letter":"{c}""#)).unwrap_or_default();
        self.act(&format!(r#""kind":"key","code":"{code}","down":{down}{letter}"#));
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "opens a window"]
async fn a_real_app_is_seen_used_and_ended() {
    let folder = testkit::folder().unwrap();
    let store = Store::open(&folder.path().join("engine.db")).await.unwrap();
    store
        .write(|db| {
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
    let helper = std::env::var_os("ELEVENEX_APP_HOST").expect("the folder of app-host.exe");
    let life = Life::new();
    let apps = Apps::open(Options {
        store,
        bus: Bus::new(),
        life: life.clone(),
        environments: Environments::fixed(Environment::current()),
        world: Arc::new(Here(concat!(env!("CARGO_MANIFEST_DIR"), "/tests").into())),
        data: folder.path().join("apps"),
        program: Program::installed(helper.as_ref(), None),
    })
    .await
    .unwrap();
    let start = |request: &str| {
        let words =
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "window.ps1"];
        apps.start(Asking {
            task: TASK,
            session: SessionId::from_row(1),
            request: request.into(),
            launch: Launch {
                name: "Window".into(),
                what: What::Program(words.map(str::to_owned).to_vec()),
                folder: None,
                display: None,
            },
            ask: false,
        })
    };
    let ready = |row: Row| {
        let apps = apps.clone();
        async move {
            let row = apps.wait(TASK, &row.id, SOON, Row::is_up).await.unwrap();
            assert_eq!((row.state, row.window), (State::Running, Some(true)), "{row:?}");
            row
        }
    };

    let row = ready(start("one").await.unwrap()).await;
    let up = printed(&apps, &row.id, "up ").await;
    let words: Vec<_> =
        up.lines().find(|line| line.starts_with("up")).unwrap().split(' ').collect();
    let (app, child) = (words[1].to_owned(), words[2].to_owned());
    assert!(running(&app).await && running(&child).await);

    let viewer = apps.view(TASK, &row.id).unwrap();
    let mut eyes = Eyes { viewer, scene: 0, size: (0, 0) };
    assert_eq!(eyes.next().await, (1, true));
    eyes.settle().await;
    let (width, height) = eyes.size;
    // The window is 400 wide, whatever the screen makes of that. Its frame is the
    // same at both sides, and the rest of the height is the title.
    let scale = f64::from(width) / 402.0;
    let title = f64::from(height) - 301.0 * scale;
    let place = |x: f64, y: f64| ((x * scale) as u16, (title + y * scale) as u16);

    eyes.click(place(100.0, 30.0)).await;
    eyes.act(r#""kind":"text","text":"héllo""#);
    printed(&apps, &row.id, "text 5").await;
    eyes.key("ControlLeft", None, true);
    eyes.key("KeyQ", Some('a'), true);
    eyes.key("KeyQ", Some('a'), false);
    eyes.key("ControlLeft", None, false);
    printed(&apps, &row.id, "key A, Control").await;
    eyes.settle().await;
    eyes.click(place(50.0, 72.0)).await;
    printed(&apps, &row.id, "pressed").await;

    // The list is a window of its own, in the same picture.
    eyes.settle().await;
    let before = eyes.scene;
    eyes.click(place(60.0, 110.0)).await;
    while eyes.scene == before {
        eyes.next().await;
    }
    eyes.settle().await;
    eyes.click(place(40.0, 142.0)).await;
    printed(&apps, &row.id, "chose ").await;

    eyes.settle().await;
    eyes.click(place(150.0, 72.0)).await;
    printed(&apps, &row.id, "grown").await;
    while eyes.size.0 <= width {
        eyes.next().await;
    }
    let png = apps.picture(TASK, &row.id).await.unwrap();
    assert_eq!(png[..8], *b"\x89PNG\r\n\x1a\n");
    if let Some(folder) = std::env::var_os("ELEVENEX_TEST_PICTURES") {
        std::fs::write(PathBuf::from(folder).join("app.png"), &png).unwrap();
    }

    let stopped = apps.stop(TASK, &row.id).await.unwrap();
    assert_eq!(stopped.state, State::Stopped);
    printed(&apps, &row.id, "closing").await;
    assert!(!running(&app).await && !running(&child).await);
    while eyes.viewer.next().await.is_some() {}

    // Somebody ends the helper: nothing of the app stays.
    let row = ready(start("two").await.unwrap()).await;
    let up = printed(&apps, &row.id, "up ").await;
    let mut words = up.trim().rsplit(' ');
    let (child, app) = (words.next().unwrap().to_owned(), words.next().unwrap());
    let end = format!(
        "Stop-Process -Force -Id (Get-CimInstance Win32_Process -Filter 'ProcessId = {app}').ParentProcessId"
    );
    let ended =
        tokio::process::Command::new("powershell").args(["-NoProfile", "-c", &end]).output();
    assert!(ended.await.unwrap().status.success());
    let row = apps.wait(TASK, &row.id, SOON, |_| false).await.unwrap();
    assert_eq!(row.state, State::Failed, "{row:?}");
    assert!(!running(&child).await);

    // Its process tree is gone when the task is, even if nobody asked it to end.
    let row = ready(start("three").await.unwrap()).await;
    let up = printed(&apps, &row.id, "up ").await;
    let child = up.trim().rsplit(' ').next().unwrap().to_owned();
    TaskResource::stop(&apps, TASK).await.unwrap();
    assert!(!running(&child).await);
    assert!(life.close(SOON).await);
}
