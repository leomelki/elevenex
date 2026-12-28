//! `elevenex-engine connect …`: a Linux server that the devices of an account
//! reach through Elevenex Connect.
//!
//! - `enroll github|google`: a person at a terminal of the server joins it to
//!   their account. `enroll --from-desktop` is the same for a desktop at the
//!   other end of SSH: one line of JSON for what the person has to see or say.
//! - `approve`: let the next device in, for an account that began here.
//! - `sign-out`: leave the account.
//! - `serve`: what systemd runs. Whoever comes in gets the bridge of the newest
//!   engine, so an update of the engine needs nothing here.

use base::{Context, Error, Kind, Result};
use connect::{Ask, Guest, Relay, Store};
use remote::{Home, Version};
use serde::Deserialize;
use std::{
    fs::File,
    io::{IsTerminal, Write, stdin, stdout},
    path::Path,
    process::Stdio,
    sync::Arc,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    process::Command,
};

pub async fn run(arguments: &[&str]) -> Result<()> {
    run_with(Relay::new()?, arguments).await
}

/// The same with a service of one's own, for tests.
pub async fn run_with(relay: Relay, arguments: &[&str]) -> Result<()> {
    if connect::user()? == 0 {
        // Every device of the account could do everything on this machine.
        return Err(Error::forbidden("Use an account of your own on this server, not root."));
    }
    let home = match Home::of_this_program() {
        Ok((home, _)) => home,
        // A person downloaded it.
        Err(_) => Home::usual()?,
    };
    let store = Store::new(home.path());
    match arguments {
        ["enroll", "--from-desktop"] => from_desktop(&home, &relay, &store).await,
        ["enroll", provider @ ("github" | "google")] => {
            at_the_terminal(&home, &relay, &store, provider).await
        }
        ["approve"] => approve(&relay, &store).await,
        ["sign-out"] => {
            Unit::of(&home)?.remove().await?;
            connect::leave(&relay, &store).await?;
            println!("This server left the account.");
            Ok(())
        }
        ["serve"] => serve(home, relay, &store).await,
        _ => Err(Error::invalid(
            "Use: elevenex-engine connect enroll github|google, approve, sign-out or serve.",
        )),
    }
}

/// Leave the account, if this server is part of one. The engine is taken off this
/// machine, so nothing may keep that from happening.
pub async fn remove(home: &Home) {
    let left = async {
        let store = Store::new(home.path());
        if store.load()?.is_some() {
            Unit::of(home)?.remove().await?;
            connect::leave(&Relay::new()?, &store).await?;
        }
        Ok::<_, Error>(())
    };
    if let Err(error) = left.await {
        eprintln!("{}", error.message());
    }
}

/// What other devices call this machine.
fn name() -> String {
    let name = std::fs::read_to_string("/proc/sys/kernel/hostname").unwrap_or_default();
    let name: String = name.trim().chars().filter(|c| !c.is_control()).take(80).collect();
    if name.is_empty() { "Server".to_owned() } else { name }
}

async fn line(longest: u64) -> Result<String> {
    let mut line = String::new();
    BufReader::new(tokio::io::stdin()).take(longest).read_line(&mut line).await?;
    if line.is_empty() {
        return Err(Error::invalid("Nobody answered."));
    }
    Ok(line.trim().to_owned())
}

/// A person at the terminal of the server.
struct Terminal;

impl Ask for Terminal {
    async fn open(&mut self, url: &str, _: &str, code: &str) -> Result<()> {
        println!(
            "Open this link in a browser on any computer you trust. The page shows {code}.\n\n  {url}\n"
        );
        Ok(())
    }
    async fn compare(&mut self, code: &str, _: &str) -> Result<String> {
        println!(
            "On a computer that is already part of the account, find the request with the code {code} and approve it."
        );
        print!("Type the code that you see there: ");
        stdout().flush()?;
        Ok(line(64).await?.to_uppercase())
    }
}

