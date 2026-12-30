//! Running `git status` as cheaply as the repository allows.
//!
//! Git keeps two things in its index that make a scan fast: the last known
//! file times and a cache of folders without new files. It can only save them
//! by locking and rewriting the index, and the engine must not do that to a
//! checkout an agent works in. So for a large checkout we keep a copy of the
//! index next to the original and let Git save both there.
//!
//! On Linux with 50 000 files this takes a scan from 41 to 17 ms, and more on
//! slower disks. On Windows Git reads whole folders at once and the copy gains
//! nothing, so it is not made.

use crate::{Worktree, call::Call, refs::Stamp, repository::blocking};
use base::{Context, Kind, Result};
use parking_lot::Mutex;
use std::{
    fs::File,
    path::Path,
    time::{Duration, SystemTime},
};

/// How this checkout is best scanned. Settled once per engine run.
pub(crate) struct Plan {
    monitor: Monitor,
    /// Only probe folder times when a scan would rely on them. Settled where the person says so.
    untracked_cache: Option<tokio::sync::OnceCell<bool>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Monitor {
    Off,
    /// Git's own background process, if the user runs it.
    Builtin,
    /// A program such as Watchman, named by the user.
    Hook,
}

/// Which version of the index was seen last, and which one the copy is of.
#[derive(Default)]
pub(crate) struct Copied(Mutex<(Option<Stamp>, Option<Stamp>)>);

/// About ten thousand files. Below, a scan is as fast as starting Git.
const LARGE_INDEX: u64 = 1024 * 1024;

impl Worktree {
    /// Prepare a `status` call. The second value says that it uses the copy.
    pub(crate) async fn scan(&self, args: Vec<&'static str>) -> Result<(Call, bool)> {
        let index = self.git_dir.join("index");
        let found = blocking({
            let index = index.clone();
            move || Ok(Stamp::read(&index))
        })
        .await?;
        let call = whole_folders(self.read(args));
        let Some(stamp) = found.filter(|stamp| stamp.size >= LARGE_INDEX) else {
            return Ok((call.config("core.fsmonitor=false"), false));
        };
        let plan = self.plan().await?;
        let call = plan.monitor_setting(self, call).await;
        if cfg!(windows) || !self.own.copied.should_copy(stamp) {
            return Ok((call, false));
        }
        // The private index is optional. Read-only Git folders, a full disk
        // or a racing index replacement must not prevent a normal status.
        let Ok(folder) = self.private_folder().await else {
            self.abandon_copy();
            return Ok((call, false));
        };
        let copy = folder.join("status-index");
        if !self.own.copied.is_current(stamp)
            || !tokio::fs::try_exists(&copy).await.unwrap_or(false)
        {
            let to = copy.clone();
            if blocking(move || copy_index(&index, &to)).await.is_err() {
                self.abandon_copy();
                return Ok((call, false));
            }
            self.own.copied.0.lock().1 = Some(stamp);
        }
        let cache = self.trusts_folder_times().await?;
        let call = call
            .config(format!("core.untrackedCache={cache}"))
            // The cache serves `--untracked-files=all` only when that is the default.
            .config("status.showUntrackedFiles=all")
            .config("core.splitIndex=false")
            .env("GIT_INDEX_FILE", copy)
            .env("GIT_OPTIONAL_LOCKS", "1");
        Ok((call, true))
    }

    /// Whether the time of a folder says that something in it came or went. Not if the person has
    /// told Git otherwise.
    pub(crate) async fn trusts_folder_times(&self) -> Result<bool> {
        let Some(allowed) = &self.plan().await?.untracked_cache else { return Ok(false) };
        let probe = || async {
            let folder = self.private_folder().await?;
            let root = self.root.clone();
            blocking(move || Ok(has_reliable_folder_times(&root, &folder))).await
        };
        // Not remembered if there is no room for our folder just now.
        Ok(allowed.get_or_try_init(probe).await.copied().unwrap_or(false))
    }

    /// The copy did not work out. Scan without it until the index has settled
    /// again.
    pub(crate) fn abandon_copy(&self) {
        *self.own.copied.0.lock() = (None, None);
    }

    async fn plan(&self) -> Result<&Plan> {
        self.own.plan.get_or_try_init(|| self.make_plan()).await
    }

    async fn make_plan(&self) -> Result<Plan> {
        let (mut monitor, mut allowed, mut sure) = (Monitor::Off, true, false);
        let pattern = r"^core\.(fsmonitor|untrackedcache)$";
        // Nothing set is exit code 1 with no output.
        let (_, found) =
            self.read(["config", "-z", "--get-regexp", pattern]).output(64 * 1024).await?;
        for setting in found.split(|byte| *byte == 0) {
            let text = String::from_utf8_lossy(setting);
            let (key, value) = text.split_once('\n').unwrap_or((&text, "true"));
            let value = value.to_ascii_lowercase();
            let on = matches!(value.as_str(), "true" | "yes" | "on" | "1");
            let off = matches!(value.as_str(), "" | "false" | "no" | "off" | "0");
            match key {
                "core.fsmonitor" if on => monitor = Monitor::Builtin,
                "core.fsmonitor" if off => monitor = Monitor::Off,
                "core.fsmonitor" => monitor = Monitor::Hook,
                "core.untrackedcache" => (allowed, sure) = (!off, on),
                _ => {}
            }
        }
        // `true` is for those who have run `git update-index --test-untracked-cache`. Then a
        // checkout on another disk than its Git directory, which we cannot probe, is fast as well.
        let settled = sure.then_some(true);
        let untracked_cache =
            (allowed && cfg!(unix)).then(|| tokio::sync::OnceCell::new_with(settled));
        Ok(Plan { monitor, untracked_cache })
    }

