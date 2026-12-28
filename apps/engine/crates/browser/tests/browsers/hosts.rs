//! The background browser: when its program runs, and what is said when it does not.

use crate::world::{ME, OTHER, SECOND, TASK, World, beside, soon};
use base::{SessionId, TaskId, TaskResource};
use browser::{Packet, Place, Program, Source, Status};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

async fn text(viewer: &mut browser::Viewer) -> String {
    match soon(viewer.next()).await {
        Some(Packet::Text(text)) => text,
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn it_runs_only_while_it_is_needed() {
    let world = World::with(
        Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/browsers/scripted-host.cjs")),
        |options| options.limits.idle = Duration::from_millis(300),
    );
    assert_eq!(world.journal(), "", "nobody has asked for a browser");
    assert_eq!(world.browsers.running(TASK), 0);

    let outcome = soon(world.run("say hello")).await.unwrap();
    assert_eq!((outcome.place, outcome.value.as_str()), (Place::Background, Some("hello")));
    assert_eq!(world.browsers.running(TASK), 1);
    tokio::time::sleep(SECOND).await;
    assert_eq!(world.journal(), "start [4999]\n", "a browser is open");

    soon(world.run("close")).await.unwrap();
    tokio::time::sleep(SECOND).await;
    assert_eq!(world.journal(), "start [4999]\nend\n");
    assert_eq!(world.browsers.running(TASK), 0);

    // And again.
    soon(world.run("say hello")).await.unwrap();
    assert!(soon(world.browsers.close(5 * SECOND)).await);
    assert_eq!(world.journal(), "start [4999]\nend\nstart [4999]\nend\n");
    assert!(world.run("say hello").await.unwrap_err().has_code("closing"));
}

#[tokio::test]
async fn a_crash_is_told_to_everyone_and_forgotten() {
    let world = World::new();
    let mut viewer = soon(world.browsers.view(TASK)).await.unwrap();
    assert_eq!(text(&mut viewer).await, "ports ");
    let other = world.browsers.run(OTHER, "hang", 5 * SECOND);
    let (other, crash) = soon(async {
        tokio::join!(other, async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            world.run("crash").await
        })
    })
    .await;
    assert!(crash.unwrap_err().has_code("browser-crashed"));
    assert!(other.unwrap_err().has_code("browser-crashed"));
    assert_eq!(soon(viewer.next()).await, None);
    assert!(!viewer.was_taken());

    assert!(soon(world.run("garbage")).await.unwrap_err().has_code("browser-crashed"));
    assert_eq!(soon(world.run("say again")).await.unwrap().value, "again");
}

#[tokio::test]
async fn callers_that_come_at_once_share_one_host() {
    let world = World::new();
    let sessions: Vec<SessionId> = (10..18).map(SessionId::from_row).collect();
    world.known.sessions.lock().extend(sessions.iter().map(|session| (*session, TASK)));
    let mut calls = tokio::task::JoinSet::new();
    for session in sessions {
        let browsers = world.browsers.clone();
        calls.spawn(async move { browsers.run(session, "say hi", 5 * SECOND).await });
    }
    for outcome in soon(calls.join_all()).await {
        assert_eq!(outcome.unwrap().value, "hi");
    }
    assert_eq!(world.journal(), "start [4999]\n");
}

#[tokio::test]
async fn whoever_stops_waiting_stops_the_code() {
    let world = World::new();
    soon(world.run("say first")).await.unwrap();
    {
        let running = world.run("hang");
        tokio::pin!(running);
        assert!(tokio::time::timeout(SECOND / 4, &mut running).await.is_err());
        let second = world.run("say second").await.unwrap_err();
        assert!(second.has_code("browser-busy"), "{second:?}");
    }
    let heard = soon(world.run("heard")).await.unwrap().value.to_string();
    assert!(heard.contains("cancel"), "{heard}");
}

#[tokio::test]
async fn code_that_never_ends_is_given_up() {
    let world = World::with(
        Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/browsers/scripted-host.cjs")),
        |options| options.limits.grace = Duration::from_millis(100),
    );
    let stuck = soon(world.browsers.run(ME, "hang", SECOND / 4)).await.unwrap_err();
    assert!(stuck.has_code("browser-stuck"), "{stuck:?}");
}

#[tokio::test]
async fn the_reason_reaches_the_agent() {
    let world = World::new();
    let error = soon(world.run("refuse")).await.unwrap_err();
    assert!(error.has_code("browser-unavailable"));
    assert_eq!(error.message(), "Chromium is missing.");

    let none = World::with(None, |_| {});
    assert!(none.run("say hi").await.unwrap_err().has_code("no-browser"));
    let gone = World::with(Some("no/such/main.cjs".into()), |_| {});
    assert!(gone.run("say hi").await.unwrap_err().has_code("no-browser"));
    let script = |options: &mut browser::Options, node: Option<PathBuf>| {
        let script =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/browsers/scripted-host.cjs");
        options.program =
            Some(Program { script, node, ffmpeg: None, source: None, runtime: None, helper: None });
    };
    let empty = World::with(None, |options| {
        script(options, None);
        options.environments = proc::Environments::fixed(proc::Environment::default());
    });
    assert!(soon(empty.run("say hi")).await.unwrap_err().has_code("no-browser"));
}

/// Serves one file to everybody who asks.
async fn serve(file: Vec<u8>) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/packed.tar.zst", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let mut asked = [0; 4096];
            let _ = stream.read(&mut asked).await;
            let head = format!(
                "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                file.len()
            );
            let _ = stream.write_all(head.as_bytes()).await;
            let _ = stream.write_all(&file).await;
        }
    });
    url
}

