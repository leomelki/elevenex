//! The Node supervisor of a Windows server used the same command under Task
//! Scheduler and WMI, with a different mode when nobody was signed in.

use crate::{home::Home, start::powershell};
use base::{Error, Result};
use std::path::PathBuf;

pub struct Earlier {
    root: PathBuf,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Owner {
    pid: u32,
    started: u64,
}

impl Earlier {
    pub fn of(home: &Home) -> Option<Self> {
        let root = home.path().with_file_name("desktop-remote");
        (home.path().ends_with("Elevenex/server") && root.join("data/elevenex.db").is_file())
            .then_some(Self { root })
    }

    async fn inspect(&self, approved: Option<Owner>) -> Option<String> {
        let root = self.root.to_str()?;
        let environment = [
            ("ELEVENEX_EARLIER", root.strip_prefix(r"\\?\").unwrap_or(root).to_owned()),
            (
                "ELEVENEX_APPROVED",
                approved
                    .map_or_else(String::new, |owner| format!("{} {}", owner.pid, owner.started)),
            ),
        ];
        powershell(include_str!("earlier_windows.ps1"), &environment).await
    }

    pub async fn running(&self) -> Option<Owner> {
        let answer = self.inspect(None).await?;
        let (pid, started) = answer.trim().split_once(' ')?;
        Some(Owner { pid: pid.parse().ok()?, started: started.parse().ok()? })
    }

    pub async fn stop(&self, owner: Owner) -> Result<()> {
        // The old /handoff requires a Node replacement and retains the supervisor.
        // Its host.js also shuts the backend down when its supervisor's IPC pipe
        // closes. Only the supervisor is ended. SQLite guards the final handoff.
        self.inspect(Some(owner)).await.map(drop).ok_or_else(|| {
            Error::unavailable(format!(
                "The earlier version of Elevenex on this server could not be stopped. \
                 Check its process {} in Task Manager, then connect again.",
                owner.pid
            ))
            .code("engine-failed")
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, time::Duration};
    use tokio::{process::Command, time::timeout};

    #[tokio::test]
    #[allow(clippy::unwrap_used)]
    async fn only_the_approved_supervisor_is_stopped() {
        let folder = testkit::named("earlier é [x] ").unwrap();
        let home = Home::at(folder.path().join("Elevenex/server"));
        let root = home.path().with_file_name("desktop-remote");
        fs::create_dir_all(root.join("data")).unwrap();
        fs::write(root.join("data/elevenex.db"), "").unwrap();
        let earlier = Earlier::of(&home).unwrap();
        let dev = Home::at(home.path().with_file_name("server-dev").join("checkout"));
        assert!(Earlier::of(&dev).is_none());

        let version = "a".repeat(40);
        let runtime = root.join("runtimes").join(format!("runtime-{version}-windows-x64"));
        let node = runtime.join(r"backend\node\node.exe");
        let script = root.join("clients").join("b".repeat(64)).join("runtime.js");
        fs::create_dir_all(script.parent().unwrap()).unwrap();
        fs::create_dir_all(node.parent().unwrap()).unwrap();
        fs::write(&script, "setInterval(() => {}, 1000)").unwrap();
        let installed =
            Command::new("node").args(["-p", "process.execPath"]).output().await.unwrap();
        assert!(installed.status.success());
        fs::copy(String::from_utf8(installed.stdout).unwrap().trim(), &node).unwrap();
        let start = |mode: &str| {
            Command::new(&node)
                .arg(&script)
                .arg(mode)
                .arg(&root)
                .arg(&runtime)
                .arg(&version)
                .current_dir(&root)
                .kill_on_drop(true)
                .spawn()
                .unwrap()
        };
        let mut bridge = start("bridge");
        for mode in ["daemon", "daemon-background"] {
            let mut supervisor = start(mode);
            let owner = earlier.running().await.unwrap();
            assert_eq!(Some(owner.pid), supervisor.id());
            earlier.stop(Owner { started: owner.started - 1, ..owner }).await.unwrap();
            assert!(supervisor.try_wait().unwrap().is_none());
            earlier.stop(owner).await.unwrap();
            timeout(Duration::from_secs(5), supervisor.wait()).await.unwrap().unwrap();
            assert!(bridge.try_wait().unwrap().is_none());
        }
        assert!(earlier.running().await.is_none());
        bridge.kill().await.unwrap();
    }
}