    /// Settings a change needs so that it does not start Git's file monitor:
    /// the process would be ended together with the command.
    pub(crate) async fn without_new_monitor(&self, call: Call) -> Result<Call> {
        Ok(self.plan().await?.monitor_setting(self, call).await)
    }
}

/// Let Git for Windows read folders instead of asking about every file, which
/// is ten times faster. Its installer turns this on; other builds may not.
pub(crate) fn whole_folders(call: Call) -> Call {
    if cfg!(windows) { call.config("core.fscache=true") } else { call }
}

impl Plan {
    /// Use a monitor the user already runs, and never start one.
    async fn monitor_setting(&self, worktree: &Worktree, call: Call) -> Call {
        let use_it = match self.monitor {
            Monitor::Off => false,
            Monitor::Hook => true,
            Monitor::Builtin => {
                let git_dir = worktree.git_dir.clone();
                blocking(move || Ok(is_monitored(&git_dir))).await.unwrap_or(false)
            }
        };
        if use_it { call } else { call.config("core.fsmonitor=false") }
    }
}

impl Copied {
    /// Filling the cache costs more than a plain scan, so it only pays for an
    /// index that is still the same at the next scan.
    fn should_copy(&self, stamp: Stamp) -> bool {
        self.0.lock().0.replace(stamp) == Some(stamp)
    }
    fn is_current(&self, stamp: Stamp) -> bool {
        self.0.lock().1 == Some(stamp)
    }
}

/// Copy an index that Git may replace at any moment.
///
/// The copy keeps the original's time. Git distrusts entries as new as the
/// index itself, and a later time would hide an edit made in the same instant.
pub(crate) fn copy_index(from: &Path, to: &Path) -> Result<()> {
    let failed = "The state of the worktree could not be copied.";
    let temporary = to.with_extension("new");
    for _ in 0..5 {
        let before = Stamp::read(from);
        std::fs::copy(from, &temporary).context(Kind::Internal, failed)?;
        let Some(stamp) = before.filter(|_| Stamp::read(from) == before) else { continue };
        let modified = stamp.modified.unwrap_or(SystemTime::UNIX_EPOCH);
        File::options()
            .write(true)
            .open(&temporary)
            .and_then(|file| file.set_modified(modified))
            .and_then(|()| std::fs::rename(&temporary, to))
            .context(Kind::Internal, failed)?;
        return Ok(());
    }
    Err(base::Error::conflict("The worktree is changing too quickly. Try again.")
        .code("git-locked"))
}

/// Whether adding and removing a file changes the time of its folder, which
/// Git's cache relies on and some network disks do not do.
fn has_reliable_folder_times(root: &Path, private: &Path) -> bool {
    // Tried in our own folder. That says something only about the same disk.
    if !on_same_disk(root, private) {
        return false;
    }
    let folder = private.join("probe");
    let file = folder.join("file");
    let old = SystemTime::now() - Duration::from_secs(3600);
    let time = || std::fs::metadata(&folder)?.modified();
    // The disk may store the time less precisely, so compare what it kept.
    let reset = || {
        File::open(&folder)?.set_modified(old)?;
        time()
    };
    let probe = || {
        std::fs::create_dir_all(&folder)?;
        let before = reset()?;
        File::create(&file)?;
        let added = time()? != before;
        let before = reset()?;
        std::fs::remove_file(&file)?;
        Ok::<_, std::io::Error>(added && time()? != before)
    };
    let reliable = probe().unwrap_or(false);
    let _ = std::fs::remove_dir_all(&folder);
    reliable
}

#[cfg(unix)]
fn on_same_disk(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let disk = |path: &Path| std::fs::metadata(path).ok().map(|found| found.dev());
    disk(a).is_some() && disk(a) == disk(b)
}
#[cfg(not(unix))]
fn on_same_disk(_: &Path, _: &Path) -> bool {
    false
}

/// Whether Git's file monitor answers for this worktree.
#[cfg(unix)]
fn is_monitored(git_dir: &Path) -> bool {
    std::os::unix::net::UnixStream::connect(git_dir.join("fsmonitor--daemon.ipc")).is_ok()
}
#[cfg(windows)]
fn is_monitored(git_dir: &Path) -> bool {
    let name = git_dir.join("fsmonitor--daemon.ipc").to_string_lossy().replacen(':', "_", 1);
    // Looking the pipe up by name would connect to it.
    std::fs::read_dir(r"\\.\pipe\").is_ok_and(|pipes| {
        pipes.flatten().any(|pipe| pipe.file_name().to_string_lossy().eq_ignore_ascii_case(&name))
    })
}
