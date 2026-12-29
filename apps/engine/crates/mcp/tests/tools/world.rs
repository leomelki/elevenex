//! An engine without its HTTP surface: the real services on a temporary
//! folder with real Git, and a scripted agent.

use crate::fake::Fake;
use base::{Bus, Life, ProjectId, RepoId, Result, SessionId, TaskId};
use chat::{
    ChangeSummary, Changes, ChangesPage, ChangesRead, Chat, Edit, Exchange, MediaFile, MediaFiles,
    TurnChange,
};
use git::Git;
use harness::{Harness, ItemId, Later, ToolCall, ToolResult};
use mcp::{Reply, Tools};
use proc::{Environment, Environments};
use serde_json::{Value, json};
use session::{Draft, ListQuery, New, Place, Sessions, View, Workplace};
use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use store::Store;
use work::{Conversations, Hooks, NewProject, Source, Work};

pub const LONG: Duration = Duration::from_secs(60);

pub struct World {
    pub dir: PathBuf,
    vars: Vec<(String, String)>,
    pub life: Life,
    pub work: Work,
    pub sessions: Sessions,
    pub chat: Chat,
    pub terminals: term::Terminals,
    pub fake: Arc<Fake>,
    pub tools: Tools,
    pub task: TaskId,
    /// A conversation the person has written to.
    pub me: SessionId,
    ids: AtomicU64,
    checkouts: Checkouts,
}

/// `work` holds the conversations and they hold this, so it lets go at the end.
/// Otherwise Git's idle helper process outlives the test.
#[derive(Clone)]
struct Checkouts(Arc<Mutex<Option<Work>>>);
impl Workplace for Checkouts {
    fn place(&self, task: TaskId) -> Later<'_, Result<Place>> {
        Box::pin(async move {
            let work = self.0.lock().unwrap().clone().expect("the test goes on");
            let checkout = work.checkout(task).await?;
            Ok(Place { cwd: checkout.path, instructions: None, extra_dirs: vec![] })
        })
    }

    fn managed_task(
        &self,
        project: ProjectId,
        repo: Option<RepoId>,
        parent: Option<TaskId>,
        name: String,
        operation: String,
    ) -> Later<'_, Result<TaskId>> {
        Box::pin(async move {
            let work = self.0.lock().unwrap().clone().expect("the test goes on");
            Ok(work.managed_task(project, repo, parent, &name, &operation).await?.task.id)
        })
    }

    fn candidate(&self, task: TaskId) -> Later<'_, Result<session::inbox::Candidate>> {
        Box::pin(async move {
            let work = self.0.lock().unwrap().clone().expect("the test goes on");
            let (base, snapshot) = work.managed_candidate(task).await?;
            Ok(session::inbox::Candidate {
                base: base.to_string(),
                tree: snapshot.tree.to_string(),
                changed: !snapshot.status.is_clean()
                    || snapshot.status.head.commit.as_ref() != Some(&base),
            })
        })
    }
}

struct Talks(Sessions);
impl Conversations for Talks {
    fn settle(&self, task: TaskId) -> Later<'_, Result<()>> {
        Box::pin(async move {
            let query = ListQuery { task, view: View::Roots, cursor: None, limit: 1 };
            if self.0.list(query).await?.rows.is_empty() {
                let new = New { task, name: None, harness: None, selection: None, parent: None };
                self.0.create(new).await?;
            }
            Ok(())
        })
    }
    fn is_idle(&self, session: SessionId) -> bool {
        self.0.active().iter().all(|(active, ..)| *active != session)
    }
}

struct Nothing;
impl Changes for Nothing {
    fn turns(&self, _: SessionId) -> Later<'_, Result<Vec<(ItemId, TurnChange)>>> {
        Box::pin(async { Ok(vec![]) })
    }
    fn page(&self, _: SessionId, _: Exchange, _: ChangesRead) -> Later<'_, Result<ChangesPage>> {
        Box::pin(async { Err(base::Error::not_found("none")) })
    }
    fn reported(&self, _: &[(&ToolCall, &ToolResult)], _: &Path) -> Option<ChangeSummary> {
        let _: Option<Edit> = None;
        None
    }
}
impl MediaFiles for Nothing {
    fn open(&self, _: SessionId, _: String) -> Later<'_, Result<MediaFile>> {
        Box::pin(async { Err(base::Error::not_found("none")) })
    }
}

const PREFIX: &str = "mcp test ";

/// How a tool refused: its code and message.
pub type Refusal = (String, String);

impl World {
    pub async fn new() -> Self {
        Self::with(vec![]).await
    }

