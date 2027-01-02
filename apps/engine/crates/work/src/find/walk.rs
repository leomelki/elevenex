//! Looking for repositories below the home folder. Near folders come first, so
//! that what the limits cut off is what is hidden deepest.

use super::place::{Marked, marked};
use std::{
    fs::DirEntry,
    path::{Path, PathBuf},
    time::Instant,
};

/// Of folders below the home folder. `~/work/client/team/repository` is four.
const DEEPEST: usize = 6;
const MOST_FOLDERS: usize = 60_000;
/// What one folder may hold. Nobody keeps projects among more.
const MOST_ENTRIES: usize = 4_000;
const MOST_FOUND: usize = 1_000;
/// More would only make the computer slow for everybody else.
const THREADS: usize = 4;

/// Full of folders, and of other people's repositories.
pub(super) const SKIPPED: &[&str] = &[
    "node_modules",
    "bower_components",
    "vendor",
    "target",
    "dist",
    "build",
    "out",
    "obj",
    "venv",
    "virtualenv",
    "site-packages",
    "__pycache__",
    "pods",
    "deriveddata",
    "appdata",
    "anaconda3",
    "miniconda3",
    "miniforge3",
    "elevenex-tests",
];

pub(super) struct Walk<'a> {
    pub home: &'a Path,
    /// Below the home folder: what is not even opened.
    pub guarded: &'a [&'a str],
    /// Folders of ours, which hold checkouts.
    pub own: &'a [PathBuf],
    pub until: Instant,
    /// Nobody waits for it any more.
    pub over: &'a (dyn Fn() -> bool + Sync),
}

/// What one thread read.
#[derive(Default)]
struct Part {
    repositories: Vec<PathBuf>,
    folders: Vec<PathBuf>,
    cut: bool,
}

#[derive(Debug, Default)]
pub(super) struct Walked {
    pub repositories: Vec<PathBuf>,
    pub folders: usize,
    /// A limit ended it.
    pub cut: bool,
}

impl Walk<'_> {
    /// One level after the other, so that each folder is read once and several
    /// can be at the same time: nearly all of this is waiting for the system.
    pub fn run(&self) -> Walked {
        let mut walked = Walked::default();
        let mut level = vec![self.home.to_path_buf()];
        for depth in 0..=DEEPEST {
            let full = walked.repositories.len() >= MOST_FOUND;
            let room = if full { 0 } else { MOST_FOLDERS.saturating_sub(walked.folders) };
            walked.cut |= level.len() > room;
            level.truncate(room);
            walked.folders += level.len();
            let share = level.len().div_ceil(THREADS).max(1);
            let read: Vec<_> = std::thread::scope(|scope| {
                let parts =
                    level.chunks(share).map(|part| scope.spawn(move || self.read(part, depth)));
                let parts: Vec<_> = parts.collect();
                parts.into_iter().filter_map(|part| part.join().ok()).collect()
            });
            level.clear();
            for part in read {
                walked.repositories.extend(part.repositories);
                walked.cut |= part.cut;
                level.extend(part.folders);
            }
            if walked.cut || level.is_empty() {
                break;
            }
        }
        walked.repositories.truncate(MOST_FOUND);
        walked
    }

    fn read(&self, folders: &[PathBuf], depth: usize) -> Part {
        let mut part = Part::default();
        let disk = disk(self.home);
        for folder in folders {
            if Instant::now() >= self.until || (self.over)() {
                part.cut = true;
                break;
            }
            let Ok(entries) = std::fs::read_dir(folder) else { continue };
            let (mut inside, mut has_marker) = (Vec::new(), false);
            for entry in entries.take(MOST_ENTRIES).flatten() {
                // Settings kept in a repository do not make a project of the home folder.
                if depth > 0 && entry.file_name() == ".git" {
                    has_marker = true;
                    break;
                }
                if depth < DEEPEST && self.is_worth(&entry, depth) && disk == disk_of(&entry) {
                    inside.push(entry.path());
                }
            }
            match if has_marker { marked(folder) } else { Marked::No } {
                // What is inside belongs to it.
                Marked::Repository => part.repositories.push(folder.clone()),
                Marked::Worktree(_) | Marked::Other => {}
                Marked::No => part.folders.append(&mut inside),
            }
        }
        part
    }

    fn is_worth(&self, entry: &DirEntry, depth: usize) -> bool {
        // Links are not folders here, and neither are junctions.
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) || is_hidden(entry) {
            return false;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else { return false };
        let is = |other: &&str| name.eq_ignore_ascii_case(other);
        !name.starts_with('.')
            && !SKIPPED.iter().any(&is)
            && !(depth == 0 && self.guarded.iter().any(is))
            && !self.own.iter().any(|own| *own == entry.path())
    }
}