async fn at_the_terminal(home: &Home, relay: &Relay, store: &Store, provider: &str) -> Result<()> {
    if !stdin().is_terminal() || !stdout().is_terminal() {
        return Err(Error::invalid("Run this in a terminal, for example with ssh -t."));
    }
    let unit = Unit::of(home)?;
    unit.check().await?;
    print!(
        "Devices that you approve can read files and run commands here as you, also after you log out.\nAllow that? [y/N] "
    );
    stdout().flush()?;
    if !matches!(&*line(16).await?.to_lowercase(), "y" | "yes") {
        return Err(Error::invalid("Nothing was changed."));
    }
    install(home)?;
    connect::join(relay, store, provider, &name(), None, &mut Terminal).await?;
    unit.start().await?;
    println!("The devices of your account can reach this server now.");
    Ok(())
}

/// A desktop at the other end of SSH. Its person sees what we say.
struct Desktop;

impl Desktop {
    fn say(message: &serde_json::Value) -> Result<()> {
        let mut out = stdout().lock();
        writeln!(out, "{message}")?;
        Ok(out.flush()?)
    }
}

impl Ask for Desktop {
    async fn open(&mut self, url: &str, id: &str, _: &str) -> Result<()> {
        Self::say(&serde_json::json!({ "type": "open", "url": url, "id": id }))
    }
    async fn compare(&mut self, code: &str, id: &str) -> Result<String> {
        Self::say(&serde_json::json!({ "type": "confirm", "code": code, "id": id }))?;
        line(64).await
    }
}

async fn from_desktop(home: &Home, relay: &Relay, store: &Store) -> Result<()> {
    #[derive(Deserialize)]
    struct Told {
        account: String,
    }
    let joined = async {
        let Told { account } = serde_json::from_str(&line(1024).await?)
            .map_err(|_| Error::invalid("The desktop did not say which account it has."))?;
        let provider = account.split(':').next().unwrap_or_default();
        let unit = Unit::of(home)?;
        unit.check().await?;
        install(home)?;
        let id =
            connect::join(relay, store, provider, &name(), Some(&account), &mut Desktop).await?;
        unit.start().await?;
        Desktop::say(&serde_json::json!({ "type": "ready", "id": id }))
    };
    let done = joined.await;
    if let Err(error) = &done {
        Desktop::say(&serde_json::json!({ "type": "failed", "message": error.message() }))?;
    }
    done
}

async fn approve(relay: &Relay, store: &Store) -> Result<()> {
    let session =
        store.load()?.ok_or_else(|| Error::invalid("This server is not part of an account."))?;
    println!("Sign in on the other computer now. Waiting for it …");
    let show = |waiting: &[(String, String)]| {
        for (code, name) in waiting {
            println!("  {code}  {name}");
        }
        print!("Type the code that the other computer shows: ");
        let _ = stdout().flush();
    };
    let ask = async || Ok(line(64).await?.to_uppercase());
    let name = connect::approve(relay, &session, show, ask).await?;
    println!("{name} is part of the account now.");
    Ok(())
}

/// Where the service looks for the engine, also if a person downloaded this one.
fn install(home: &Home) -> Result<()> {
    let version = match Home::of_this_program() {
        Ok((_, version)) => version,
        Err(_) => home.install_this_program(crate::built_at())?,
    };
    home.tidy(&[&version]);
    Ok(())
}

async fn serve(home: Home, relay: Relay, store: &Store) -> Result<()> {
    home.prepare()?;
    // Two of them would take turns in throwing each other out.
    let lock = File::create(home.path().join("connect").join("lock"))
        .context(Kind::Unavailable, "This server is not part of an account.")?;
    lock.try_lock().map_err(|_| Error::conflict("Elevenex Connect runs here already."))?;
    let session =
        store.load()?.ok_or_else(|| Error::invalid("This server is not part of an account."))?;
    let error = connect::serve(Arc::new(relay), Arc::new(session), Arc::new(Bridges(home))).await;
    tracing::warn!(%error, "this server left the account");
    store.forget()
}

/// Everybody who comes in gets a bridge of their own.
struct Bridges(Home);

impl Guest for Bridges {
    async fn welcome(&self, stream: impl AsyncRead + AsyncWrite + Send + Unpin + 'static) {
        if let Err(error) = self.lead(stream).await {
            tracing::warn!(?error, "a device could not be connected to the engine");
        }
    }
}