/// Pack these files as they are published, and say what they are.
async fn publish(folder: &Path, files: &[&str]) -> Source {
    let mut tar = std::process::Command::new("tar");
    let packed = tar.args(["-chf", "packed.tar"]).args(files).current_dir(folder).status();
    assert!(packed.unwrap().success());
    // Not the engine's own functions: whoever publishes has others.
    let pack = "const fs = require('fs'), packed = require('zlib').zstdCompressSync(fs.readFileSync('packed.tar')); \
        fs.writeFileSync('packed.tar.zst', packed); require('crypto').createHash('sha256').update(packed).digest('hex')";
    let mut node = std::process::Command::new("node");
    let sum = node.args(["-p", pack]).current_dir(folder).output().unwrap();
    let digest = String::from_utf8(sum.stdout).unwrap().trim().to_owned();
    assert_eq!(digest.len(), 64, "{}", String::from_utf8_lossy(&sum.stderr));
    let url = serve(std::fs::read(folder.join("packed.tar.zst")).unwrap()).await;
    Source { url, digest }
}

/// A machine with nothing. Windows and macOS have a `curl` of their own.
fn bare() -> proc::Environment {
    let kept = ["SystemRoot", "TEMP"]
        .iter()
        .filter_map(|name| Some((std::ffi::OsString::from(name), std::env::var_os(name)?)));
    let path = if cfg!(windows) {
        PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32").into_os_string()
    } else if cfg!(target_os = "macos") {
        "/usr/bin".into()
    } else {
        "/nothing".into()
    };
    proc::Environment::from_vars(kept.chain([("PATH".into(), path)]))
}

