//! The engine's process: what it is told, its owner and its end.
//!
//! ```text
//!  owner ── stdin ──►  one line with everything the engine needs to know,
//!                      then nothing; its end is the order to stop
//!  owner ◄── stdout ─  one line when the engine can be used
//!  owner ◄── stderr ─  the log, and why it did not start
//! ```

use serde::Serialize;
use server::{Config, Engine, log};
use std::{
    io::{self, Write},
    process::ExitCode,
    time::Duration,
};
use tokio::sync::watch;

fn main() -> ExitCode {
    let started = Config::read(io::stdin().lock()).and_then(|config| {
        log::start(&config.data);
        proc::adopt_engine()?;
        let runtime = tokio::runtime::Builder::new_multi_thread()
            // Nearly all time is spent waiting; the work is in agents and Git.
            .worker_threads(std::thread::available_parallelism().map_or(2, |n| n.get().clamp(2, 4)))
            .max_blocking_threads(32)
            .thread_keep_alive(Duration::from_secs(5))
            .enable_all()
            .build()?;
        let ended = runtime.block_on(run(config));
        runtime.shutdown_timeout(Duration::from_millis(200));
        ended
    });
    match started {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            // Whoever started the engine shows this to a person.
            eprintln!("Elevenex engine failed to start: {error}");
            tracing::error!(?error, "the engine did not start");
            ExitCode::FAILURE
        }
    }
}

async fn run(config: Config) -> base::Result<()> {
    let version = config.version.clone();
    let mut owner = (!config.stay).then(watch_owner);
    let engine = tokio::select! {
        engine = Engine::start(config) => engine?,
        () = told_to_stop(owner.as_mut()) => return Ok(()),
    };
    announce(&engine, &version)?;
    told_to_stop(owner.as_mut()).await;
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
