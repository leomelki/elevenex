//! Starting an engine that outlives whoever starts it.

use crate::{
    home::{Home, Version},
    key::Key,
    reach::Place,
};
use base::{Context, Error, Kind, Result};
use std::{fs::File, time::Duration};
use tokio::{
    process::Child,
    time::{Instant, sleep, timeout},
};

/// It opens its data and brings that up to date first.
const PATIENCE: Duration = Duration::from_secs(60);

/// Returns when an engine answers. Whoever comes second finds the one of the first.
pub async fn start(home: &Home, version: &Version, place: &Place, key: &Key) -> Result<()> {
    let _starting = timeout(PATIENCE, lock(home)).await.map_err(|_| late())??;
    if place.connect(key).await?.is_some() {
        return Ok(());
    }
    let _ = std::fs::remove_file(home.run("failed"));
    let mut child = launch(home, version).await?;
    let deadline = Instant::now() + PATIENCE;
    loop {
        if place.connect(key).await?.is_some() {
            return Ok(());
        }
        // On Windows something else may start it, and only this tells.
        let ended = child.as_mut().is_some_and(|child| !matches!(child.try_wait(), Ok(None)));
        match std::fs::read_to_string(home.run("failed")) {
            Ok(reason) if !reason.is_empty() => {
                return Err(Error::unavailable(reason).code("engine-failed"));
            }
            _ if ended => {
                return Err(Error::unavailable("The engine stopped while it was starting.")
                    .code("engine-failed"));
            }
            _ if Instant::now() > deadline => return Err(late()),
            _ => sleep(Duration::from_millis(10)).await,
        }
    }
}

fn late() -> Error {
    Error::timeout("The engine on this machine did not start in time.").code("engine-failed")
}

async fn lock(home: &Home) -> Result<File> {
    let path = home.run("starting");
    let locked = tokio::task::spawn_blocking(move || {
        let file = File::options().create(true).truncate(false).write(true).open(path)?;
        file.lock()?;
        Ok::<_, std::io::Error>(file)
    });
    let locked = locked.await.context(Kind::Internal, "The engine could not be started.")?;
    locked.context(Kind::Unavailable, "The engine could not be started.")
}

fn cannot() -> &'static str {
    "The engine could not be started on this machine."
}

/// The plain way: a child with nothing of ours, in a group of its own.
fn child(home: &Home, version: &Version) -> Result<Child> {
    use std::process::Stdio;
    let mut command = tokio::process::Command::new(home.program(version));
    command
        .arg("serve")
        .current_dir(home.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // They describe a connection that ends long before the engine does.
    for name in ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "SSH_ASKPASS"] {
        command.env_remove(name);
    }
    #[cfg(unix)]
    command.process_group(0).env("SSH_AUTH_SOCK", home.run("agent.sock"));
    #[cfg(windows)]
    command.creation_flags(windows::DETACHED);
    command.spawn().context(Kind::Unavailable, cannot())
}

#[cfg(unix)]
async fn launch(home: &Home, version: &Version) -> Result<Option<Child>> {
    child(home, version).map(Some)
}

#[cfg(windows)]
async fn launch(home: &Home, version: &Version) -> Result<Option<Child>> {
    // Whatever sshd starts ends with the connection.
    if std::env::var_os("SSH_CONNECTION").is_none() {
        return child(home, version).map(Some);
    }
    if windows::signed_in().await {
        windows::on_the_desktop(home, version).await?;
    } else {
        windows::in_the_background(home, version).await?;
    }
    Ok(None)
}

#[cfg(windows)]
pub(crate) use windows::powershell;
#[cfg(windows)]
pub use windows::{forget, signed_in};

/// sshd runs its programs in session 0, which has no screen, and in a job that
/// ends with the connection. Somebody else has to start the engine.
#[cfg(windows)]
mod windows {
    use super::{Home, Version, cannot};
    use base::{Error, Result};
    use std::{ffi::OsStr, path::PathBuf, time::Duration};

    pub const DETACHED: u32 = 0x0000_0200 | 0x0800_0000;

    fn system(program: &str) -> PathBuf {
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
        PathBuf::from(root).join("System32").join(program)
    }

