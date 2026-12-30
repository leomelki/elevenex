//! A database of the earlier engine with real repositories behind it.

use base::{Bus, Life};
use git::Git;
use proc::{Environment, Environments};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::Command,
};
use store::{Connection, Store, rusqlite};

/// What `sqlite_schema` said after these migrations of the earlier engine.
pub const VERSIONS: [(&str, &str); 3] = [
    ("0054", include_str!("schema/0054.sql")),
    ("0064", include_str!("schema/0064.sql")),
    ("0069", include_str!("schema/0069.sql")),
];

pub struct Old {
    /// Kept open like a running engine does, until [`Old::stop`].
    pub db: Option<Connection>,
    pub folder: tempfile::TempDir,
    pub life: Life,
    environment: Environment,
}

impl Drop for Old {
    fn drop(&mut self) {
        self.life.token().cancel();
    }
}

impl Old {
    pub fn new(schema: &str) -> Self {
        let folder = testkit::named("import é ").unwrap();
        std::fs::create_dir_all(folder.path().join("data")).unwrap();
        std::fs::write(
            folder.path().join("gitconfig"),
            "[user]\nname = Test\nemail = test@example.com\n[core]\nautocrlf = false\n[init]\ndefaultBranch = main\n[commit]\ngpgsign = false\n",
        )
        .unwrap();
        let ours = [
            ("GIT_CONFIG_GLOBAL", folder.path().join("gitconfig").into_os_string()),
            ("GIT_CONFIG_NOSYSTEM", "1".into()),
        ];
        let inherited =
            std::env::vars_os().filter(|(key, _)| !key.to_string_lossy().starts_with("GIT_"));
        let ours = ours.into_iter().map(|(key, value)| (key.into(), value));
        let environment = Environment::from_vars(inherited.chain(ours));
        let db = Connection::open(folder.path().join("data/elevenex.db")).unwrap();
        db.pragma_update(None, "journal_mode", "WAL").unwrap();
        db.execute_batch(schema).unwrap();
        Self { db: Some(db), folder, life: Life::new(), environment }
    }

    pub fn path(&self, name: &str) -> PathBuf {
        git::canonical(self.folder.path()).unwrap().join(name)
    }
    pub fn text(&self, name: &str) -> String {
        self.path(name).to_str().unwrap().to_owned()
    }

    pub fn git(&self, cwd: &Path, args: &[&str]) -> String {
        let mut command = Command::new("git");
        command.args(args).current_dir(cwd);
        command.env("GIT_CONFIG_GLOBAL", self.path("gitconfig")).env("GIT_CONFIG_NOSYSTEM", "1");
        let output = command.output().unwrap();
        assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim_end().to_owned()
    }
    /// With one commit on `main`, whose id is returned.
    pub fn repository(&self, name: &str) -> String {
        let root = self.path(name);
        std::fs::create_dir_all(&root).unwrap();
        self.git(&root, &["init", "--quiet"]);
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        self.git(&root, &["add", "--all"]);
        self.git(&root, &["commit", "--quiet", "-m", "first"]);
        self.git(&root, &["rev-parse", "HEAD"])
    }

    /// Insert a row, without what this version had no column or table for.
    pub fn add(&self, table: &str, row: Value) {
        let db = self.db.as_ref().unwrap();
        let mut names = db.prepare("SELECT name FROM pragma_table_info(?1)").unwrap();
        let names: Vec<String> =
            names.query_map([table], |row| row.get(0)).unwrap().map(Result::unwrap).collect();
        if names.is_empty() {
            return;
        }
        let row: Vec<_> =
            row.as_object().unwrap().iter().filter(|(key, _)| names.contains(key)).collect();
        let keys: Vec<_> = row.iter().map(|(key, _)| key.as_str()).collect();
        let marks = vec!["?"; row.len()].join(", ");
        let sql = format!("INSERT INTO {table} ({}) VALUES ({marks})", keys.join(", "));
        let values = row.iter().map(|(_, value)| match value {
            Value::Null => rusqlite::types::Value::Null,
            Value::Bool(flag) => i64::from(*flag).into(),
            Value::Number(number) if number.is_i64() => number.as_i64().unwrap().into(),
            Value::Number(number) => number.as_f64().unwrap().into(),
            Value::String(text) => text.clone().into(),
            nested => nested.to_string().into(),
        });
        db.execute(&sql, rusqlite::params_from_iter(values)).unwrap();
    }

