//! Real repositories in a temporary folder, set up with the installed Git.
#![allow(dead_code, clippy::unwrap_used, clippy::expect_used)]

use base::Life;
use git::{Exclusive, Git, Repository, Status, Worktree};
use proc::{Environment, Environments};
use std::{
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};
use tempfile::TempDir;

pub const SOON: Duration = Duration::from_secs(30);

pub struct Sandbox {
    dir: TempDir,
    pub git: Git,
    pub life: Life,
    vars: Vec<(String, String)>,
}

impl Default for Sandbox {
    fn default() -> Self {
        Self::new()
    }
}

impl Sandbox {
    pub fn new() -> Self {
        Self::with(&[], "")
    }

    /// Extra variables for the engine and lines for the user's Git settings.
    pub fn with(vars: &[(&str, &str)], config: &str) -> Self {
        let dir = testkit::named("engine git é ").unwrap();
        let global = dir.path().join("gitconfig");
        let basics = "[user]\n\tname = Test Person\n\temail = test@example.com\n[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n[protocol \"file\"]\n\tallow = always\n[commit]\n\tgpgsign = false\n";
        std::fs::write(&global, format!("{basics}{config}")).unwrap();
        let mut all = vec![
            ("GIT_CONFIG_GLOBAL".to_owned(), global.to_str().unwrap().to_owned()),
            ("GIT_CONFIG_NOSYSTEM".to_owned(), "1".to_owned()),
            ("HOME".to_owned(), dir.path().to_str().unwrap().to_owned()),
        ];
        all.extend(vars.iter().map(|(key, value)| ((*key).to_owned(), (*value).to_owned())));
        let inherited = std::env::vars_os().filter(|(key, _)| {
            let key = key.to_string_lossy();
            !all.iter().any(|(own, _)| own.eq_ignore_ascii_case(&key))
        });
        let ours = all.iter().map(|(key, value)| (key.into(), value.into()));
        let environment = Environment::from_vars(inherited.chain(ours));
        let life = Life::new();
        let git = Git::new(Environments::fixed(environment), life.clone());
        Self { dir, git, life, vars: all }
    }

    pub fn path(&self, name: &str) -> PathBuf {
        git::canonical(self.dir.path()).unwrap().join(name)
    }

    /// Use the same Git settings as the engine, including for commands with a private index.
    pub fn command(&self, cwd: &Path, args: &[&str]) -> Command {
        let mut command = Command::new("git");
        command.args(args).current_dir(cwd).envs(self.vars.iter().map(|(k, v)| (k, v)));
        command
    }
    /// Run Git as the person would. Panics if it fails.
    pub fn run(&self, cwd: &Path, args: &[&str]) -> String {
        let output = self.command(cwd, args).output().unwrap();
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim_end_matches(['\n', '\r']).to_owned()
    }
    /// Like [`Sandbox::run`], and sees the objects of snapshots.
    pub fn run_with_store(&self, root: &Path, args: &[&str]) -> String {
        let store = root.join(".git/elevenex/objects");
        let mut command = self.command(root, args);
        command.env("GIT_ALTERNATE_OBJECT_DIRECTORIES", store);
        let output = command.output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim_end().to_owned()
    }
    pub fn fails(&self, cwd: &Path, args: &[&str]) {
        let output = self.command(cwd, args).output().unwrap();
        assert!(!output.status.success(), "git {args:?} succeeded");
    }

    /// A repository with one commit of `a.txt` (`one` … `five`) and `dir/b.txt`.
    pub fn repo(&self, name: &str) -> PathBuf {
        self.repo_with(name, &[])
    }
    pub fn repo_with(&self, name: &str, init: &[&str]) -> PathBuf {
        let root = self.path(name);
        std::fs::create_dir_all(&root).unwrap();
        self.run(&root, &[&["init", "--quiet"], init].concat());
        write(&root, "a.txt", "one\ntwo\nthree\nfour\nfive\n");
        write(&root, "dir/b.txt", "b\n");
        self.commit_all(&root, "first");
        root
    }
    pub fn commit_all(&self, root: &Path, message: &str) -> git::Oid {
        self.run(root, &["add", "--all"]);
        self.run(root, &["commit", "--quiet", "--allow-empty", "-m", message]);
        self.id(root, "HEAD")
    }
    pub fn id(&self, root: &Path, revision: &str) -> git::Oid {
        self.run(root, &["rev-parse", revision]).parse().unwrap()
    }
    /// `origin` as a bare repository, and a clone of it.
    pub fn cloned(&self) -> (PathBuf, PathBuf) {
        let seed = self.repo("seed");
        let origin = self.path("origin.git");
        let clone = self.path("clone");
        let here = self.path("");
        let (from, to) = (seed.to_str().unwrap(), origin.to_str().unwrap());
        self.run(&here, &["clone", "--quiet", "--bare", from, to]);
        self.run(&here, &["clone", "--quiet", to, clone.to_str().unwrap()]);
        (origin, clone)
    }

    pub async fn worktree(&self, path: &Path) -> Worktree {
        self.git.worktree(path).await.unwrap()
    }
}

pub fn write(root: &Path, name: &str, text: impl AsRef<[u8]>) {
    let path = root.join(name);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

pub fn read(root: &Path, name: &str) -> String {
    std::fs::read_to_string(root.join(name)).unwrap()
}

pub async fn turn(repository: &Repository) -> Exclusive {
    repository.exclusive("Testing", SOON).await.unwrap()
}

/// `XY path` for each change, like the short format of `git status`.
pub fn short(status: &Status) -> Vec<String> {
    let letter = |kind: Option<git::ChangeKind>| kind.map_or('.', |k| format!("{k:?}").remove(0));
    let lines = status.changes.iter().map(|change| {
        let state = match (change.is_new(), change.conflict) {
            (true, _) => "??".to_owned(),
            (_, true) => "UU".to_owned(),
            _ => format!("{}{}", letter(change.staged), letter(change.unstaged)),
        };
        format!("{state} {}", change.path)
    });
    lines.collect()
}

pub fn has_reftable() -> bool {
    let version = Command::new("git").arg("version").output().unwrap();
    let text = String::from_utf8_lossy(&version.stdout).into_owned();
    let minor = text.split('.').nth(1).and_then(|minor| minor.parse::<u32>().ok());
    minor.is_some_and(|minor| minor >= 45)
}