    pub async fn with(more: Vec<Arc<dyn mcp::ToolSet>>) -> Self {
        Self::setup(more, false).await
    }

    pub async fn managed(more: Vec<Arc<dyn mcp::ToolSet>>) -> Self {
        Self::setup(more, true).await
    }

    async fn setup(more: Vec<Arc<dyn mcp::ToolSet>>, managed: bool) -> Self {
        let dir = testkit::named(PREFIX).unwrap().keep();
        let dir = git::canonical(&dir).unwrap();
        let global = dir.join("gitconfig");
        let config = "[user]\n\tname = Test\n\temail = test@example.com\n[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n";
        std::fs::write(&global, config).unwrap();
        let vars = vec![
            ("GIT_CONFIG_GLOBAL".to_owned(), global.to_str().unwrap().to_owned()),
            ("GIT_CONFIG_NOSYSTEM".to_owned(), "1".to_owned()),
        ];
        let theirs = std::env::vars_os().filter(|(key, _)| {
            !vars.iter().any(|(own, _)| key.to_string_lossy().eq_ignore_ascii_case(own))
        });
        let ours = vars.iter().map(|(key, value)| (key.into(), value.into()));
        let environments = Environments::fixed(Environment::from_vars(theirs.chain(ours)));

        let store = Store::open(&dir.join("data/engine.db")).await.unwrap();
        let (bus, life) = (Bus::new(), Life::new());
        let git = Git::new(environments.clone(), life.clone());
        let work = Work::new(work::Options {
            store: store.clone(),
            bus: bus.clone(),
            life: life.clone(),
            git: git.clone(),
            data: dir.join("data"),
            limits: work::Limits::default(),
        });
        let fake = Fake::new("fake");
        let mut harnesses: Vec<Arc<dyn Harness>> =
            vec![fake.clone(), Fake::new("other"), Fake::with("free", vec![])];
        if managed {
            harnesses.push(Fake::with("codex", vec!["acceptEdits"]));
        }
        let checkouts = Checkouts(Arc::new(Mutex::new(Some(work.clone()))));
        let workplace: Arc<dyn Workplace> = Arc::new(checkouts.clone());
        let sessions = Sessions::open(session::Options {
            store: store.clone(),
            bus: bus.clone(),
            life: life.clone(),
            harnesses: harnesses.clone(),
            workplace: workplace.clone(),
            observer: None,
            data: dir.join("data"),
            mcp_url: managed.then(|| "http://127.0.0.1:1/api/mcp".into()),
            guidance: mcp::guidance(),
            limits: session::Limits {
                publish: Duration::from_millis(1),
                linger: Duration::from_millis(20),
                ..Default::default()
            },
        })
        .await
        .unwrap();
        let terminals = term::Terminals::open(
            store.clone(),
            bus.clone(),
            &life,
            environments,
            &dir.join("data"),
        )
        .await
        .unwrap();
        let chat = Chat::new(chat::Options {
            sessions: sessions.clone(),
            bus: bus.clone(),
            life: life.clone(),
            harnesses: harnesses.clone(),
            workplace,
            changes: Arc::new(Nothing),
            media: Arc::new(Nothing),
            uploads: vec![dir.join("uploads")],
            limits: chat::Limits::default(),
        });
        work.start(Hooks {
            resources: vec![Arc::new(sessions.clone()), Arc::new(terminals.clone())],
            conversations: Arc::new(Talks(sessions.clone())),
            watcher: None,
        });
        let tools = Tools::new(mcp::Options {
            life: life.clone(),
            reviews: review::Reviews::new(git.clone(), life.clone()),
            git,
            work: work.clone(),
            sessions: sessions.clone(),
            chat: chat.clone(),
            terminals: terminals.clone(),
            artefacts: files::Artefacts::new(dir.join("data/artefacts"), store, bus),
            harnesses,
            more,
        });
        let mut world = Self {
            dir,
            vars,
            life,
            work,
            sessions,
            chat,
            terminals,
            fake,
            tools,
            task: TaskId::from_row(1),
            me: SessionId::from_row(1),
            ids: AtomicU64::new(1),
            checkouts,
        };
        world.settle_in().await;
        world
    }