#[tokio::test]
async fn a_machine_with_nothing_gets_all_of_it_once() {
    let folder = testkit::folder().unwrap();
    std::fs::copy(beside("tests/browsers/scripted-host.cjs"), folder.path().join("main.cjs"))
        .unwrap();
    let host = publish(folder.path(), &["main.cjs"]).await;
    // What is published is this machine's own Node.js here.
    let node = std::process::Command::new("node").args(["-p", "process.execPath"]).output();
    let node = String::from_utf8(node.unwrap().stdout).unwrap();
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    std::fs::copy(node.trim(), folder.path().join(name)).unwrap();
    let runtime = publish(folder.path(), &[name]).await;

    let (place, data) = (folder.path().join("engine/browser-host"), folder.path().join("browser"));
    std::fs::create_dir_all(place.parent().unwrap()).unwrap();
    let with = |source: Source, runtime: Source| {
        World::with(Some(place.join("main.cjs")), |options| {
            options.environments = proc::Environments::fixed(bare());
            options.data.clone_from(&data);
            let program = options.program.as_mut().unwrap();
            (program.source, program.runtime) = (Some(source), Some(runtime));
        })
    };
    let false_one = |source: &Source| Source { digest: "0".repeat(64), ..source.clone() };
    let gone = |source: &Source| Source { url: "http://127.0.0.1:9/".into(), ..source.clone() };

    let error = soon(with(false_one(&host), runtime.clone()).run("say hi")).await.unwrap_err();
    assert!(
        error.has_code("no-browser") && error.message().contains("something else"),
        "{error:?}"
    );
    let left = std::fs::read_dir(place.parent().unwrap()).unwrap().count();
    assert_eq!(left, 0, "nothing of it stays");
    let error = soon(with(host.clone(), gone(&runtime)).run("say hi")).await.unwrap_err();
    assert!(error.has_code("no-browser") && error.message().contains("127.0.0.1:9"), "{error:?}");

    let world = with(host.clone(), runtime.clone());
    assert_eq!(soon(world.run("say hello")).await.unwrap().value.as_str(), Some("hello"));
    assert!(place.join("main.cjs").is_file() && !place.join("packed").exists());
    // The next engine brings another host, and what that runs on is there.
    std::fs::remove_dir_all(&place).unwrap();
    let next = with(host, gone(&runtime));
    assert_eq!(soon(next.run("say again")).await.unwrap().value.as_str(), Some("again"));
}

/// `cargo test -p browser -- --ignored published`, after `browser-runtime.json` changed.
#[tokio::test]
#[ignore = "downloads 60 MB"]
async fn what_is_published_runs_here() {
    let world = World::with(Some(beside("tests/browsers/scripted-host.cjs")), |options| {
        options.environments = proc::Environments::fixed(bare());
        options.program.as_mut().unwrap().runtime = browser::runtime::published();
    });
    let outcome = tokio::time::timeout(300 * SECOND, world.run("say hello")).await.unwrap();
    assert_eq!(outcome.unwrap().value.as_str(), Some("hello"));
}

#[tokio::test]
async fn closing_a_task_closes_its_browser_and_keeps_it_closed() {
    let world = World::new();
    let mut viewer = soon(world.browsers.view(TASK)).await.unwrap();
    text(&mut viewer).await;
    world.known.sessions.lock().insert(SessionId::from_row(3), TaskId::from_row(8));
    let other = world.browsers.run(SessionId::from_row(3), "say x", 5 * SECOND);
    soon(other).await.unwrap();

    soon(world.browsers.stop(TASK)).await.unwrap();
    assert_eq!(world.browsers.running(TASK), 0);
    assert_eq!(world.browsers.running(TaskId::from_row(8)), 1);
    assert_eq!(soon(viewer.next()).await, None);
    assert!(world.journal().ends_with("close 7\n"));
    // The task may not say so yet.
    assert!(world.run("say hi").await.unwrap_err().has_code("browser-closed"));
    assert!(world.browsers.view(TASK).await.err().unwrap().has_code("browser-closed"));
    assert!(world.browsers.desk(TASK, "d".into()).await.err().unwrap().has_code("browser-closed"));

    world.browsers.resume(TASK);
    assert_eq!(soon(world.run("say back")).await.unwrap().value, "back");

    // Without a host there is nothing to stop.
    soon(World::new().browsers.stop(TASK)).await.unwrap();
}

