//! The engine's process: what it is told, its owner and its end.
//!
//! ```text
//!  owner ── stdin ──►  one line with everything the engine needs to know,
//!                      then nothing; its end is the order to stop
//!  owner ◄── stdout ─  one line when the engine can be used
//!  owner ◄── stderr ─  the log, and why it did not start
//! ```
//!
//! That is the engine of a desktop. The same program has two more uses on
//! machines that desktops reach from elsewhere (see the `remote` crate):
//!
//! - `serve`: the engine of the folder it was installed in. It belongs to
//!   nobody and stops when it has not been used for a while.
//! - `bridge`: connects a desktop at the other end of stdin and stdout to that
//!   engine, and starts it if necessary. With `--prefer-update` it waits for
//!   a safe upgrade before joining. With `--exact` no other version will
//!   do. `bridge --shared` connects it to the engine that the first line names:
//!   a desktop shares its own with other computers.
//!
//! On Linux, `connect` makes a server a device of Elevenex Connect, see `service`.
//! `uninstall [--with-data] [--anyway]` takes all of this off a machine again.
//! `version` says what it is, which also shows that it runs on this machine.
//! `try-browser` says whether agents can use a browser on this machine.
//! `browser-helper` is for the browser host on Linux, see `browser::helper`.

use base::Error;
use remote::{Home, Key, Place, UpgradePolicy, Wanted};
use serde::{Deserialize, Serialize};
use server::{Config, Engine, log};
use std::{
    io::{self, Write},
    process::ExitCode,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    runtime::{Builder, Runtime},
    sync::watch,
};

const FAILED: &str = "Elevenex engine failed to start: ";

/// Becomes Chromium if all goes well.
#[cfg(target_os = "linux")]
fn browser_helper() -> Option<ExitCode> {
    let mut arguments = std::env::args_os().skip(1);
    arguments.next().filter(|first| first == "browser-helper")?;
    let what = arguments.next().unwrap_or_default();
    let rest: Vec<_> = arguments.collect();
    Some(match browser::helper::main(&what.to_string_lossy(), &rest) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("browser-helper: {error}");
            ExitCode::FAILURE
        }
    })
}

fn main() -> ExitCode {
    #[cfg(target_os = "linux")]
    if let Some(failed) = browser_helper() {
        return failed;
    }
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let arguments: Vec<&str> = arguments.iter().map(String::as_str).collect();
    let done = match arguments[..] {
        [] => Config::read(io::stdin().lock()).and_then(|config| {
            log::start(&config.data, true);
            run(config, true)
        }),
        ["version"] => {
            println!("{}", remote::describe(&server::built_from(), server::built_at()));
            Ok(())
        }
        ["serve"] => serve(false),
        ["serve", "--background"] => serve(true),
        ["uninstall", ref how @ ..] if how.iter().all(|how| HOW.contains(how)) => uninstall(how),
        ["try-browser"] => try_browser(),
        ["bridge"] => bridge(UpgradePolicy::Share),
        ["bridge", "--prefer-update"] => bridge(UpgradePolicy::PreferUpdate),
        ["bridge", "--exact"] => bridge(UpgradePolicy::Exact),
        ["bridge", "--shared"] => share(),
        #[cfg(target_os = "linux")]
        ["connect", ref what @ ..] => service(what),
        _ => Err(Error::invalid("The engine is started by the Elevenex app.")),
    };
    match done {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            // Whoever started the engine shows this to a person.
            let by_a_person =
                matches!(arguments[..], ["connect" | "uninstall" | "try-browser", ..]);
            let what = if by_a_person { "" } else { FAILED };
            eprintln!("{what}{}", error.message());
            tracing::error!(?error, "the engine did not start");
            ExitCode::FAILURE
        }
    }
}

fn runtime(threads: usize) -> io::Result<Runtime> {
    Builder::new_multi_thread()
        .worker_threads(threads)
        .max_blocking_threads(32)
        .thread_keep_alive(Duration::from_secs(5))
        .enable_all()
        .build()
}

fn run(config: Config, owned: bool) -> base::Result<()> {
    proc::adopt_engine()?;
    // Nearly all time is spent waiting; the work is in agents and Git.
    let threads = std::thread::available_parallelism().map_or(2, |n| n.get().clamp(2, 4));
    let runtime = runtime(threads)?;
    let ended = runtime.block_on(live(config, owned));
    runtime.shutdown_timeout(Duration::from_millis(200));
    ended
}

fn serve(background: bool) -> base::Result<()> {
    let (home, engine) = Home::of_this_program()?;
    let served = Config::of(&home, engine, background).and_then(|config| {
        log::start(&config.data, false);
        run(config, false)
    });
    // Nobody listens. Whoever started it looks here.
    served.inspect_err(|error| {
        // A locked database alone cannot identify a process that is safe to stop.
        let message = if error.has_code("earlier-engine-running") {
            "The previous project database is still in use on this server. \
             Check which process has desktop-remote/data/elevenex.db open, close it on the server, \
             then reconnect. Keep the database and its log files in place."
        } else {
            error.message()
        };
        let _ = std::fs::write(home.run("failed"), message);
    })
}