    /// A project with one repository, one task and one conversation.
    async fn settle_in(&mut self) {
        let root = self.dir.join("repo");
        std::fs::create_dir_all(&root).unwrap();
        self.git(&root, &["init", "--quiet"]);
        std::fs::write(root.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        self.git(&root, &["add", "--all"]);
        self.git(&root, &["commit", "--quiet", "-m", "first"]);
        let source = Source { path: root.to_str().unwrap().to_owned(), ..Source::default() };
        let new = NewProject {
            name: "project".into(),
            appearance: work::Appearance::default(),
            sources: vec![source],
        };
        let repo = self.work.create_project(new).await.unwrap().repositories.items[0].id;
        let task = work::NewTask {
            repo,
            name: "Main work".into(),
            start: work::StartWith::NewBranch { name: None, base: None },
            request_id: "first".into(),
            creator: None,
            temporary: false,
            draft: String::new(),
        };
        let task = self.work.create_task(task).await.unwrap();
        self.task = self.work.settled(task.id, LONG).await.unwrap().id;
        let query = ListQuery { task: self.task, view: View::Roots, cursor: None, limit: 1 };
        self.me = self.sessions.list(query).await.unwrap().rows[0].id;
        self.person_says(self.me, "hello").await;
    }

    pub fn git(&self, cwd: &Path, args: &[&str]) -> String {
        let mut command = Command::new("git");
        command.args(args).current_dir(cwd).envs(self.vars.iter().map(|(k, v)| (k, v)));
        let output = command.output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim_end().to_owned()
    }

    /// Say something and wait until the agent is done with it.
    pub async fn person_says(&self, to: SessionId, text: &str) {
        self.sessions.send(to, Draft::text(text)).await.unwrap();
        self.quiet(to).await;
    }
    pub async fn quiet(&self, session: SessionId) {
        self.until(session, |now| !now.unfinished()).await;
    }
    pub async fn until(&self, session: SessionId, wanted: impl Fn(&session::Snapshot) -> bool) {
        let mut live = self.sessions.watch(session).await.unwrap();
        let found = async {
            while !wanted(&live.snapshot().unwrap()) {
                live.changed().await.unwrap();
            }
        };
        tokio::time::timeout(LONG, found).await.expect("this never happened");
    }

    pub fn body(&self, method: &str, params: Value) -> Vec<u8> {
        let id = self.ids.fetch_add(1, Ordering::SeqCst);
        json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
            .to_string()
            .into_bytes()
    }
    /// The whole answer, also if it was streamed.
    pub async fn ask(&self, caller: SessionId, body: &[u8]) -> Value {
        let message = match self.tools.handle(caller, body).await {
            Reply::Message(message) => message,
            Reply::Accepted => return Value::Null,
            Reply::Stream(mut stream) => {
                let mut last = String::new();
                while let Some(event) = stream.next().await {
                    last = String::from_utf8(event).unwrap();
                }
                last.lines().find_map(|line| line.strip_prefix("data: ")).unwrap().to_owned()
            }
        };
        serde_json::from_str(&message).unwrap()
    }

    pub async fn call_as(
        &self,
        caller: SessionId,
        tool: &str,
        arguments: Value,
    ) -> Result<Value, Refusal> {
        let body = self.body("tools/call", json!({ "name": tool, "arguments": arguments }));
        let answer = tokio::time::timeout(LONG * 2, self.ask(caller, &body)).await.unwrap();
        let result = &answer["result"];
        let text = result["content"][0]["text"].as_str().unwrap_or_else(|| panic!("{answer}"));
        let mut told: Value = serde_json::from_str(text).unwrap();
        if result["isError"] == true {
            let word = |name: &str| told["error"][name].as_str().unwrap().to_owned();
            return Err((word("code"), word("message")));
        }
        Ok(told["data"].take())
    }
    pub async fn call(&self, tool: &str, arguments: Value) -> Value {
        let answer = self.call_as(self.me, tool, arguments.clone()).await;
        answer.unwrap_or_else(|refusal| panic!("{tool} {arguments}: {refusal:?}"))
    }
    pub async fn refused(&self, tool: &str, arguments: Value) -> Refusal {
        match self.call_as(self.me, tool, arguments).await {
            Err(refusal) => refusal,
            Ok(answer) => panic!("{tool} answered {answer}"),
        }
    }
}

pub fn session(value: &Value) -> SessionId {
    SessionId::from_row(value.as_i64().unwrap_or_else(|| panic!("{value} is not an id")))
}

impl Drop for World {
    /// Windows deletes a folder only once the database in it is closed, and
    /// that happens after this, with the test's runtime.
    fn drop(&mut self) {
        self.life.token().cancel();
        self.checkouts.0.lock().unwrap().take();
        let dir = self.dir.clone();
        std::thread::spawn(move || {
            for wait in [50, 200, 800, 3200] {
                std::thread::sleep(Duration::from_millis(wait));
                if std::fs::remove_dir_all(&dir).is_ok() {
                    return;
                }
            }
        });
    }
}
