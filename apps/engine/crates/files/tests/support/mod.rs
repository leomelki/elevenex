#![allow(dead_code, reason = "each test file uses its own part")]

use files::{Root, TreePath};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};
use tempfile::TempDir;

pub struct Place {
    pub dir: TempDir,
    pub root: Root,
}

impl Place {
    /// A granted `task` folder with an ungranted `outside` next to it.
    pub async fn new() -> Self {
        let dir = testkit::folder().unwrap();
        fs::create_dir(dir.path().join("task")).unwrap();
        fs::create_dir(dir.path().join("outside")).unwrap();
        fs::write(dir.path().join("outside/secret.txt"), "secret").unwrap();
        let root = Root::open(dir.path().join("task")).await.unwrap();
        Self { dir, root }
    }
    pub fn task(&self) -> PathBuf {
        self.dir.path().join("task")
    }
    pub fn outside(&self) -> PathBuf {
        self.dir.path().join("outside")
    }
    pub fn put(&self, path: &str, text: impl AsRef<[u8]>) {
        let path = self.task().join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
    pub fn get(&self, path: &str) -> String {
        fs::read_to_string(self.task().join(path)).unwrap()
    }
    pub fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(self.task())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }
}

pub fn at(path: &str) -> TreePath {
    TreePath::parse(path).unwrap()
}

/// A junction on Windows, which needs no privilege, and a symbolic link elsewhere.
pub fn link_folder(target: &Path, link: &Path) {
    #[cfg(windows)]
    {
        let done = Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .args([link, target].map(|path| path.to_str().unwrap().replace('/', "\\")))
            .output()
            .unwrap();
        assert!(done.status.success(), "{}", String::from_utf8_lossy(&done.stderr));
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
}

/// False where the account may not create links to files, as on most Windows machines.
pub fn link_file(target: &Path, link: &Path) -> bool {
    #[cfg(windows)]
    return std::os::windows::fs::symlink_file(target, link).is_ok();
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).map(|()| true).unwrap()
}

pub fn unlink_folder(link: &Path) {
    if cfg!(windows) { fs::remove_dir(link).unwrap() } else { fs::remove_file(link).unwrap() }
}

pub fn git(dir: &Path, args: &[&str]) -> Vec<u8> {
    let done = Command::new("git")
        .current_dir(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false"])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .env("GIT_OPTIONAL_LOCKS", "0")
        .output()
        .unwrap();
    assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
    done.stdout
}

/// What the engine's Git layer will provide, straight from the command line.
#[derive(Default)]
pub struct Git {
    pub questions: std::sync::atomic::AtomicUsize,
}

impl files::GitFiles for Git {
    fn files<'a>(
        &'a self,
        root: &'a Path,
        pick: files::Pick<'a>,
    ) -> files::Answer<'a, bytes::Bytes> {
        let mut args = vec!["ls-files", "-z", "-t"];
        match pick {
            files::Pick::Tracked => args.push("--cached"),
            files::Pick::Untracked => args.extend(["--others", "--exclude-standard"]),
            files::Pick::Within(folders) => {
                args.extend(["--cached", "--others", "--exclude-standard", "--"]);
                args.extend(folders.iter().map(String::as_str));
            }
        }
        let args: Vec<String> = args.into_iter().map(Into::into).collect();
        let root = root.to_owned();
        Box::pin(async move {
            let listed = tokio::task::spawn_blocking(move || {
                let args: Vec<&str> = ["--literal-pathspecs"]
                    .into_iter()
                    .chain(args.iter().map(String::as_str))
                    .collect();
                git(&plain(&root), &args)
            });
            let mut names = Vec::new();
            // `H name`, `? name`; `S name` is kept off the disk by a sparse checkout.
            for line in listed.await.unwrap().split(|byte| *byte == 0).filter(|line| line.len() > 2)
            {
                if line[0] != b'S' {
                    names.extend_from_slice(&line[2..]);
                    names.push(0);
                }
            }
            Ok(names.into())
        })
    }

    fn ignored<'a>(
        &'a self,
        root: &'a Path,
        paths: &'a [String],
    ) -> files::Answer<'a, Vec<String>> {
        self.questions.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (root, input) = (plain(root), paths.join("\0"));
        Box::pin(async move {
            Ok(tokio::task::spawn_blocking(move || {
                use std::io::{Read, Write};
                let mut child = Command::new("git")
                    .current_dir(&root)
                    .args(["check-ignore", "-z", "--stdin", "--no-index"])
                    .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .spawn()
                    .unwrap();
                let mut stdin = child.stdin.take().unwrap();
                let writer = std::thread::spawn(move || stdin.write_all(input.as_bytes()));
                let mut out = String::new();
                child.stdout.take().unwrap().read_to_string(&mut out).unwrap();
                writer.join().unwrap().unwrap();
                child.wait().unwrap();
                let mut ignored: Vec<String> =
                    out.split('\0').filter(|path| !path.is_empty()).map(Into::into).collect();
                if !ignored.is_empty() {
                    let mut args = vec!["--literal-pathspecs", "ls-files", "-z", "--"];
                    args.extend(ignored.iter().map(String::as_str));
                    let tracked = String::from_utf8(git(&root, &args)).unwrap();
                    let tracked: Vec<&str> =
                        tracked.split('\0').filter(|p| !p.is_empty()).collect();
                    ignored.retain(|path| {
                        !tracked.iter().any(|file| {
                            file.strip_prefix(path.as_str())
                                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
                        })
                    });
                }
                ignored
            })
            .await
            .unwrap())
        })
    }
}

/// Git does not understand the long form of Windows paths.
pub fn plain(path: &Path) -> PathBuf {
    PathBuf::from(path.to_str().unwrap().trim_start_matches(r"\\?\"))
}

pub fn repository(place: &Place) {
    git(&place.task(), &["init", "-q"]);
}
pub fn commit_all(place: &Place) {
    git(&place.task(), &["add", "-A"]);
    git(&place.task(), &["commit", "-qm", "x"]);
}

pub fn base64(text: &str) -> Vec<u8> {
    use base64::Engine;
    base64::prelude::BASE64_STANDARD.decode(text).unwrap()
}
