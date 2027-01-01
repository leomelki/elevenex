//! What a person does with terminals.

use super::*;
use std::sync::{Arc, Weak};

#[tokio::test(flavor = "multi_thread")]
async fn a_shell_echoes_runs_commands_and_reports_them() {
    let desk = Desk::new().await;
    let mut shells = vec![None];
    shells.extend(git_bash().map(Some));
    for profile in shells {
        let what = format!("{profile:?}");
        let (row, mut window) = at_prompt(&desk, Create { profile, ..Create::default() }).await;
        assert!(row.alive && window.writable, "{what}");
        assert_eq!(window.row().integration, Integration::Active);
        let started = Instant::now();
        window.type_text("echo he");
        window.until_text("echo he").await;
        eprintln!("{what}: echo after {:?}", started.elapsed());
        window.type_text("llo-é日 \r");
        window.until("the output", |window| window.text().matches("hello-é日").count() == 2).await;
        assert_eq!(window.accepted, 2);
        window.type_text("cd 'sub dir'\r");
        window
            .until("the directory", |window| {
                window.row().current_cwd.as_ref().is_some_and(|cwd| cwd.ends_with("sub dir"))
            })
            .await;
        window.type_text("git no-such-command\r");
        window.until("the failure", |window| window.row().status == Status::Failed).await;
        window.until("the prompt", |window| window.row().can_rerun).await;
        let commands = desk.terminals.commands(task(), row.id, &row.generation, 0).unwrap();
        let texts: Vec<_> =
            commands.commands.iter().map(|command| command.command.as_deref().unwrap()).collect();
        assert_eq!(texts, ["echo hello-é日", "cd 'sub dir'", "git no-such-command"], "{what}");
        assert!(commands.commands[0].cwd.as_ref().unwrap().ends_with("work"));
        assert_eq!(commands.commands[0].exit_code, Some(0));
        assert_ne!(commands.commands[2].exit_code, Some(0));
        desk.terminals.rerun(task(), row.id, &row.generation).await.unwrap();
        window
            .until("it again", |window| window.text().matches("not a git command").count() == 2)
            .await;
        window.type_text("exit 7\r");
        window.until("the end", |window| !window.row().alive).await;
        assert_eq!(
            (window.row().exit_code, window.row().status),
            (Some(7), Status::Failed),
            "{what}"
        );
        desk.terminals.close(task(), row.id).await.unwrap();
        let end = tokio::time::timeout(LONG, async {
            while window.viewer.next().await != Frame::Closed {}
        });
        end.await.unwrap();
        assert!(desk.terminals.attach(task(), row.id, None, 0).is_err());
    }
    desk.close().await;
}