fn bridge(policy: UpgradePolicy) -> base::Result<()> {
    let (home, own) = Home::of_this_program()?;
    let wanted = Wanted::Home { home, own, policy };
    let runtime = runtime(2)?;
    runtime.block_on(remote::run(tokio::io::stdin(), tokio::io::stdout(), wanted));
    // A read from standard input cannot be called off.
    runtime.shutdown_background();
    Ok(())
}

const HOW: [&str; 2] = ["--with-data", "--anyway"];

fn uninstall(how: &[&str]) -> base::Result<()> {
    let home = Home::of_this_program().map(|(home, _)| home).or_else(|_| Home::usual())?;
    let runtime = runtime(2)?;
    let done = runtime.block_on(async {
        #[cfg(target_os = "linux")]
        server::service::remove(&home).await;
        remote::remove(&home, how.contains(&"--with-data"), how.contains(&"--anyway")).await
    });
    runtime.shutdown_background();
    done?;
    if home.path().exists() {
        println!(
            "Elevenex is removed. Projects and conversations are still in {}.",
            home.path().display()
        );
    } else {
        println!("Elevenex is removed.");
    }
    Ok(())
}

/// Downloads everything once more, to see that it can.
fn try_browser() -> base::Result<()> {
    let folder = std::env::temp_dir().join(format!("elevenex-try-browser-{}", std::process::id()));
    let runtime = runtime(2)?;
    let tried = runtime.block_on(server::try_browser(folder.clone()));
    runtime.shutdown_background();
    let _ = std::fs::remove_dir_all(folder);
    println!("Agents can use a browser here: {}", tried?);
    Ok(())
}

#[cfg(target_os = "linux")]
fn service(arguments: &[&str]) -> base::Result<()> {
    log::to_standard_error();
    let runtime = runtime(2)?;
    let done = runtime.block_on(server::service::run(arguments));
    runtime.shutdown_background();
    done
}

fn share() -> base::Result<()> {
    #[derive(Deserialize)]
    struct Orders {
        port: u16,
        key: String,
    }
    let runtime = runtime(2)?;
    let shared = runtime.block_on(async {
        let mut input = BufReader::new(tokio::io::stdin());
        let mut line = String::new();
        (&mut input).take(1024).read_line(&mut line).await?;
        // The line holds the key, and an error of the parser may quote it.
        let orders: Option<Orders> = serde_json::from_str(&line).ok();
        let orders = orders.and_then(|orders| Some((orders.port, Key::new(orders.key)?)));
        let Some((port, key)) = orders else {
            return Err(Error::invalid("The engine did not understand what it was told."));
        };
        let wanted = Wanted::Running { place: Place::Port(port), key };
        remote::run(input, tokio::io::stdout(), wanted).await;
        Ok(())
    });
    runtime.shutdown_background();
    shared
}

async fn live(config: Config, owned: bool) -> base::Result<()> {
    let version = config.version.clone();
    let mut owner = owned.then(watch_owner);
    let engine = tokio::select! {
        engine = Engine::start(config) => engine?,
        () = told_to_stop(owner.as_mut()) => return Ok(()),
    };
    if owned {
        announce(&engine, &version)?;
    }
    tokio::select! {
        () = told_to_stop(owner.as_mut()) => {}
        () = engine.until_over() => {}
    }
    engine.close().await;
    Ok(())
}

/// Nobody has to try whether the engine answers yet, or guess its port.
fn announce(engine: &Engine, version: &str) -> base::Result<()> {
    #[derive(Serialize)]
    struct Ready<'a> {
        version: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        port: Option<u16>,
    }
    let port = engine.address().map(|address| address.port());
    let line = serde_json::to_string(&Ready { version, port })?;
    let mut out = io::stdout().lock();
    writeln!(out, "{line}")?;
    Ok(out.flush()?)
}

/// The owner closed our standard input or is gone, or somebody sent a signal.
async fn told_to_stop(owner: Option<&mut watch::Receiver<bool>>) {
    let left = async {
        if let Some(owner) = owner
            && owner.wait_for(|left| *left).await.is_ok()
        {
            return;
        }
        // Nobody holds our input, or it cannot be watched.
        std::future::pending().await
    };
    tokio::select! {
        () = left => {}
        () = signalled() => {}
    }
}

/// A read from standard input cannot be called off, so it has a thread of its
/// own that ends with the process.
fn watch_owner() -> watch::Receiver<bool> {
    let (left, owner) = watch::channel(false);
    let reading = std::thread::Builder::new().name("owner".into()).spawn(move || {
        let _ = io::copy(&mut io::stdin().lock(), &mut io::sink());
        let _ = left.send(true);
    });
    if let Err(error) = reading {
        tracing::error!(%error, "the end of the owner will not be noticed");
    }
    owner
}

#[cfg(unix)]
async fn signalled() {
    use tokio::signal::unix::{SignalKind, signal};
    let (Ok(mut end), Ok(mut hang_up)) =
        (signal(SignalKind::terminate()), signal(SignalKind::hangup()))
    else {
        return drop(tokio::signal::ctrl_c().await);
    };
    tokio::select! {
        _ = end.recv() => {}
        _ = hang_up.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
}

#[cfg(windows)]
async fn signalled() {
    use tokio::signal::windows;
    let (Ok(mut stop), Ok(mut close)) = (windows::ctrl_break(), windows::ctrl_close()) else {
        return drop(tokio::signal::ctrl_c().await);
    };
    tokio::select! {
        _ = stop.recv() => {}
        _ = close.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
}
