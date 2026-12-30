//! Real processes, using whichever shell every host has.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use proc::{Environment, Environments, Lines, Output, Spec, StderrTail, run, run_with_input};
use std::{sync::Arc, time::Duration};

const LIMIT: usize = 1024 * 1024;
const SOON: Duration = Duration::from_secs(20);

fn shell(windows: &str, unix: &str) -> Spec {
    let environment = Arc::new(Environment::current());
    let cwd = std::env::temp_dir();
    if cfg!(windows) {
        Spec::new("powershell.exe", cwd, environment).args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            windows,
        ])
    } else {
        Spec::new("/bin/sh", cwd, environment).args(["-c", unix])
    }
}

#[tokio::test]
async fn collects_output_and_the_exit_code() {
    let spec = shell(
        "[Console]::Error.Write('bad'); [Console]::Out.Write('good'); exit 3",
        "printf good; printf bad >&2; exit 3",
    );
    let Output { exit, stdout, stderr } = run(&spec, LIMIT, SOON).await.unwrap();
    assert_eq!(
        (exit.code, stdout.as_slice(), stderr.as_str()),
        (Some(3), b"good".as_slice(), "bad")
    );
}

#[tokio::test]
async fn too_much_output_is_an_error_not_a_cut() {
    let spec = shell("'x' * 5000", "head -c 5000 /dev/zero");
    assert!(run(&spec, 1000, SOON).await.unwrap_err().has_code("output-too-large"));
}

#[tokio::test]
async fn passes_input_and_variables() {
    let spec = shell(
        "[Console]::In.ReadToEnd().Trim() + $env:EXTRA",
        "printf '%s%s' \"$(cat)\" \"$EXTRA\"",
    )
    .env("EXTRA", "!");
    let output = run_with_input(&spec, b"hello".to_vec(), LIMIT, SOON).await.unwrap();
    assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "hello!");
}

#[tokio::test]
async fn explains_what_is_missing() {
    let environment = Environments::fixed(Environment::current()).login().await;
    let missing = Spec::new("no-such-program-here", std::env::temp_dir(), environment.clone());
    assert!(missing.spawn().err().unwrap().has_code("missing-program"));
    let nowhere = Spec::new("git", std::env::temp_dir().join("no-such-folder-here"), environment);
    assert!(nowhere.spawn().err().unwrap().has_code("missing-directory"));
}

/// The process starts a grandchild, prints its id, and both run "forever".
fn family() -> Spec {
    shell(
        "$p = Start-Process -PassThru -NoNewWindow powershell -ArgumentList '-NoProfile','-Command','Start-Sleep 120'; \
         [Console]::Out.WriteLine($p.Id); Start-Sleep 120",
        "sleep 120 & echo $!; wait",
    )
}

async fn alive(pid: &str) -> bool {
    let check = shell(
        &format!("if (Get-Process -Id {pid} -ErrorAction SilentlyContinue) {{ 'yes' }}"),
        &format!("kill -0 {pid} 2>/dev/null && echo yes"),
    );
    let output = run(&check, LIMIT, SOON).await.unwrap();
    String::from_utf8_lossy(&output.stdout).trim() == "yes"
}

async fn gone(pid: &str) -> bool {
    for _ in 0..20 {
        if !alive(pid).await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}

#[tokio::test]
async fn dropping_a_child_ends_its_descendants() {
    let mut child = family().spawn().unwrap();
    let tail = StderrTail::default();
    tokio::spawn(tail.drain(child.stderr.take().unwrap()));
    let mut lines = Lines::new(child.stdout.take().unwrap(), LIMIT);
    let line = tokio::time::timeout(SOON, lines.next()).await.unwrap().unwrap();
    let pid = String::from_utf8(line.expect("the grandchild id").to_vec()).unwrap();
    assert!(alive(&pid).await);
    drop(child);
    assert!(gone(&pid).await, "the grandchild survived");
}

#[tokio::test]
async fn a_deadline_ends_the_process() {
    let started = std::time::Instant::now();
    let error = run(&family(), LIMIT, Duration::from_secs(3)).await.unwrap_err();
    assert!(error.has_code("command-timeout"));
    assert!(started.elapsed() < Duration::from_secs(10));
}
