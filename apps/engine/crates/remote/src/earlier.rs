//! The engine that servers had before this one, which ran on Node.js. It belongs
//! to nobody and never ends by itself, and as long as it runs its projects cannot
//! be taken over. Can be deleted together with the crate `import`.

use crate::{home::Home, is_hex, is_token};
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

/// On the first start the Node runtime used "daemon". After an in-place
/// upgrade the replacement kept "handoff" in its arguments for its lifetime.
/// Check the whole invocation before offering to signal it. On macOS ps joins
/// the arguments with spaces, which may also occur in the home directory.
fn is_supervisor(line: &str, root: &str, separator: char) -> bool {
    if !line.starts_with(root) {
        return false;
    }
    let node = format!("/backend/node/bin/node{separator}{root}/clients/");
    let Some((installation, args)) = line.split_once(&node) else { return false };
    let Some(tag) = installation.strip_prefix(&format!("{root}/runtimes/runtime-")) else {
        return false;
    };
    let Some((client, args)) = args.split_once(&format!("/runtime.js{separator}")) else {
        return false;
    };
    let Some((mode, args)) = args.split_once(separator) else { return false };
    let Some(version) = args.strip_prefix(&format!("{root}{separator}{installation}{separator}"))
    else {
        return false;
    };
    matches!(mode, "daemon" | "handoff")
        && is_token(client)
        && version.len() == 40
        && is_hex(version)
        && !tag.contains(['/', separator])
        && tag.split('-').any(|part| part == version)
}

impl Earlier {
    /// Only the home of a release has one. Development had others, and starts empty.
    pub fn of(home: &Home) -> Option<Self> {
        let beside = home.path().parent()?;
        let is_release = home.path().ends_with(".elevenex/server");
        let root = beside.join("desktop-remote");
        (is_release && root.is_dir()).then_some(Self { root })
    }

    /// Only this user's processes. Another user can use the same arguments.
    pub async fn running(&self) -> Option<u32> {
        #[cfg(target_os = "linux")]
        {
            let root = self.root.clone();
            tokio::task::spawn_blocking(move || {
                use std::{fs, io::Read, os::unix::fs::MetadataExt};
                let root = root.to_str()?;
                let user = fs::metadata("/proc/self").ok()?.uid();
                let mut processes = fs::read_dir("/proc").ok()?.flatten();
                // The old runtime limited its socket path to 100 bytes. Unrelated
                // commands can be several megabytes long.
                const LIMIT: u64 = 4096;
                let mut line = String::new();
                processes.find_map(|entry| {
                    let id = entry.file_name().to_str()?.parse().ok()?;
                    if entry.metadata().ok()?.uid() != user {
                        return None;
                    }
                    line.clear();
                    let mut file = fs::File::open(entry.path().join("cmdline")).ok()?.take(LIMIT);
                    if file.read_to_string(&mut line).ok()? == LIMIT as usize {
                        return None;
                    }
                    is_supervisor(line.strip_suffix('\0')?, root, '\0').then_some(id)
                })
            })
            .await
            .ok()?
        }
        #[cfg(not(target_os = "linux"))]
        {
            let root = self.root.to_str()?;
            let list =
                Command::new("ps").args(["-xww", "-o", "pid=,command="]).output().await.ok()?;
            String::from_utf8_lossy(&list.stdout).lines().find_map(|line| {
                let (id, command) = line.trim_start().split_once(char::is_whitespace)?;
                let id = id.parse().ok()?;
                is_supervisor(command.trim_start(), root, ' ').then_some(id)
            })
        }
    }

