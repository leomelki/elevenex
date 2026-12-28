//! Numbers, not checks. Run them one at a time in a release build:
//! `cargo test --release -p term tests::measure -- --ignored --nocapture --test-threads 1`

use super::*;
use crate::pty::Sink;

/// Private memory of this process, without the programs in the terminals.
fn memory() -> f64 {
    let own = std::process::id();
    let bytes: f64 = if cfg!(windows) {
        let script = format!("(Get-Process -Id {own}).PrivateMemorySize64");
        let shown = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", &script])
            .output()
            .unwrap();
        String::from_utf8(shown.stdout).unwrap().trim().parse().unwrap()
    } else {
        let status = std::fs::read_to_string("/proc/self/status").unwrap();
        let line = status.lines().find_map(|line| line.strip_prefix("RssAnon:")).unwrap();
        line.split_whitespace().next().unwrap().parse::<f64>().unwrap() * 1024.0
    };
    bytes / 1024.0 / 1024.0
}

/// Takes everything at once, as a fast connection does.
async fn drain(mut viewer: Viewer) -> usize {
    let mut bytes = 0;
    loop {
        let frame = viewer.next().await;
        bytes += frame.encode().unwrap().len();
        match frame {
            Frame::Output { at, data, .. } => {
                viewer.receive(Message::Drawn { at: at + data.len() as u64 }).unwrap();
            }
            Frame::Snapshot { at, .. } => viewer.receive(Message::Drawn { at }).unwrap(),
            Frame::Row { row } if !row.alive && row.exit_code.is_some() => return bytes,
            _ => {}
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "measures"]
async fn throughput() {
    for viewers in 0..=2 {
        let desk = Desk::new().await;
        let started = Instant::now();
        let handle = desk.run(helper::program("flood")).await;
        let id = desk.id_of(&handle).await;
        let views: Vec<_> = (0..viewers)
            .map(|_| tokio::spawn(drain(desk.terminals.attach(task(), id, None, 0).unwrap())))
            .collect();
        desk.read(&handle, Look::Tail, Until::End).await;
        let (time, size) = (started.elapsed(), desk.end_of(id) as f64 / 1024.0 / 1024.0);
        let mut sent = 0;
        for view in views {
            sent += view.await.unwrap();
        }
        let speed = size / time.as_secs_f64();
        println!("{viewers} views: {size:.0} MiB in {time:.2?}, {speed:.0} MiB/s, sent {sent}");
        desk.close().await;
    }
}

/// Without the console of the system, which is the slow part above.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "measures"]
async fn throughput_of_the_engine_alone() {
    let mut block = Vec::new();
    for n in 0..2000 {
        block.extend(format!("\x1b[3{}mline {n:<9}\x1b[0m {:.<54}\r\n", n % 8, "").bytes());
    }
    for viewers in 0..=2 {
        let desk = Desk::new().await;
        let handle = desk.run(helper::program("listen")).await;
        let id = desk.id_of(&handle).await;
        let terminal = desk.terminals.find(task(), id).unwrap();
        for _ in 0..viewers {
            tokio::spawn(drain(desk.terminals.attach(task(), id, None, 0).unwrap()));
        }
        let block = block.clone();
        let started = Instant::now();
        let total = tokio::task::spawn_blocking(move || {
            for _ in 0..2000 {
                block.chunks(32 * 1024).for_each(|piece| terminal.output(piece));
            }
            2000 * block.len()
        });
        let speed = total.await.unwrap() as f64 / 1024.0 / 1024.0 / started.elapsed().as_secs_f64();
        println!("{viewers} views: {speed:.0} MiB/s");
        desk.close().await;
    }
}

/// Types as fast as a person does.
async fn time_echoes(name: &str, window: &mut Window) {
    let (mut times, mut typed) = (Vec::new(), String::new());
    for n in 0..200 {
        tokio::time::sleep(Duration::from_millis(40)).await;
        while let Ok(frame) = tokio::time::timeout(Duration::ZERO, window.viewer.next()).await {
            window.apply(frame);
        }
        let key = char::from(b'a' + n % 26).to_string();
        typed.push_str(&key);
        let end = &typed[typed.len().saturating_sub(20)..];
        let pressed = Instant::now();
        window.type_text(&key);
        window.until("the echo", |window| window.screen.tail(0, 1, 99999).ends_with(end)).await;
        times.push(pressed.elapsed());
    }
    times.sort();
    let at = |part: usize| times[(times.len() - 1) * part / 100];
    println!("{name}: median {:.2?}, 95% {:.2?}, worst {:.2?}", at(50), at(95), at(100));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "measures"]
async fn time_from_key_to_echo() {
    let desk = Desk::new().await;
    // The system itself echoes for a program that reads lines.
    let handle = desk.run(helper::program("echo")).await;
    let mut window = Window::on(&desk, desk.id_of(&handle).await).await;
    window.until_text("echoing").await;
    let row = window.row().clone();
    desk.terminals.take_keyboard(task(), row.id, &row.generation).unwrap();
    window.until("the keyboard", |window| window.writable).await;
    time_echoes("no shell", &mut window).await;
    for (name, profile) in [("default shell", None), ("bash", git_bash())] {
        let started = Instant::now();
        let (_, mut window) = at_prompt(&desk, Create { profile, ..Create::default() }).await;
        println!("{name}: prompt after {:.0?}", started.elapsed());
        time_echoes(name, &mut window).await;
    }
    desk.close().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "measures"]
async fn memory_of_terminals() {
    const COUNT: usize = 12;
    let desk = Desk::new().await;
    // What the first one sets up stays for the others.
    desk.read(&desk.run(helper::program("echo")).await, Look::Screen, Until::Output).await;
    let empty = memory();
    let mut all = Vec::new();
    for _ in 0..COUNT {
        let handle = desk.run(helper::program("echo")).await;
        desk.read(&handle, Look::Screen, Until::Output).await;
        all.push(desk.terminals.find(task(), desk.id_of(&handle).await).unwrap());
    }
    let idle = memory();
    println!("idle: {:.2} MiB each", (idle - empty) / COUNT as f64);
    for (rows, name) in [(3000, "of a person"), (9000, "of an agent")] {
        let lines: String = (0..rows)
            .map(|n| format!("\x1b[3{}mline {n:<9}\x1b[0m {:.<54}\r\n", n % 8, ""))
            .collect();
        all.iter().for_each(|terminal| {
            lines.as_bytes().chunks(9999).for_each(|piece| terminal.output(piece))
        });
        for terminal in &all {
            terminal.state().history.screen();
        }
        println!("{rows} lines, {name}: {:.2} MiB each", (memory() - empty) / COUNT as f64);
    }
    drop(all);
    desk.terminals.stop(task()).await.unwrap();
    println!("all closed: {:.2} MiB more than before", memory() - empty);
    desk.close().await;
}