impl Bridges {
    async fn lead(&self, stream: impl AsyncRead + AsyncWrite + Send + Unpin) -> Result<()> {
        let newest: Version = self
            .0
            .engines()
            .into_iter()
            .next()
            .ok_or_else(|| Error::not_found("There is no engine on this server."))?;
        let mut bridge = Command::new(self.0.program(&newest))
            .arg("bridge")
            .current_dir(self.0.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let (Some(mut to), Some(mut from)) = (bridge.stdin.take(), bridge.stdout.take()) else {
            return Err(Error::internal("The bridge has no pipes."));
        };
        let (mut heard, mut said) = tokio::io::split(stream);
        tokio::select! {
            done = pass(&mut heard, &mut to) => done?,
            done = pass(&mut from, &mut said) => done?,
        }
        // Whatever it said last.
        let _ = said.shutdown().await;
        Ok(())
    }
}

/// Copy, and let nothing wait for more.
async fn pass(
    from: &mut (impl AsyncRead + Unpin),
    to: &mut (impl AsyncWrite + Unpin),
) -> std::io::Result<()> {
    let mut piece = vec![0; 64 * 1024];
    loop {
        let read = from.read(&mut piece).await?;
        if read == 0 {
            return Ok(());
        }
        to.write_all(&piece[..read]).await?;
        to.flush().await?;
    }
}

/// The service of this user in systemd.
struct Unit {
    name: String,
    text: String,
    file: std::path::PathBuf,
}

impl Unit {
    fn of(home: &Home) -> Result<Self> {
        // Development has homes of its own, and so a service of its own.
        let folder = home.path().file_name().and_then(|name| name.to_str()).unwrap_or("server");
        let name = match folder {
            "server" => "elevenex-connect.service".to_owned(),
            other => format!("elevenex-connect-{other}.service"),
        };
        let program = home.current().join(remote::PROGRAM);
        let program = quoted(&program)?;
        let text = format!(
            "[Unit]\nDescription=Elevenex Connect\n\n\
             [Service]\nExecStart={program} connect serve\nRestart=on-failure\nRestartSec=10\n\
             UMask=0077\nLimitCORE=0\n\
             # The engine that it starts belongs to everybody who uses this server.\nKillMode=process\n\n\
             [Install]\nWantedBy=default.target\n"
        );
        let file = home.path().join("connect").join(&name);
        Ok(Self { name, text, file })
    }

    /// Before a person signs in for nothing.
    async fn check(&self) -> Result<()> {
        systemctl(&["show-environment"]).await.map_err(|error| {
            Error::unavailable(
                "Elevenex Connect needs the systemd user manager on this server. `systemctl --user status` says what is wrong with it.",
            )
            .source_error(error)
        })
    }

    async fn start(&self) -> Result<()> {
        let failed = "The service could not be started. `systemctl --user status` says why.";
        std::fs::write(&self.file, &self.text).context(Kind::Unavailable, failed)?;
        let file = self.file.to_string_lossy();
        for arguments in [&["enable", &*file][..], &["daemon-reload"], &["restart", &self.name]] {
            systemctl(arguments).await.context(Kind::Unavailable, failed)?;
        }
        Ok(())
    }

    async fn remove(&self) -> Result<()> {
        if self.file.exists() {
            let _ = systemctl(&["disable", "--now", &self.name]).await;
            std::fs::remove_file(&self.file)?;
        }
        Ok(())
    }
}

/// As systemd reads a path in a command line.
fn quoted(path: &Path) -> Result<String> {
    let text = path.to_str().filter(|text| !text.contains(['\n', '"', '\\']));
    let text = text.ok_or_else(|| {
        Error::invalid("systemd cannot start a program from this home directory.")
    })?;
    Ok(format!("\"{}\"", text.replace('%', "%%").replace('$', "$$")))
}

async fn systemctl(arguments: &[&str]) -> Result<(), std::io::Error> {
    let mut command = Command::new("systemctl");
    let done = command.arg("--user").args(arguments).stdin(Stdio::null()).output().await?;
    if done.status.success() {
        return Ok(());
    }
    Err(std::io::Error::other(String::from_utf8_lossy(&done.stderr).into_owned()))
}
