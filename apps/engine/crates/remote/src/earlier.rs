//! The engine that servers had before this one, which ran on Node.js. It belongs
//! to nobody and never ends by itself, and as long as it runs its projects cannot
//! be taken over. Can be deleted together with the crate `import`.

use crate::home::Home;
use base::{Error, Result};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    process::Command,
    time::{Instant, sleep},
};

/// It stops its agents and terminals first.
const PATIENCE: Duration = Duration::from_secs(30);

pub struct Earlier {
    root: PathBuf,
}

impl Earlier {
    /// Only the home of a release has one. Development had others, and starts empty.
    pub fn of(home: &Home) -> Option<Self> {
        let beside = home.path().parent()?;
        let is_release = home.path().ends_with(".elevenex/server");
        let root = beside.join("desktop-remote");
        (is_release && root.is_dir()).then_some(Self { root })
    }

    /// The process that keeps it running, known by its whole command line:
    /// `<node> <script> daemon <root> <installation> <version>`. One of another
    /// user can say the same, and could not be stopped.
    pub async fn running(&self) -> Option<u32> {
        let root = self.root.to_str()?;
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::MetadataExt;
            let user = std::fs::metadata("/proc/self").ok()?.uid();
            let processes = std::fs::read_dir("/proc").ok()?.flatten();
            let own = processes.filter(|entry| entry.metadata().is_ok_and(|of| of.uid() == user));
            own.filter_map(|entry| entry.file_name().to_str()?.parse().ok()).find(|id: &u32| {
                let line = std::fs::read(format!("/proc/{id}/cmdline")).unwrap_or_default();
                let mut arguments = line.split(|byte| *byte == 0).skip(2);
                arguments.next() == Some(b"daemon") && arguments.next() == Some(root.as_bytes())
            })
        }
        #[cfg(not(target_os = "linux"))]
        {
            let list = Command::new("ps").args(["-xww", "-o", "pid=,command="]).output().await;
            let list = String::from_utf8_lossy(&list.ok()?.stdout).into_owned();
            let ours = format!(" daemon {root} ");
            let line = list.lines().find(|line| line.contains(&ours))?;
            line.split_whitespace().next()?.parse().ok()
        }
    }

    pub async fn stop(&self) -> Result<()> {
        let deadline = Instant::now() + PATIENCE;
        let mut told = None;
        while let Some(id) = self.running().await {
            if Instant::now() > deadline {
                return Err(Error::unavailable(format!(
                    "The earlier version of Elevenex on this server does not stop. End its process {id}, then connect again."
                ))
                .code("engine-failed"));
            }
            if told != Some(id) {
                told = Some(id);
                // Every shell can do it, and not every system has a program for it.
                let mut kill = Command::new("sh");
                kill.args(["-c", "kill -TERM \"$1\"", "sh", &id.to_string()]);
                let _ = kill.stdin(Stdio::null()).stderr(Stdio::null()).status().await;
            }
            sleep(Duration::from_millis(100)).await;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[allow(clippy::unwrap_used)]
    async fn it_is_found_by_its_folder_and_ends_when_it_is_told() {
        let folder = testkit::folder().unwrap();
        // macOS names its temporary folder by a link.
        let folder = folder.path().canonicalize().unwrap();
        let home = |name: &str| Home::at(folder.join(name).join(".elevenex/server"));
        let (ours, other) = (home("ours"), home("other"));
        assert!(Earlier::of(&ours).is_none());
        let root = |home: &Home| home.path().with_file_name("desktop-remote");
        for home in [&ours, &other] {
            std::fs::create_dir_all(root(home)).unwrap();
        }
        let script = folder.join("runtime.js");
        std::fs::write(&script, "trap 'exit 0' TERM\nwhile :; do sleep 0.05; done\n").unwrap();
        let start = |home: &Home| {
            let mut command = Command::new("/bin/sh");
            command.arg(&script).arg("daemon").arg(root(home)).args(["installation", "version"]);
            command.kill_on_drop(true).spawn().unwrap()
        };
        let (mut one, mut two) = (start(&ours), start(&other));
        let earlier = Earlier::of(&ours).unwrap();
        while earlier.running().await != one.id() {
            sleep(Duration::from_millis(10)).await;
        }
        // A process that nobody has waited for keeps its number, but not its command line.
        let (stopped, ended) = tokio::join!(earlier.stop(), one.wait());
        stopped.unwrap();
        assert!(ended.unwrap().success());
        assert_eq!(earlier.running().await, None);
        assert!(two.try_wait().unwrap().is_none(), "that one belongs to somebody else");
    }
}