/// AppData, recovery folders and the like, and folders that are somewhere on the
/// network until they are opened.
#[cfg(windows)]
fn is_hidden(entry: &DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    const HIDDEN: u32 = 0x2;
    const OFFLINE: u32 = 0x1000;
    const RECALL_ON_OPEN: u32 = 0x4_0000;
    // Comes with the listing, so it costs nothing.
    entry
        .metadata()
        .is_ok_and(|found| found.file_attributes() & (HIDDEN | OFFLINE | RECALL_ON_OPEN) != 0)
}
#[cfg(not(windows))]
fn is_hidden(_: &DirEntry) -> bool {
    false
}

/// Other disks and shares can be mounted anywhere below the home folder. On
/// Windows they are junctions, which are not followed.
#[cfg(unix)]
fn disk(folder: &Path) -> Option<u64> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(folder).ok().map(|found| found.dev())
}
#[cfg(unix)]
fn disk_of(entry: &DirEntry) -> Option<u64> {
    use std::os::unix::fs::MetadataExt;
    entry.metadata().ok().map(|found| found.dev())
}
#[cfg(not(unix))]
fn disk(_: &Path) -> Option<u64> {
    None
}
#[cfg(not(unix))]
fn disk_of(_: &DirEntry) -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, time::Duration};

    fn repository(path: &Path) {
        fs::create_dir_all(path.join(".git/objects")).unwrap();
        fs::write(path.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    }
    fn walk(home: &Path, own: &[PathBuf]) -> Walked {
        let until = Instant::now() + Duration::from_secs(60);
        Walk { home, guarded: &["Documents"], own, until, over: &|| false }.run()
    }

    #[test]
    fn finds_repositories_and_skips_what_is_not_a_persons() {
        let dir = testkit::folder().unwrap();
        let home = dir.path();
        for name in ["one", "code/two", "a/b/c/d/five deep"] {
            repository(&home.join(name));
        }
        for name in [
            "one/inner",
            ".hidden/x",
            "code/node_modules/x",
            "code/.worktrees/x",
            "documents/x",
            "engine/x",
            "a/b/c/d/e/f/too deep",
        ] {
            repository(&home.join(name));
        }
        fs::create_dir_all(home.join("broken/.git")).unwrap();
        fs::create_dir_all(home.join("linked")).unwrap();
        fs::write(home.join("linked/.git"), "gitdir: ../one/.git/worktrees/linked\n").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(home.join("a"), home.join("link")).unwrap();
        #[cfg(windows)]
        {
            let (link, to) = (home.join("link"), home.join("a"));
            let mut command = std::process::Command::new("cmd");
            let made = command.args(["/c", "mklink", "/J"]).arg(link).arg(to).output().unwrap();
            assert!(made.status.success());
        }
        let walked = walk(home, &[home.join("engine")]);
        let mut names: Vec<_> = walked
            .repositories
            .iter()
            .map(|path| path.strip_prefix(home).unwrap().to_str().unwrap().replace('\\', "/"))
            .collect();
        names.sort_unstable();
        assert_eq!(names, ["a/b/c/d/five deep", "code/two", "one"]);
        assert!(!walked.cut);
        // Near ones first.
        assert_eq!(walked.repositories[0], home.join("one"));
    }

    #[test]
    fn many_folders_are_walked_quickly_and_a_limit_is_told() {
        let dir = testkit::folder().unwrap();
        let home = dir.path();
        for group in 0..60 {
            for n in 0..50 {
                fs::create_dir_all(home.join(format!("g{group}/n{n}"))).unwrap();
            }
        }
        repository(&home.join("g59/last"));
        let began = Instant::now();
        let walked = walk(home, &[]);
        println!("{} folders in {:?}", walked.folders, began.elapsed());
        assert_eq!((walked.repositories.len(), walked.cut), (1, false));
        assert!(walked.folders > 3_000);
        let limit = |until, over| Walk { home, guarded: &[], own: &[], until, over }.run();
        let late = limit(Instant::now(), &|| false);
        assert!(late.cut && late.repositories.is_empty());
        assert!(limit(began + Duration::from_secs(60), &|| true).cut);
    }
}
