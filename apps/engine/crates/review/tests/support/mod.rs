//! A real repository and database in a temporary folder.
#![allow(dead_code, clippy::unwrap_used, clippy::expect_used)]

pub mod contract;

use base::{Bus, Life, Millis, SessionId, TaskId};
use git::{Git, Oid};
use harness::{ItemId, Outcome};
use proc::{Environment, Environments};
use review::{ChangesPage, ChangesRead, Place, Reported, Reviews, Summary, Turns};
use session::{TurnEnd, TurnObserver, TurnRef};
use std::{path::PathBuf, process::Command};
use store::Store;
use tempfile::TempDir;

pub const TASK: TaskId = TaskId::from_row(1);

pub struct World {
    dir: TempDir,
    pub root: PathBuf,
    pub git: Git,
    pub store: Store,
    pub bus: Bus,
    pub life: Life,
    vars: Vec<(String, String)>,
}

impl World {
    pub async fn new() -> Self {
        Self::with("").await
    }

    /// `config` goes into the user's Git settings.
    pub async fn with(config: &str) -> Self {
        let dir = testkit::named("review é ").unwrap();
        let global = dir.path().join("gitconfig");
        let basics = "[user]\n\tname = Test\n\temail = test@example.com\n[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n[advice]\n\tmergeConflict = false\n[rerere]\n\tenabled = false\n";
        std::fs::write(&global, format!("{basics}{config}")).unwrap();
        let vars = vec![
            ("GIT_CONFIG_GLOBAL".to_owned(), global.to_str().unwrap().to_owned()),
            ("GIT_CONFIG_NOSYSTEM".to_owned(), "1".to_owned()),
            ("GIT_EDITOR".to_owned(), "true".to_owned()),
        ];
        let inherited = std::env::vars_os()
            .filter(|(key, _)| !vars.iter().any(|(own, _)| key.eq_ignore_ascii_case(own)));
        let ours = vars.iter().map(|(key, value)| (key.into(), value.into()));
        let environment = Environment::from_vars(inherited.chain(ours));
        let life = Life::new();
        let git = Git::new(Environments::fixed(environment), life.clone());
        let store = Store::open(&dir.path().join("engine.db")).await.unwrap();
        store
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO project (name, created_at, updated_at) VALUES ('p', 0, 0);
                     INSERT INTO repo (project_id, name, path, common_dir, created_at)
                       VALUES (1, 'r', '/r', '/r/.git', 0);
                     INSERT INTO task (repo_id, name, branch, state, setup, position, created_at, updated_at)
                       VALUES (1, 'one', 'one', 'ready', '{}', 0, 0, 0);
                     INSERT INTO session (task_id, harness, created_at, updated_at)
                       VALUES (1, 'fake', 0, 0), (1, 'fake', 0, 0), (1, 'fake', 0, 0);",
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let root = git::canonical(dir.path()).unwrap().join("repo");
        std::fs::create_dir(&root).unwrap();
        let world = Self { dir, root, git, store, bus: Bus::new(), life, vars };
        world.run(&["init", "--quiet"]);
        world.write("a.txt", "one\ntwo\nthree\nfour\nfive\n");
        world.write("dir/b.txt", "b\n");
        world.commit("first");
        world
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.root.join(name)
    }
    pub fn write(&self, name: &str, text: impl AsRef<[u8]>) {
        let path = self.path(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    pub fn remove(&self, name: &str) {
        std::fs::remove_file(self.path(name)).unwrap();
    }

    fn command(&self, args: &[&str]) -> std::process::Output {
        let mut command = Command::new("git");
        command.args(args).current_dir(&self.root).envs(self.vars.iter().map(|(k, v)| (k, v)));
        command.output().unwrap()
    }
    /// Run Git as a person or an agent would.
    pub fn run(&self, args: &[&str]) -> String {
        let output = self.command(args);
        let errors = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "git {args:?} failed: {errors}");
        String::from_utf8_lossy(&output.stdout).trim_end().to_owned()
    }
    pub fn fails(&self, args: &[&str]) {
        assert!(!self.command(args).status.success(), "git {args:?} succeeded");
    }
    pub fn commit(&self, message: &str) -> Oid {
        self.run(&["add", "--all"]);
        self.run(&["commit", "--quiet", "--allow-empty", "-m", message]);
        self.run(&["rev-parse", "HEAD"]).parse().unwrap()
    }

    /// Go on in a worktree of its own, as tasks do.
    pub fn move_to_worktree(&mut self, branch: &str) {
        self.run(&["checkout", "--quiet", "--detach"]);
        let linked = self.root.with_file_name("linked");
        self.run(&["worktree", "add", "--quiet", linked.to_str().unwrap(), branch]);
        self.root = linked;
    }

    pub async fn turns(&self) -> Turns {
        let (git, store) = (self.git.clone(), self.store.clone());
        Turns::start(git, store, self.bus.clone(), self.life.clone()).await.unwrap()
    }
    pub fn reviews(&self) -> Reviews {
        Reviews::new(self.git.clone(), self.life.clone())
    }
    /// Compared with `main` unless told otherwise.
    pub fn place(&self) -> Place {
        let base = Some("refs/heads/main".to_owned());
        Place { path: self.root.clone(), base, start: None, state: None }
    }
    pub fn turn(&self, session: i64, id: &str) -> TurnRef {
        TurnRef {
            session: SessionId::from_row(session),
            task: TASK,
            cwd: self.root.clone(),
            id: id.into(),
        }
    }
    /// One turn of the first conversation in which `work` happens.
    pub async fn during(&self, turns: &Turns, id: &str, work: impl FnOnce()) -> Seen {
        let turn = self.turn(1, id);
        turns.before(turn.clone()).await;
        work();
        turns.after(turn, ended(id)).await;
        seen(turns, 1, id).await
    }
}

/// The turn began with the item `<id>-item`.
pub fn ended(id: &str) -> TurnEnd {
    TurnEnd { outcome: Outcome::Done, item: Some(item(id)), at: Millis::now() }
}
pub fn item(id: &str) -> ItemId {
    format!("{id}-item").into()
}

/// What the conversation shows of a turn.
#[derive(Debug)]
pub struct Seen {
    pub files: Vec<String>,
    pub notice: String,
    pub shared: bool,
}

/// Files as `M path +1 -2`.
pub async fn seen(turns: &Turns, session: i64, id: &str) -> Seen {
    let captured = turns.captured(SessionId::from_row(session), vec![vec![item(id)]]).await;
    let captured = captured.unwrap().pop().flatten().expect("nothing was recorded");
    let summary = review::Captured::summary(Some(captured), &Reported::default()).unwrap();
    contract::summary(&serde_json::to_value(&summary).unwrap(), 200);
    Seen {
        files: files(&summary),
        notice: summary.notice.unwrap_or_default(),
        shared: summary.shared,
    }
}

pub fn files(summary: &Summary) -> Vec<String> {
    let line = |file: &review::ChangedFile| {
        format!("{:?} {} +{} -{}", file.status, file.path, file.add, file.del)
            .replace("Added", "A")
            .replace("Modified", "M")
            .replace("Deleted", "D")
    };
    summary.files.iter().map(line).collect()
}

pub async fn page(turns: &Turns, id: &str, read: ChangesRead) -> ChangesPage {
    let session = SessionId::from_row(1);
    let page = turns.page(session, id, vec![item(id)], &Reported::default(), &read).await.unwrap();
    contract::changes_page(id, read.path.as_deref(), "net", &serde_json::to_value(&page).unwrap());
    page
}

/// The lines of one file, like a patch without its headings.
pub async fn lines(turns: &Turns, id: &str, path: &str) -> Vec<String> {
    let read = ChangesRead { path: Some(path.into()), ..ChangesRead::default() };
    let content = page(turns, id, read).await.content.unwrap();
    content.lines.iter().map(short).chain(content.error).collect()
}

pub fn short(line: &review::Line) -> String {
    let sign = match line.kind {
        review::LineKind::Same => ' ',
        review::LineKind::Added => '+',
        review::LineKind::Removed => '-',
    };
    format!("{sign}{}", line.text)
}