    pub fn project(&self, id: i64, name: &str) {
        self.add(
            "projects",
            json!({ "id": id, "name": name, "created_at": at(id), "updated_at": at(id) }),
        );
    }
    pub fn repo(&self, id: i64, project: i64, folder: &str) {
        self.add(
            "repos",
            json!({ "id": id, "project_id": project, "name": folder, "path": self.text(folder),
                    "task_base_ref": "main", "created_at": at(id) }),
        );
    }
    pub fn checkout(&self, id: i64, repo: &str, folder: &str, ours: bool) {
        self.add(
            "repo_worktrees",
            json!({ "id": id, "repo_root_path": self.text(repo), "path": self.text(folder),
                    "name": folder, "managed": ours, "created_at": at(id), "updated_at": at(id) }),
        );
    }
    /// `change` is laid over an ordinary open task.
    pub fn task(&self, id: i64, repo: i64, folder: &str, change: Value) {
        let path = if folder.is_empty() { String::new() } else { self.text(folder) };
        let mut row = json!({
            "id": id, "repo_id": repo, "name": format!("Task {id}"), "path": path,
            "is_default": false, "task_state": "ready", "checkout_mode": "branch",
            "link_status": "linked", "created_at": at(id), "updated_at": at(id),
        });
        row.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
        self.add("workspaces", row);
    }
    pub fn talk(&self, id: i64, repo: i64, task: Option<i64>, change: Value) {
        let mut row = json!({
            "id": id, "repo_id": repo, "workspace_id": task, "branch_name": "main",
            "worktree_path": self.text("somewhere"), "name": format!("Talk {id}"),
            "surface": "session", "status": "active", "active_agent_provider": "claude",
            "created_at": at(id), "updated_at": at(id + 1),
        });
        row.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
        self.add("sessions", row);
    }

    /// The earlier engine ends as it does when its machine is switched off:
    /// what it wrote last is only in the log.
    pub fn crash(&mut self) {
        use rusqlite::config::DbConfig;
        let db = self.db.take().unwrap();
        db.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true).unwrap();
    }
    pub fn stop(&mut self) {
        self.db = None;
    }

    pub fn of_git(&self) -> Git {
        Git::new(Environments::fixed(self.environment.clone()), self.life.clone())
    }
    /// The first start of this engine.
    pub async fn take_over(&self) -> base::Result<Store> {
        let store = Store::open(&self.folder.path().join("engine/engine.db")).await.unwrap();
        import::take_over(&store, &self.of_git(), &self.folder.path().join("engine")).await?;
        Ok(store)
    }
    pub fn work(&self, store: &Store) -> work::Work {
        work::Work::new(work::Options {
            store: store.clone(),
            bus: Bus::new(),
            life: self.life.clone(),
            git: self.of_git(),
            data: self.folder.path().join("engine"),
            limits: work::Limits::default(),
        })
    }

    /// Every file of the earlier version with its contents.
    pub fn files(&self) -> Vec<(PathBuf, Vec<u8>)> {
        fn walk(folder: &Path, found: &mut Vec<(PathBuf, Vec<u8>)>) {
            for entry in std::fs::read_dir(folder).unwrap().map(Result::unwrap) {
                match entry.file_type().unwrap().is_dir() {
                    true => walk(&entry.path(), found),
                    false => found.push((entry.path(), std::fs::read(entry.path()).unwrap())),
                }
            }
        }
        let mut found = Vec::new();
        walk(&self.folder.path().join("data"), &mut found);
        found.sort();
        found
    }
}

/// A moment, in the order of its number.
pub fn at(number: i64) -> String {
    base::Millis(1_790_000_000_000 + number * 60_000).iso()
}
pub fn ms(number: i64) -> i64 {
    1_790_000_000_000 + number * 60_000
}