/// The end of what the terminal itself has. A snapshot has fewer rows.
const LINES: usize = 500;
fn truth(desk: &Desk, id: TerminalId) -> (String, Size) {
    let terminal = desk.terminals.find(task(), id).unwrap();
    let mut state = terminal.state();
    let screen = state.history.screen();
    (screen.tail(0, LINES, usize::MAX), screen.size())
}
fn drawn(window: &Window) -> (String, Size) {
    (window.screen.tail(0, LINES, usize::MAX), window.screen.size())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_view_left_far_behind_costs_nothing_and_catches_up() {
    let desk = Desk::new().await;
    let handle = desk.run(helper::program("flood")).await;
    let id = desk.id_of(&handle).await;
    let (mut quick, mut slow) = (Window::on(&desk, id).await, Window::on(&desk, id).await);
    let terminal = desk.terminals.find(task(), id).unwrap();
    let started = Instant::now();
    let mut most = 0;
    while quick.row().alive {
        let frame = soon("output", quick.viewer.next()).await;
        quick.apply(frame);
        if quick.frames % 1000 == 0 {
            // It draws a little now and then.
            let frame = soon("output", slow.viewer.next()).await;
            slow.apply(frame);
        }
        if quick.frames % 100 == 0 {
            most = most.max(terminal.state().history.weight());
        }
    }
    let end = terminal.state().history.end();
    eprintln!("{} MiB in {:?}, {} frames", end >> 20, started.elapsed(), quick.frames);
    assert!(end as usize > helper::FLOOD / 2, "it printed {end} bytes");
    assert!(most < 4 * 1024 * 1024, "{most} bytes were kept");
    assert!(quick.row().exit_code == Some(9) && slow.at < end);
    assert_eq!(quick.at, end, "the end comes last");
    let before = slow.snapshots;
    slow.until("the end", |window| !window.row().alive).await;
    assert_eq!(slow.at, end);
    // None, if it was not so far behind that anything was gone.
    assert!(slow.snapshots <= before + 1, "one is enough");
    let last = format!("line {}", helper::FLOOD / helper::FLOOD_LINE - 1);
    let (text, _) = truth(&desk, id);
    assert!(text.contains(&last), "{text}");
    assert_eq!((drawn(&quick).0, drawn(&slow).0), (text.clone(), text));
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_interrupted_view_goes_on_where_it_was() {
    let desk = Desk::new().await;
    let handle = desk.run(helper::program("burst")).await;
    let id = desk.id_of(&handle).await;
    let mut window = Window::on(&desk, id).await;
    while window.row().alive {
        let frame = soon("output", window.viewer.next()).await;
        window.apply(frame);
        if window.frames % 5 == 0 {
            window.reattach(&desk, id);
        }
    }
    window.until("the rest", |window| window.viewer.has_everything()).await;
    assert_eq!(window.snapshots, 0, "it was never far behind");
    assert_eq!(drawn(&window), truth(&desk, id));
    // One that shows something else, or claims to know the future, starts over.
    let generation = window.viewer.generation().to_owned();
    for (generation, at) in [("other", 5), (generation.as_str(), window.at + 1)] {
        let viewer = desk.terminals.attach(task(), id, Some(generation), at).unwrap();
        let mut window = Window::around(&desk, viewer);
        let end = desk.end_of(id);
        window.until("a snapshot", |window| window.snapshots == 1 && window.at == end).await;
        assert_eq!(drawn(&window), truth(&desk, id));
    }
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn views_agree_when_the_window_changes_its_size_during_output() {
    let desk = Desk::new().await;
    let handle = desk.run(helper::program("burst")).await;
    let id = desk.id_of(&handle).await;
    let mut other = Window::on(&desk, id).await;
    let mut window = Window::on(&desk, id).await;
    let mut step = 0;
    while window.row().alive {
        let frame = soon("output", window.viewer.next()).await;
        window.apply(frame);
        step += 1;
        let size = Size { cols: 60 + step % 60, rows: 20 + step % 13 };
        window.viewer.receive(Message::Resize { size }).unwrap();
        // Only the view with the focus has a say.
        other.viewer.receive(Message::Resize { size: Size::default() }).unwrap();
    }
    let end = desk.end_of(id);
    other.until("the end", |window| window.at == end).await;
    for window in [&mut window, &mut other] {
        window.until("every size", |window| window.viewer.has_everything()).await;
        assert_eq!(drawn(window), truth(&desk, id));
    }
    assert!(
        step > 3
            && window.viewer.receive(Message::Resize { size: Size { cols: 1, rows: 1 } }).is_err()
    );
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn only_one_view_types_and_every_input_is_answered() {
    let desk = Desk::new().await;
    let (row, mut first) =
        at_prompt(&desk, Create { profile: git_bash(), ..Create::default() }).await;
    let mut second = Window::on(&desk, row.id).await;
    second.until("the focus", |window| window.writable).await;
    first.until("losing it", |window| !window.writable).await;
    first.type_text("no");
    first.until("a refusal", |window| window.refused == ["not-writable"]).await;
    first.viewer.receive(Message::Focus).unwrap();
    first.until("the focus", |window| window.writable).await;
    for key in "echo one-$((1+1))".chars() {
        first.type_text(&key.to_string());
    }
    first.type_text("\r");
    first.until_text("one-2").await;
    first.until("all input", |window| window.accepted == window.typed).await;
    second.until_text("one-2").await;
    // Closing the window in front leaves the other one in charge.
    drop(first);
    second.until("the focus", |window| window.writable).await;
    let skipped = Message::Input { sequence: 9, data: "x".into(), binary: false };
    assert!(second.viewer.receive(skipped).unwrap_err().has_code("bad-message"));
    assert!(second.viewer.receive(Message::Drawn { at: u64::MAX }).is_err());
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn lists_are_only_told_when_a_row_looks_different() {
    let desk = Desk::new().await;
    let mut events = desk.events();
    let (row, mut window) =
        at_prompt(&desk, Create { profile: git_bash(), ..Create::default() }).await;
    let settled = Duration::from_millis(600);
    assert!((1..6).contains(&events.count(settled).await));
    window.type_text("echo a b c");
    window.until_text("a b c").await;
    assert_eq!(events.count(settled).await, 0, "typing changes no row");
    window.type_text("\r");
    window
        .until("the prompt", |window| {
            window.text().matches("a b c").count() == 2 && window.prompt.is_some()
        })
        .await;
    // The command it ran last. That it ran in between may go unnoticed.
    assert!((1..=2).contains(&events.count(settled).await));
    window.type_text("for i in 1 2 3 4 5 6 7 8 9; do echo $i; sleep 0.05; done; false\r");
    window.until("the failure", |window| window.row().status == Status::Failed).await;
    assert!((2..=3).contains(&events.count(settled).await), "started and failed");
    desk.terminals.close(task(), row.id).await.unwrap();
    assert!((1..=2).contains(&events.count(settled).await));
    assert!(desk.terminals.list(task()).await.terminals.is_empty());
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn what_was_printed_out_of_sight_is_marked_until_somebody_looks() {
    let desk = Desk::new().await;
    let (row, mut window) =
        at_prompt(&desk, Create { profile: git_bash(), ..Create::default() }).await;
    let unread = async || desk.terminals.list(task()).await.terminals[0].unread;
    window.type_text("sleep 3; echo later\r");
    window.until("the command", |window| window.row().status == Status::Running).await;
    window.until("its echo", |window| window.viewer.has_everything()).await;
    let mut events = desk.events();
    drop(window);
    assert!(!unread().await, "all of it was on screen");
    while !unread().await {
        events.next().await;
    }
    let mut window = Window::on(&desk, row.id).await;
    window.until_text("later").await;
    assert!(!unread().await);
    window.until("the end", |window| window.viewer.has_everything()).await;
    drop(window);
    assert!(!unread().await);
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_ends_everything_that_was_started() {
    let desk = Desk::new().await;
    let (row, mut window) = at_prompt(&desk, Create::default()).await;
    window.type_text(&format!("{}\r", helper::command("family")));
    window.until("the server", |window| !window.row().services.is_empty()).await;
    let port = desk.port_of(row.id).await;
    let found = desk.terminals.service(task(), row.id, port).await.unwrap();
    assert_eq!((found.port, found.host), (port, std::net::Ipv4Addr::LOCALHOST.into()));
    assert!(!desk.is_free(port));
    let terminal = Arc::downgrade(&desk.terminals.find(task(), row.id).unwrap());
    // Two at once, of which one gives up right away.
    give_up_on(desk.terminals.close(task(), row.id)).await;
    let started = Instant::now();
    let _ = desk.terminals.close(task(), row.id).await;
    eprintln!("closed in {:?}", started.elapsed());
    assert!(desk.is_free(port), "the server outlived its terminal");
    std::fs::remove_dir_all(desk.root()).unwrap();
    assert!(desk.terminals.list(task()).await.terminals.is_empty());
    drop(window);
    gone(&terminal).await;
    desk.close().await;
}

/// No thread or task holds on to a terminal that was closed.
async fn gone(terminal: &Weak<terminal::Terminal>) {
    soon("everything to let go of the terminal", async {
        while terminal.strong_count() > 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
}

/// A program can leave the session its terminal belongs to.
#[tokio::test(flavor = "multi_thread")]
#[cfg(target_os = "linux")]
async fn a_program_that_left_does_not_hold_up_the_rest() {
    let desk = Desk::new().await;
    let leave = |then: &str| {
        let own =
            "setsid sh -c 'trap \"\" HUP; echo $$ > pid.new; mv pid.new pid; exec sleep 1000' &";
        Program::Line(format!("{own} while [ ! -e pid ]; do sleep 0.01; done; {then}"))
    };
    let pid = async || {
        let file = desk.root().join("pid");
        soon("the process", async {
            while !file.exists() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await;
        let pid = std::fs::read_to_string(&file).unwrap().trim().to_owned();
        std::fs::remove_file(file).unwrap();
        pid
    };
    let is_alive = |pid: &str| {
        let state = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
        !state.is_empty() && !state.contains(") Z ")
    };
    // Its parent is done, so it lives on as it was told to. It still has the
    // terminal open, which must not keep ours waiting.
    let started = Instant::now();
    let handle = desk.run(leave("echo bye")).await;
    let page = desk.read(&handle, Look::Tail, Until::End).await;
    assert_eq!((page.run.exit_code, page.text.as_str()), (Some(0), "bye"));
    assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
    let left = pid().await;
    assert!(is_alive(&left));
    let id = page.run.terminal_id.unwrap();
    let terminal = Arc::downgrade(&desk.terminals.find(task(), id).unwrap());
    desk.terminals.close(task(), id).await.unwrap();
    gone(&terminal).await;
    std::process::Command::new("kill").args(["-9", &left]).status().unwrap();
    // As long as we can tell where it came from, it ends with the terminal,
    // even if it does not care about being told to.
    let handle = desk.run(leave("wait")).await;
    let left = pid().await;
    assert!(is_alive(&left));
    desk.terminals.stop_run(actor(), &handle).await.unwrap();
    assert!(!is_alive(&left));
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn what_a_finished_program_left_behind_ends_too() {
    let desk = Desk::new().await;
    let (row, mut window) =
        at_prompt(&desk, Create { profile: git_bash(), ..Create::default() }).await;
    // Git Bash takes ten milliseconds for each character of a long line.
    let server = helper::command("listen").trim_start_matches("& ").to_owned();
    std::fs::write(desk.root().join("serve"), server).unwrap();
    window.type_text(". ./serve &\r");
    window.until("the server", |window| !window.row().services.is_empty()).await;
    let port = desk.port_of(row.id).await;
    window.type_text("disown -a; exit\r");
    window.until("the end", |window| !window.row().alive).await;
    assert!(desk.is_free(port) && window.row().services.is_empty());
    // A closed port is not offered, whatever was printed.
    let error = desk.terminals.service(task(), row.id, port).await.unwrap_err();
    assert!(error.has_code("port-closed"));
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_task_can_be_cleared_and_used_again() {
    let desk = Desk::new().await;
    let (row, mut window) = at_prompt(&desk, Create::default()).await;
    let run = desk.run(helper::program("listen")).await;
    let waiting = RunRequest { ask: true, ..runs(helper::program("listen")) };
    let asking = desk.terminals.run(actor(), &desk.root(), waiting).await.unwrap();
    assert_eq!(desk.terminals.running(task()), 3);
    soon("the end", desk.terminals.stop(task())).await.unwrap();
    assert_eq!(desk.terminals.running(task()), 0);
    assert!(desk.terminals.attach(task(), row.id, None, 0).is_err());
    soon("the last frame", async { while window.viewer.next().await != Frame::Closed {} }).await;
    for handle in [&run, &asking] {
        assert_eq!(desk.look(handle).await.run.state, RunState::Stopped);
    }
    let refused = desk.terminals.create(task(), &desk.root(), Create::default()).await;
    assert!(refused.unwrap_err().has_code("task-finishing"));
    let refused = desk.terminals.run(actor(), &desk.root(), runs(Program::Shell)).await;
    assert!(refused.unwrap_err().has_code("task-finishing"));
    desk.terminals.resume(task());
    at_prompt(&desk, Create::default()).await;
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn terminals_end_with_the_app_that_opened_them() {
    let desk = Desk::new().await;
    let own = |owner: &str| Create { owner: Some(owner.into()), ..Create::default() };
    let (mine, theirs) = (desk.open(own("a")).await, desk.open(own("b")).await);
    let run = desk.run(helper::program("listen")).await;
    // It was still being opened when the app left.
    let root = desk.root();
    let (late, closed) = tokio::join!(
        desk.terminals.create(task(), &root, own("a")),
        desk.terminals.close_owner("a")
    );
    closed.unwrap();
    let left: Vec<_> = desk.terminals.list(task()).await.terminals;
    assert!(left.iter().all(|row| row.id != mine.id), "{left:?}");
    assert!(left.iter().any(|row| row.id == theirs.id), "{left:?}");
    assert_eq!(left.len(), 2, "{late:?}");
    assert_eq!(desk.look(&run).await.run.state, RunState::Running);
    let refused = desk.terminals.create(task(), &root, own("a")).await;
    assert!(refused.unwrap_err().has_code("closing"));
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_script_that_failed_runs_again_in_the_same_tab() {
    // Version managers keep Node in the home directory.
    let desk = Desk::with_home(false).await;
    if proc::Environment::current().find("npm").await.is_none() {
        return eprintln!("skipped: npm is not installed");
    }
    let manifest = r#"{"name": "x", "scripts": {"dev": "echo ran>>count && exit 3"}}"#;
    std::fs::write(desk.root().join("package.json"), manifest).unwrap();
    let row = desk.open(Create { script: Some("dev".into()), ..Create::default() }).await;
    assert_eq!((row.title.as_str(), row.command.as_deref()), ("dev", Some("npm run dev")));
    let mut window = Window::on(&desk, row.id).await;
    window.until("the end", |window| !window.row().alive).await;
    assert_eq!((window.row().exit_code, window.row().can_rerun), (Some(3), true));
    let again = desk.terminals.rerun(task(), row.id, &row.generation).await.unwrap();
    assert!(again.id == row.id && again.generation != row.generation);
    let stale = desk.terminals.rerun(task(), row.id, &row.generation).await.unwrap_err();
    assert!(stale.has_code("stale-terminal"));
    let stale = desk.terminals.close_generation(task(), row.id, &row.generation).await.unwrap_err();
    assert!(stale.has_code("stale-terminal"));
    soon("the last frame", async { while window.viewer.next().await != Frame::Closed {} }).await;
    let mut window = Window::on(&desk, row.id).await;
    window.until("the end", |window| !window.row().alive).await;
    let count = std::fs::read_to_string(desk.root().join("count")).unwrap();
    assert_eq!(count.matches("ran").count(), 2);
    desk.terminals.close_generation(task(), row.id, &again.generation).await.unwrap();
    assert!(desk.terminals.list(task()).await.terminals.is_empty());
    desk.close().await;
}