    pub async fn stop(&self, id: u32) -> Result<()> {
        // An update only authorizes stopping the one we asked about.
        if self.running().await != Some(id) {
            return Ok(());
        }
        // Every shell can do it, and not every system has a program for it.
        let mut kill = Command::new("sh");
        kill.args(["-c", "kill -TERM \"$1\"", "sh", &id.to_string()]);
        let _ = kill.stdin(Stdio::null()).stderr(Stdio::null()).status().await;
        let deadline = Instant::now() + PATIENCE;
        while self.running().await == Some(id) {
            if Instant::now() > deadline {
                return Err(Error::unavailable(format!(
                    "The earlier version of Elevenex on this server does not stop. End its process {id}, then connect again."
                ))
                .code("engine-failed"));
            }
            sleep(Duration::from_millis(100)).await;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_both_launchers_but_not_a_bridge_or_another_script() {
        let root = "/home/a user/.elevenex/desktop-remote";
        let revision = "a".repeat(40);
        let installation = format!("{root}/runtimes/runtime-pr-19-{revision}-linux-arm64");
        let node = format!("{installation}/backend/node/bin/node");
        let script = format!("{root}/clients/{}/runtime.js", "b".repeat(64));
        for separator in ['\0', ' '] {
            let line = |script: &str, mode: &str| {
                [node.as_str(), script, mode, root, &installation, &revision]
                    .join(&separator.to_string())
            };
            let matches = |command: &str| is_supervisor(command, root, separator);
            assert!(matches(&line(&script, "daemon")));
            assert!(matches(&line(&script, "handoff")));
            assert!(!matches(&line(&script, "bridge")));
            assert!(!matches(&line("/tmp/runtime.js", "handoff")));
            assert!(!matches(&format!("sh -c {}", line(&script, "daemon"))));
            assert!(!matches(&format!("{}{separator}extra", line(&script, "handoff"))));
        }
    }

    #[tokio::test]
    #[allow(clippy::unwrap_used)]
    async fn it_is_found_by_its_folder_and_ends_when_it_is_told() {
        let folder = testkit::folder().unwrap();
        // macOS names its temporary folder by a link.
        let folder = folder.path().canonicalize().unwrap();
        let home = |name: &str| Home::at(folder.join(name).join(".elevenex/server"));
        let (ours, other) = (home("our home"), home("other"));
        assert!(Earlier::of(&ours).is_none());
        let start = |home: &Home, mode: &str| {
            let root = home.path().with_file_name("desktop-remote");
            let revision = "a".repeat(40);
            let installation = root.join(format!("runtimes/runtime-{revision}-linux-arm64"));
            let node = installation.join("backend/node/bin/node");
            let script = root.join("clients").join("b".repeat(64)).join("runtime.js");
            std::fs::create_dir_all(script.parent().unwrap()).unwrap();
            std::fs::create_dir_all(node.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink("/bin/sh", &node).unwrap();
            std::fs::write(
                &script,
                "trap 'exit 0' TERM\necho ready\nwhile :; do sleep 0.05; done\n",
            )
            .unwrap();
            let mut command = Command::new(node);
            command.arg(script).arg(mode).arg(root).arg(installation).arg(revision);
            command.stdout(Stdio::piped());
            command.kill_on_drop(true).spawn().unwrap()
        };
        let (mut one, mut two) = (start(&ours, "handoff"), start(&other, "daemon"));
        let earlier = Earlier::of(&ours).unwrap();
        // Wait for the process to install its signal handler before sending anything.
        use tokio::io::AsyncReadExt;
        one.stdout.take().unwrap().read_exact(&mut [0; 6]).await.unwrap();
        let id = one.id().unwrap();
        assert_eq!(earlier.running().await, Some(id));
        earlier.stop(two.id().unwrap()).await.unwrap();
        assert_eq!(earlier.running().await, Some(id), "approval was for another process");
        // A process that nobody has waited for keeps its number, but not its command line.
        earlier.stop(id).await.unwrap();
        let ended = tokio::time::timeout(Duration::from_secs(5), one.wait()).await.unwrap();
        assert!(ended.unwrap().success());
        assert_eq!(earlier.running().await, None);
        assert!(two.try_wait().unwrap().is_none(), "that one belongs to somebody else");
        two.kill().await.unwrap();
    }
}