    /// What a program of the system printed. `None` if it failed.
    async fn ask<S: AsRef<OsStr>>(
        program: &str,
        args: &[S],
        environment: &[(&str, String)],
    ) -> Option<String> {
        let mut command = tokio::process::Command::new(system(program));
        command.args(args).envs(environment.iter().map(|(name, value)| (name, value)));
        command.creation_flags(DETACHED).stdin(std::process::Stdio::null()).kill_on_drop(true);
        let done =
            tokio::time::timeout(Duration::from_secs(30), command.output()).await.ok()?.ok()?;
        done.status.success().then(|| String::from_utf8_lossy(&done.stdout).into_owned())
    }

    pub(crate) async fn powershell(script: &str, environment: &[(&str, String)]) -> Option<String> {
        let args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script];
        ask(r"WindowsPowerShell\v1.0\powershell.exe", &args, environment).await
    }

    /// Whether this account has a desktop, also a locked or disconnected one:
    /// any of its programs in another session than the services. If that cannot
    /// be found out, the scheduler is asked, which says more.
    pub async fn signed_in() -> bool {
        let Some(account) = ask::<&str>("whoami.exe", &[], &[]).await else { return true };
        let user = format!("USERNAME eq {}", account.trim());
        let filter = ["/FI", &user, "/FI", "SESSION ne 0", "/FO", "CSV", "/NH"];
        let programs = ask("tasklist.exe", &filter, &[]).await;
        // Without any it prints a sentence in the language of the system.
        programs.is_none_or(|programs| programs.lines().any(|line| line.starts_with('"')))
    }

    /// Homes of different installations and users have tasks of their own.
    fn task(home: &Home) -> String {
        let place = base::digest_hex([home.path().as_os_str().as_encoded_bytes()]);
        format!("Elevenex engine {}", &place[..16])
    }

    pub async fn forget(home: &Home) {
        ask("schtasks.exe", &["/Delete", "/F", "/TN", &task(home)], &[]).await;
    }

    /// The scheduler starts it on the desktop of whoever is signed in, so that
    /// apps can show windows. Registering the task again changes nothing for
    /// an engine it started before.
    pub async fn on_the_desktop(home: &Home, version: &Version) -> Result<()> {
        let failed = || Error::unavailable(cannot()).code("engine-failed");
        let known =
            ask("whoami.exe", &["/user", "/fo", "csv", "/nh"], &[]).await.ok_or_else(failed)?;
        let sid = known.trim().rsplit(',').next().map(|sid| sid.trim_matches('"').to_owned());
        let sid = sid.filter(|sid| sid.starts_with("S-1-")).ok_or_else(failed)?;
        let name = task(home);
        let xml = |text: &str| {
            text.replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;")
                .replace('"', "&quot;")
        };
        // `conhost --headless` keeps a console window from opening.
        let task = format!(
            r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<Principals><Principal id="A"><UserId>{sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings><MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings>
<Actions Context="A"><Exec><Command>{}</Command><Arguments>--headless {}</Arguments><WorkingDirectory>{}</WorkingDirectory></Exec></Actions>
</Task>"#,
            xml(&system("conhost.exe").to_string_lossy()),
            xml(&format!("\"{}\" serve", home.program(version).display())),
            xml(&home.path().to_string_lossy()),
        );
        let file = home.run("task.xml");
        let mut bytes = vec![0xff, 0xfe];
        bytes.extend(task.encode_utf16().flat_map(u16::to_le_bytes));
        std::fs::write(&file, bytes)?;
        let path = file.to_string_lossy().into_owned();
        ask("schtasks.exe", &["/Create", "/F", "/TN", &name, "/XML", &path], &[])
            .await
            .ok_or_else(failed)?;
        ask("schtasks.exe", &["/Run", "/TN", &name], &[]).await.ok_or_else(failed)?;
        Ok(())
    }

    /// Nobody is signed in: WMI starts it outside the job of sshd. Without a
    /// screen apps cannot be shown, and everything else works.
    pub async fn in_the_background(home: &Home, version: &Version) -> Result<()> {
        const SCRIPT: &str = "$ErrorActionPreference='Stop'; \
            $r=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments \
            @{CommandLine=$env:ELEVENEX_LINE;CurrentDirectory=$env:ELEVENEX_FOLDER}; \
            if ($r.ReturnValue -ne 0) { exit 1 }";
        let environment = [
            (
                "ELEVENEX_LINE",
                format!("\"{}\" serve --background", home.program(version).display()),
            ),
            ("ELEVENEX_FOLDER", home.path().to_string_lossy().into_owned()),
        ];
        let started = powershell(SCRIPT, &environment).await;
        started.map(drop).ok_or_else(|| Error::unavailable(cannot()).code("engine-failed"))
    }
}