#[tokio::test]
async fn viewers_get_what_they_take() {
    let world = World::new();
    world.serve(&[3000]);
    let mut first = soon(world.browsers.view(TASK)).await.unwrap();
    assert_eq!(text(&mut first).await, "ports 3000");
    first.say("héllo").await.unwrap();
    assert_eq!(text(&mut first).await, "echo héllo");
    world.serve(&[3000, 5173]);
    assert_eq!(text(&mut first).await, "ports 3000,5173");
    assert!(world.browsers.is_watched(TASK));

    // What has not arrived is known to the other side.
    first.say("flood 3").await.unwrap();
    for index in 0..3u8 {
        let Some(Packet::Binary(bytes)) = soon(first.next()).await else { panic!("no picture") };
        assert_eq!((bytes.len(), bytes[0]), (1 << 20, index));
    }
    first.say("drained").await.unwrap();
    let sent = "ports 3000".len() + "echo héllo".len() + "ports 3000,5173".len() + (2 << 20);
    assert_eq!(text(&mut first).await, format!("drained {sent}"));

    let mut second = soon(world.browsers.view(TASK)).await.unwrap();
    assert_eq!(soon(first.next()).await, None);
    assert!(first.was_taken());
    drop(first);
    assert_eq!(text(&mut second).await, "ports 3000,5173");
    assert!(!second.was_taken() && world.browsers.is_watched(TASK));
    second.say("end").await.unwrap();
    assert_eq!(soon(second.next()).await, None);

    // One that takes nothing at all is let go.
    let mut stuck = soon(world.browsers.view(TASK)).await.unwrap();
    stuck.say("flood 20").await.unwrap();
    soon(async {
        while world.browsers.is_watched(TASK) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    while soon(stuck.next()).await.is_some() {}
    assert_eq!(soon(world.run("say fine")).await.unwrap().value, "fine");
}

#[tokio::test]
async fn the_host_asks_about_conversations_and_reports_answers() {
    let world = World::new();
    world.known.sessions.lock().insert(SessionId::from_row(3), TaskId::from_row(8));
    for (session, may) in [(2, true), (3, false), (4, false)] {
        let outcome = soon(world.run(&format!("may {session}"))).await.unwrap();
        assert_eq!(outcome.value, may, "{session}");
    }
    let outcome = soon(world.run("request r1")).await.unwrap();
    assert_eq!(outcome.requests[0].status, Status::Pending);
    let asked = soon(world.browsers.wait(ME, "r1", 10 * SECOND)).await.unwrap();
    assert_eq!(asked.request.status, Status::Completed);
    let stranger = world.browsers.wait(OTHER, "r1", SECOND).await;
    assert!(stranger.unwrap_err().has_code("no-request"));
}

#[tokio::test]
async fn profiles_of_deleted_tasks_are_deleted() {
    let world = World::new();
    world.browsers.collect().await.unwrap();
    let tasks = world.folder.path().join("browser/tasks");
    for task in ["7", "8", "9"] {
        std::fs::create_dir_all(tasks.join(task).join("profile")).unwrap();
    }
    world.known.closed.lock().push(TaskId::from_row(8));
    world.known.missing.lock().push(TaskId::from_row(9));
    world.browsers.collect().await.unwrap();
    let left = |task: &str| tasks.join(task).exists();
    assert_eq!((left("7"), left("8"), left("9")), (true, true, false), "8 can be reopened");
}

#[tokio::test]
async fn a_desktop_hears_when_a_task_is_over() {
    let world = World::new();
    assert!(!world.browsers.until_closed(TASK, SECOND / 10).await.unwrap());
    let (over, ()) = soon(async {
        tokio::join!(world.browsers.until_closed(TASK, 10 * SECOND), async {
            tokio::time::sleep(SECOND / 10).await;
            world.close_task();
        })
    })
    .await;
    assert!(over.unwrap());
    assert!(world.browsers.until_closed(TASK, SECOND).await.unwrap());
}
