//! What agents do with terminals.

use super::*;
use std::str::FromStr;

/// The same for PowerShell and for `/bin/sh`.
fn line(windows: &str, unix: &str) -> Program {
    Program::Line(if cfg!(windows) { windows } else { unix }.into())
}
fn since(page: &Page) -> Look {
    Look::Since(Some(Position::from_str(page.next.as_deref().unwrap()).unwrap()))
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_runs_to_its_end_and_is_remembered() {
    let desk = Desk::new().await;
    let program = line("Write-Output 'héllo 日'; cmd /c exit 3", "echo 'héllo 日'; pwd; exit 3");
    let handle = desk.run(program).await;
    let page = desk.read(&handle, Look::Since(None), Until::End).await;
    assert_eq!((page.run.state, page.run.exit_code), (RunState::Exited, Some(3)));
    assert!(page.text.starts_with("héllo 日") && !page.more && !page.archived, "{page:#?}");
    // The tab is closed, and the engine starts anew.
    desk.terminals.release(actor(), &handle).await.unwrap();
    assert!(desk.terminals.list(task()).await.terminals.is_empty());
    let later = desk.restarted().await;
    for terminals in [&desk.terminals, &later] {
        let request =
            ReadRequest { look: Look::Tail, until: Until::End, within: LONG, limit: 8000 };
        let page = terminals.read(actor(), &handle, request).await.unwrap();
        assert!(page.archived && page.text.starts_with("héllo 日"), "{page:#?}");
        assert_eq!((page.run.state, page.run.exit_code), (RunState::Exited, Some(3)));
        assert_eq!(terminals.stop_run(actor(), &handle).await.unwrap().state, RunState::Exited);
    }
    // Nobody else learns about it.
    let other = Actor { session: SessionId::from_row(2), ..actor() };
    let refused = desk.terminals.stop_run(other, &handle).await.unwrap_err();
    assert!(refused.has_code("unknown-terminal"));
    desk.close().await;
}

/// The end of the output is often the part that matters, and the console of
/// Windows still has it when the program is long gone.
#[tokio::test(flavor = "multi_thread")]
async fn nothing_is_lost_when_a_program_prints_and_leaves() {
    let desk = Desk::new().await;
    for _ in 0..5 {
        let handle = desk.run(helper::program("burst")).await;
        let first = desk.read(&handle, Look::Since(None), Until::End).await;
        assert_eq!((first.run.state, first.run.exit_code), (RunState::Exited, Some(7)));
        let last = format!("line {}", helper::BURST - 1);
        assert!(first.more && first.tail.as_ref().unwrap().contains(&last), "{first:#?}");
        // Page by page, everything is there once.
        let mut page = first;
        let mut text = page.text.clone();
        while page.more {
            page = desk.read(&handle, since(&page), Until::Now).await;
            assert!(page.text.len() <= 8000 && !page.gap);
            text.push_str(&page.text);
        }
        let numbers: Vec<usize> = text
            .lines()
            .filter_map(|line| line.strip_prefix("line ")?.split(' ').next()?.parse().ok())
            .collect();
        assert_eq!(numbers, (0..helper::BURST).collect::<Vec<_>>());
    }
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_program_asks_and_is_answered() {
    let desk = Desk::new().await;
    let program = line(
        "$n = Read-Host 'your name'; Write-Output \"hi $n.\"; Start-Sleep 0.2; exit 0",
        "printf 'your name: '; read n; echo \"hi $n.\"; sleep 0.2",
    );
    let handle = desk.run(program).await;
    let quiet = Until::Quiet(Duration::from_millis(800));
    let asked = desk.read(&handle, Look::Since(None), quiet).await;
    assert!(asked.text.ends_with("your name:") && asked.waiting_for_input, "{asked:#?}");
    let write = |id: &str, text: &str| desk.terminals.write(actor(), &handle, id, text.as_bytes());
    let position = write("answer", "Ada\r").unwrap();
    // The reply was lost, so it says the same again. That must not type twice.
    assert_eq!(write("answer", "Ada\r").unwrap(), position);
    assert!(write("answer", "Bob\r").unwrap_err().has_code("request-reused"));
    // First comes the echo of the answer.
    let page = desk.read(&handle, Look::Since(Some(position)), Until::Output).await;
    assert!(page.text.contains("Ada"), "{page:#?}");
    let end = desk.read(&handle, Look::Tail, Until::End).await;
    assert_eq!(end.run.exit_code, Some(0));
    assert!(end.text.contains("hi Ada.") && end.text.matches("Ada").count() == 2, "{end:#?}");
    assert!(write("late", "x").unwrap_err().has_code("terminal-ended"));
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_shell_is_done_as_soon_as_its_prompt_is_back() {
    let desk = Desk::new().await;
    let handle = desk.run(Program::Shell).await;
    let until = Until::Quiet(Duration::from_secs(10));
    let started = Instant::now();
    let mut page = desk.read(&handle, Look::Since(None), until).await;
    while !page.text.trim_end().ends_with(['>', '$', '#']) {
        page = desk.read(&handle, since(&page), until).await;
    }
    let position = desk.terminals.write(actor(), &handle, "1", b"echo $(1+1)a; git nonsense\r");
    let look = Look::Since(Some(position.unwrap()));
    let page = desk.read(&handle, look, until).await;
    assert!(started.elapsed() < Duration::from_secs(9), "it waited for silence");
    let last = page.last_command.as_ref().unwrap();
    assert_eq!(last.command.as_deref(), Some("echo $(1+1)a; git nonsense"));
    assert!(last.exit_code.is_some_and(|code| code != 0), "{page:#?}");
    assert!(page.text.contains("nonsense") && !page.waiting_for_input);
    // The prompt in between is not the end of what was typed ahead.
    let ahead = desk.terminals.write(actor(), &handle, "2", b"sleep 1\recho $(2+2)b\r");
    let page = desk.read(&handle, Look::Since(Some(ahead.unwrap())), until).await;
    assert!(page.last_command.unwrap().command.unwrap().starts_with("echo"), "{}", page.text);
    let screen = desk.read(&handle, Look::Screen, Until::Now).await.screen.unwrap();
    assert!(screen.text.contains("$(2+2)b") && !screen.alternate);
    assert_eq!((screen.cols, screen.rows), (120, 30));
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn waiting_ends_in_time_and_giving_up_stops_nothing() {
    let desk = Desk::new().await;
    let handle = desk.run(helper::program("family")).await;
    let port = desk.port_of(desk.id_of(&handle).await).await;
    let look = since(&desk.look(&handle).await);
    for until in [Until::Output, Until::End, Until::Quiet(Duration::from_millis(10))] {
        let started = Instant::now();
        let within = Duration::from_millis(150);
        let request = ReadRequest { look, until, within, limit: 100 };
        let page = desk.terminals.read(actor(), &handle, request).await.unwrap();
        assert!((within..within * 4).contains(&started.elapsed()), "{until:?}");
        assert_eq!((page.run.state, page.text.as_str()), (RunState::Running, ""), "{until:?}");
    }
    let read = desk.read(&handle, look, Until::End);
    assert!(tokio::time::timeout(Duration::from_millis(50), read).await.is_err());
    assert!(!desk.is_free(port));
    // Giving up on stopping does not leave it half stopped.
    give_up_on(desk.terminals.stop_run(actor(), &handle)).await;
    let page = desk.read(&handle, Look::Tail, Until::End).await;
    assert_eq!((page.run.state, page.run.exit_code), (RunState::Stopped, None));
    assert!(desk.is_free(port), "the server outlived its terminal");
    assert_eq!(desk.terminals.stop_run(actor(), &handle).await.unwrap().state, RunState::Stopped);
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_same_request_runs_once() {
    let desk = Desk::new().await;
    let program = line("Add-Content ran x; Write-Output done", "echo x >> ran; echo done");
    let request = RunRequest { request_id: "one".into(), ..runs(program) };
    let root = desk.root();
    let run = || desk.terminals.run(actor(), &root, request.clone());
    // One caller gives up before it hears anything.
    give_up_on(run()).await;
    let (a, b, c) = tokio::join!(run(), run(), run());
    let handle = a.unwrap();
    assert_eq!((&handle, &handle), (&b.unwrap(), &c.unwrap()));
    desk.read(&handle, Look::Tail, Until::End).await;
    assert_eq!(run().await.unwrap(), handle);
    let found = desk.terminals.run_by_request(actor(), "one").await.unwrap().unwrap();
    assert_eq!((found.handle.as_str(), found.state), (handle.as_str(), RunState::Exited));
    desk.terminals.release(actor(), &handle).await.unwrap();
    assert_eq!(run().await.unwrap(), handle);
    assert_eq!(std::fs::read_to_string(root.join("ran")).unwrap().matches('x').count(), 1);
    let other = RunRequest { program: Program::Shell, ..request.clone() };
    let refused = desk.terminals.run(actor(), &root, other).await.unwrap_err();
    assert!(refused.has_code("request-reused"));
    assert!(desk.terminals.run_by_request(actor(), "two").await.unwrap().is_none());
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn what_cannot_start_says_why_every_time() {
    let desk = Desk::new().await;
    let program = Program::Vector(vec!["no-such-program".into(), "-v".into()]);
    let request = RunRequest { request_id: "x".into(), ..runs(program) };
    for _ in 0..2 {
        let run = desk.terminals.run(actor(), &desk.root(), request.clone()).await;
        let page = desk.look(&run.unwrap()).await;
        assert_eq!(page.run.state, RunState::Failed);
        assert!(page.run.detail.unwrap().contains("no-such-program is not installed"));
    }
    // Requests that make no sense are not runs.
    for (cwd, code) in [("..", "outside-checkout"), ("sub dir/../..", "outside-checkout")] {
        let request = RunRequest { cwd: Some(cwd.into()), ..runs(Program::Shell) };
        let refused = desk.terminals.run(actor(), &desk.root(), request).await.unwrap_err();
        assert!(refused.has_code(code), "{refused:?}");
    }
    let request = RunRequest { cwd: Some("gone".into()), ..runs(Program::Shell) };
    assert!(desk.terminals.run(actor(), &desk.root(), request).await.is_err());
    assert!(
        desk.terminals.run(actor(), &desk.root(), runs(Program::Line(" ".into()))).await.is_err()
    );
    assert_eq!(desk.terminals.runs(actor(), None, 100).await.unwrap().len(), 1);
    let request = RunRequest { cwd: Some("sub dir".into()), ..runs(line("(pwd).Path", "pwd")) };
    let handle = desk.terminals.run(actor(), &desk.root(), request).await.unwrap();
    let page = desk.read(&handle, Look::Tail, Until::End).await;
    assert!(page.text.ends_with("sub dir"), "{page:#?}");
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_person_decides_first() {
    let desk = Desk::new().await;
    let ask = |file: &str| {
        let program = line(&format!("Set-Content {file} x"), &format!("echo x > {file}"));
        RunRequest { ask: true, ..runs(program) }
    };
    let root = desk.root();
    let mut handles = Vec::new();
    for file in ["allowed", "declined", "stopped"] {
        handles.push(desk.terminals.run(actor(), &root, ask(file)).await.unwrap());
    }
    let rows = desk.terminals.list(task()).await.terminals;
    assert!(rows[0].agent.as_ref().unwrap().proposal.as_ref().unwrap().contains("allowed"));
    assert_eq!(desk.look(&handles[0]).await.run.state, RunState::Asking);
    let early = desk.terminals.write(actor(), &handles[0], "1", b"x").unwrap_err();
    assert!(early.has_code("not-started"));
    let decide =
        |at: usize, allow| desk.terminals.decide(task(), rows[at].id, &rows[at].generation, allow);
    decide(0, true).await.unwrap();
    assert!(decide(0, false).await.unwrap_err().has_code("already-decided"));
    let page = desk.read(&handles[0], Look::Tail, Until::End).await;
    assert_eq!(page.run.state, RunState::Exited);
    decide(1, false).await.unwrap();
    let page = desk.look(&handles[1]).await;
    assert_eq!((page.run.state, page.archived), (RunState::Declined, true));
    let stopped = desk.terminals.stop_run(actor(), &handles[2]).await.unwrap();
    assert_eq!(stopped.state, RunState::Stopped);
    assert!(decide(2, true).await.unwrap_err().has_code("already-decided"));
    assert!(root.join("allowed").exists());
    assert!(!root.join("declined").exists() && !root.join("stopped").exists());
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_keyboard_changes_hands() {
    let desk = Desk::new().await;
    let handle = desk.run(helper::program("echo")).await;
    let quiet = Until::Quiet(Duration::from_millis(200));
    let page = desk.read(&handle, Look::Since(None), quiet).await;
    let id = page.run.terminal_id.unwrap();
    let mut window = Window::on(&desk, id).await;
    let generation = window.row().generation.clone();
    assert!(!window.writable && window.row().agent.is_some());
    window.type_text("a");
    window.until("a refusal", |window| window.refused == ["agent-typing"]).await;
    // An agent that waits for output learns at once that it is not its turn.
    let request = ReadRequest { look: since(&page), until: Until::Output, within: LONG, limit: 99 };
    let started = Instant::now();
    let (read, ()) = tokio::join!(desk.terminals.read(actor(), &handle, request), async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        desk.terminals.take_keyboard(task(), id, &generation).unwrap();
    });
    let held = read.unwrap();
    assert!(held.run.held && held.text.is_empty() && started.elapsed() < LONG / 4);
    let write = |id: &str, text: &str| desk.terminals.write(actor(), &handle, id, text.as_bytes());
    assert!(write("1", "x\r").unwrap_err().has_code("person-typing"));
    assert!(desk.terminals.stop_run(actor(), &handle).await.unwrap_err().has_code("person-typing"));
    window.until("the keyboard", |window| window.writable).await;
    window.type_text("secret\r");
    // Until the secret has scrolled out of sight.
    for _ in 0..12 {
        window.type_text("\r\r\r");
    }
    window.until("the echo", |window| window.text().matches("<10>").count() == 37).await;
    for look in [Look::Since(None), Look::Tail, Look::Screen] {
        let page = desk.read(&handle, look, Until::Now).await;
        assert!(page.run.held && page.text.is_empty() && page.screen.is_none());
    }
    // Waiting for its turn works too.
    let (read, ()) = tokio::join!(desk.terminals.read(actor(), &handle, request), async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        desk.terminals.hand_back(task(), id, &generation).unwrap();
    });
    assert!(!read.unwrap().run.held);
    window.until("losing the keyboard", |window| !window.writable).await;
    let position = write("2", "mine\r").unwrap();
    let page = desk.read(&handle, Look::Since(Some(position)), quiet).await;
    assert!(page.text.contains("mine"), "{page:#?}");
    for look in [Look::Since(None), Look::Since(Some(Position::default())), Look::Tail] {
        let page = desk.read(&handle, look, Until::Now).await;
        assert!(page.text.contains("mine") && !page.text.contains("secret"), "{page:#?}");
    }
    desk.terminals.stop_run(actor(), &handle).await.unwrap();
    desk.terminals.release(actor(), &handle).await.unwrap();
    assert!(!desk.look(&handle).await.text.contains("secret"));
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_person_shares_a_terminal_and_takes_it_back() {
    let desk = Desk::new().await;
    let create = Create { profile: git_bash(), ..Create::default() };
    let (row, mut window) = at_prompt(&desk, create).await;
    window.type_text("echo before; seq 60; echo visible\r");
    window.until("the output", |window| window.text().matches("visible").count() == 2).await;
    window.until("the prompt", |window| window.prompt.is_some()).await;
    let share = |typing| {
        desk.terminals.share(task(), row.id, &row.generation, actor().session, typing).unwrap()
    };
    let watching = share(false);
    let page = desk.look(&watching).await;
    assert!(page.run.shared && !page.run.held, "{page:#?}");
    assert!(page.text.contains("visible") && !page.text.contains("before"), "{page:#?}");
    assert!(!page.run.command.as_deref().is_some_and(|text| text.contains("before")));
    assert!(page.last_command.is_none(), "the command itself had scrolled off screen");
    let write = |handle: &str| desk.terminals.write(actor(), handle, "1", b"echo agent\r");
    assert!(write(&watching).unwrap_err().has_code("person-typing"));
    window.type_text("echo person\r");
    let quiet = Until::Quiet(Duration::from_millis(500));
    let page = desk.read(&watching, since(&page), quiet).await;
    assert!(page.text.contains("person"));
    // The handle for typing replaces the one for watching.
    let request = ReadRequest { look: Look::Tail, until: Until::End, within: LONG, limit: 100 };
    let replaced = async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        share(true)
    };
    let waiting = desk.terminals.read(actor(), &watching, request);
    let (read, typing) =
        tokio::time::timeout(Duration::from_secs(2), async { tokio::join!(waiting, replaced) })
            .await
            .unwrap();
    assert!(read.unwrap_err().has_code("unknown-terminal"));
    let unknown = desk.terminals.write(actor(), &watching, "1", b"x").unwrap_err();
    assert!(unknown.has_code("unknown-terminal"));
    let position = write(&typing).unwrap();
    let until = Until::Quiet(Duration::from_secs(5));
    let page = desk.read(&typing, Look::Since(Some(position)), until).await;
    assert!(page.text.contains("agent"), "{page:#?}");
    let rows = desk.terminals.runs(actor(), None, 10).await.unwrap();
    assert_eq!((rows.len(), rows[0].handle.as_str()), (1, typing.as_str()));
    // It is still the person's.
    assert!(desk.terminals.stop_run(actor(), &typing).await.unwrap_err().has_code("not-yours"));
    assert!(desk.terminals.release(actor(), &typing).await.unwrap_err().has_code("not-yours"));
    // Taking it back ends even a read that is waiting.
    let request = ReadRequest { look: Look::Tail, until: Until::End, within: LONG, limit: 100 };
    let (read, ()) = tokio::join!(desk.terminals.read(actor(), &typing, request), async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        desk.terminals.unshare(task(), row.id, &row.generation).unwrap();
    });
    assert!(read.unwrap_err().has_code("unknown-terminal"));
    window.until("the keyboard", |window| window.writable && window.row().agent.is_none()).await;
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_engine_that_died_leaves_runs_without_an_end() {
    let desk = Desk::new().await;
    let running = RunRequest { request_id: "running".into(), ..runs(helper::program("listen")) };
    let root = desk.root();
    let handle = desk.terminals.run(actor(), &root, running.clone()).await.unwrap();
    let asking = RunRequest { ask: true, ..runs(Program::Shell) };
    let asking = desk.terminals.run(actor(), &root, asking).await.unwrap();
    let after = desk.restarted().await;
    let look = ReadRequest { look: Look::Tail, until: Until::End, within: LONG, limit: 100 };
    let page = after.read(actor(), &handle, look).await.unwrap();
    assert_eq!((page.run.state, page.run.exit_code), (RunState::Lost, None));
    assert!(page.archived && page.run.terminal_id.is_none());
    // It never started, so nothing about it is unknown.
    assert_eq!(after.read(actor(), &asking, look).await.unwrap().run.state, RunState::Stopped);
    // Asking for it again does not run it again.
    assert_eq!(after.run(actor(), &root, running).await.unwrap(), handle);
    assert!(after.list(task()).await.terminals.is_empty());
    let rows = after.runs(actor(), None, 1).await.unwrap();
    let last = (rows[0].created_at.unwrap(), rows[0].handle.clone());
    let more = after.runs(actor(), Some(last), 10).await.unwrap();
    assert_eq!((rows.len(), more.len()), (1, 1));
    assert_ne!(rows[0].handle, more[0].handle);
    after.shutdown().await;
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn finished_runs_make_room_unless_someone_looked() {
    let desk = Desk::new().await;
    let quick = || Program::Vector(vec!["git".into(), "--version".into()]);
    let mut handles = Vec::new();
    for _ in 0..PER_TASK {
        handles.push(desk.run(quick()).await);
    }
    for handle in &handles {
        desk.read(handle, Look::Tail, Until::End).await;
    }
    let seen = desk.id_of(&handles[0]).await;
    drop(Window::on(&desk, seen).await);
    let next = desk.run(quick()).await;
    assert!(!desk.look(&handles[0]).await.archived && !desk.look(&next).await.archived);
    let oldest = desk.look(&handles[1]).await;
    assert!(oldest.archived && oldest.text.starts_with("git version"), "{oldest:#?}");
    // A person's new terminal closes nothing.
    let refused = desk.terminals.create(task(), &desk.root(), Create::default()).await;
    assert!(refused.unwrap_err().has_code("too-many-terminals"));
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_starts_or_stays_when_the_engine_closes() {
    let desk = Desk::new().await;
    let root = desk.root();
    let running = desk.run(helper::program("family")).await;
    let port = desk.port_of(desk.id_of(&running).await).await;
    let starting = (0..6).map(|n| {
        let request = RunRequest { ask: n % 3 == 0, ..runs(helper::program("listen")) };
        let (terminals, root) = (desk.terminals.clone(), root.clone());
        tokio::spawn(async move { terminals.run(actor(), &root, request).await })
    });
    let starting: Vec<_> = starting.collect();
    // Somewhere on the way.
    tokio::time::sleep(Duration::from_millis(15)).await;
    soon("the end", desk.terminals.shutdown()).await;
    for start in starting {
        if let Err(error) = start.await.unwrap() {
            assert!(error.has_code("closing"), "{error:?}");
        }
    }
    assert!(desk.is_free(port));
    let refused = desk.terminals.run(actor(), &root, runs(Program::Shell)).await.unwrap_err();
    assert!(refused.has_code("closing"));
    // How all of them ended is on record.
    let open = desk.store.read(|db| {
        let sql = "SELECT count(*) FROM terminal_run WHERE ended_at IS NULL";
        Ok(db.query_row(sql, [], |row| row.get::<_, i64>(0))?)
    });
    assert_eq!(open.await.unwrap(), 0);
    desk.close().await;
}
