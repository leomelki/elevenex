//! An app-server that does what a test tells it to, over the real protocol.

use crate::{Codex, link::Pipes, server::Transport};
use base::{Life, Result};
use harness::{
    Conversation, Event, Harness, Item, Later, Launch, Prompt, Saved, Selection, testing::Recorder,
};
use parking_lot::Mutex;
use proc::{Lines, StderrTail};
use rustc_hash::FxHashMap;
use serde_json::{Value, json};
use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{io::AsyncWriteExt, sync::mpsc};

pub const SOON: Duration = Duration::from_secs(10);

/// What the server does about a request, in order.
pub enum Do {
    Reply(Value),
    /// Take this long to reply.
    Late(Duration, Value),
    Fail(i64, &'static str),
    Say(&'static str, Value),
    Crash,
}
type Script = Box<dyn FnMut(&Value) -> Vec<Do> + Send>;

#[derive(Default)]
struct Shared {
    seen: Mutex<Vec<(String, Value)>>,
    scripts: Mutex<FxHashMap<&'static str, Script>>,
    line: Mutex<Option<mpsc::UnboundedSender<Option<Value>>>>,
    starts: AtomicUsize,
    replaced: AtomicBool,
    threads: AtomicUsize,
}

#[derive(Clone, Default)]
pub struct Fake(Arc<Shared>);

impl Transport for Fake {
    fn open(&self, life: Life) -> Later<'_, Result<Pipes>> {
        Box::pin(async move {
            let (ours, theirs) = tokio::io::duplex(1 << 20);
            let (reader, writer) = tokio::io::split(theirs);
            self.0.starts.fetch_add(1, Ordering::SeqCst);
            life.spawn(self.clone().serve(ours));
            Ok(Pipes {
                reader: Box::new(reader),
                writer: Box::new(writer),
                process: None,
                stderr: StderrTail::default(),
            })
        })
    }
    fn replaced(&self) -> Later<'_, bool> {
        Box::pin(async { self.0.replaced.swap(false, Ordering::SeqCst) })
    }
}

impl Fake {
    pub fn codex(&self, life: &Life) -> Codex {
        self.codex_with_idle(life, Duration::from_secs(60))
    }
    pub fn codex_with_idle(&self, life: &Life, idle: Duration) -> Codex {
        let fake = self.clone();
        let env = proc::Environments::fixed(proc::Environment::default());
        Codex(harness::ServerPool::new("codex", env, life, move |life, _| {
            Arc::new(crate::Runtime::over(life, Box::new(fake.clone()), idle))
        }))
    }

    async fn serve(self, pipe: tokio::io::DuplexStream) {
        let (reader, mut writer) = tokio::io::split(pipe);
        let (line, mut lines_out) = mpsc::unbounded_channel::<Option<Value>>();
        *self.0.line.lock() = Some(line.clone());
        let mut requests = Lines::new(reader, 1 << 26);
        loop {
            tokio::select! {
                biased;
                out = lines_out.recv() => {
                    let Some(Some(out)) = out else { return };
                    let text = format!("{out}\n");
                    if writer.write_all(text.as_bytes()).await.is_err() { return }
                }
                request = requests.next() => {
                    let Ok(Some(request)) = request else { return };
                    let request: Value = serde_json::from_slice(&request).unwrap();
                    self.handle(&request, &line);
                }
            }
        }
    }

    fn handle(&self, request: &Value, line: &mpsc::UnboundedSender<Option<Value>>) {
        let id = &request["id"];
        let Some(method) = request["method"].as_str() else {
            // An answer to something we asked.
            self.0.seen.lock().push((format!("answer {id}"), request.clone()));
            return;
        };
        let params = &request["params"];
        self.0.seen.lock().push((method.to_owned(), params.clone()));
        let steps = match self.0.scripts.lock().get_mut(method) {
            Some(script) => script(params),
            None => self.usual(method, params),
        };
        for step in steps {
            let _ = line.send(match step {
                Do::Late(wait, result) => {
                    let (line, reply) = (line.clone(), json!({ "id": id, "result": result }));
                    tokio::spawn(async move {
                        tokio::time::sleep(wait).await;
                        let _ = line.send(Some(reply));
                    });
                    continue;
                }
                Do::Reply(result) => Some(json!({ "id": id, "result": result })),
                Do::Fail(code, message) => {
                    Some(json!({ "id": id, "error": { "code": code, "message": message } }))
                }
                Do::Say(method, params) => Some(json!({ "method": method, "params": params })),
                Do::Crash => None,
            });
        }
    }

    fn usual(&self, method: &str, params: &Value) -> Vec<Do> {
        let thread = params["threadId"].as_str().unwrap_or_default();
        vec![Do::Reply(match method {
            "account/read" => {
                json!({ "account": { "type": "chatgpt" }, "requiresOpenaiAuth": true })
            }
            "config/read" => json!({ "config": { "model": "big" } }),
            "model/list" => json!({ "data": [
                { "id": "big", "model": "big", "displayName": "Big", "isDefault": true },
                { "id": "x-luna", "model": "x-luna", "displayName": "Luna",
                  "supportedReasoningEfforts": [{ "reasoningEffort": "low" }],
                  "serviceTiers": [{ "id": "priority", "name": "Fast" }] },
            ], "nextCursor": null }),
            "account/rateLimits/read" => return vec![Do::Fail(-32600, "no plan")],
            "thread/start" | "thread/fork" => {
                let id = format!("t{}", self.0.threads.fetch_add(1, Ordering::SeqCst) + 1);
                opened(&id)
            }
            "thread/resume" => opened(thread),
            "thread/read" => json!({ "thread": about(thread) }),
            "turn/start" => {
                let turn = json!({ "id": "turn1", "items": [], "status": "inProgress" });
                return vec![
                    Do::Reply(json!({ "turn": turn })),
                    Do::Say("turn/started", json!({ "threadId": thread, "turn": turn })),
                ];
            }
            "turn/steer" => json!({ "turnId": params["expectedTurnId"] }),
            "turn/settings/update" => json!({ "status": "applied" }),
            "turn/interrupt" => {
                let turn = json!({ "id": params["turnId"], "items": [], "status": "interrupted",
                    "startedAt": 10, "completedAt": 20 });
                return vec![
                    Do::Reply(json!({})),
                    Do::Say("turn/completed", json!({ "threadId": thread, "turn": turn })),
                ];
            }
            "thread/backgroundTerminals/list" | "thread/turns/list" | "thread/items/list" => {
                json!({ "data": [], "nextCursor": null })
            }
            "skills/list" => json!({ "data": [{ "cwd": "/", "skills": [
                { "name": "tidy", "description": "Tidy up", "path": "/s/SKILL.md", "enabled": true },
            ] }] }),
            _ => json!({}),
        })]
    }

    /// Replace what happens for a method from now on.
    pub fn on(&self, method: &'static str, script: impl FnMut(&Value) -> Vec<Do> + Send + 'static) {
        self.0.scripts.lock().insert(method, Box::new(script));
    }
    pub fn say(&self, method: &str, params: Value) {
        self.write(Some(json!({ "method": method, "params": params })));
    }
    pub fn ask(&self, id: u32, method: &str, params: Value) {
        self.write(Some(json!({ "id": id, "method": method, "params": params })));
    }
    fn write(&self, line: Option<Value>) {
        self.0.line.lock().as_ref().expect("a running server").send(line).unwrap();
    }
    pub fn replace(&self) {
        self.0.replaced.store(true, Ordering::SeqCst);
    }
    pub fn starts(&self) -> usize {
        self.0.starts.load(Ordering::SeqCst)
    }

    pub fn seen(&self, method: &str) -> Vec<Value> {
        let seen = self.0.seen.lock();
        seen.iter().filter(|(name, _)| name == method).map(|(_, params)| params.clone()).collect()
    }
    /// The methods of all requests so far, in order.
    pub fn log(&self) -> Vec<String> {
        self.0.seen.lock().iter().map(|(name, _)| name.clone()).collect()
    }
    pub fn forget(&self) {
        self.0.seen.lock().clear();
    }
    pub async fn wait_for(&self, method: &str) -> Value {
        for _ in 0..1000 {
            if let Some(params) = self.seen(method).pop() {
                return params;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("no {method} came; saw {:?}", self.log());
    }

    // Short forms of what Codex says about `turn1` of `t1`.

    pub fn item(&self, event: &str, thread: &str, turn: &str, item: Value) {
        self.say(event, json!({ "threadId": thread, "turnId": turn, "item": item }));
    }
    pub fn end(&self, thread: &str, turn: &str, status: &str) {
        let turn = json!({ "id": turn, "items": [], "status": status, "startedAt": 10,
            "completedAt": 20, "error": (status == "failed").then(|| json!({ "message": "Boom" })) });
        self.say("turn/completed", json!({ "threadId": thread, "turn": turn }));
    }
}

pub fn about(thread: &str) -> Value {
    json!({ "id": thread, "status": { "type": "idle" }, "preview": "", "path": null })
}
pub fn opened(thread: &str) -> Value {
    json!({ "thread": about(thread), "model": "big", "reasoningEffort": "low" })
}

pub fn launch() -> Launch {
    Launch {
        session: base::SessionId::from_row(1),
        cwd: std::env::temp_dir(),
        saved: None,
        selection: Selection::default(),
        permission_mode: None,
        plan: false,
        mcp: None,
        instructions: None,
        extra_dirs: vec![],
    }
}
pub fn saved(thread: &str) -> Saved {
    Saved { native_id: thread.into(), state: None, cwd: PathBuf::from("/") }
}
pub fn prompt(id: &str, text: &str) -> Prompt {
    Prompt { id: id.into(), text: text.into(), images: vec![] }
}

pub struct Talk {
    pub conversation: Arc<dyn Conversation>,
    pub events: Recorder,
}
impl Talk {
    pub async fn start(codex: &Codex, launch: Launch) -> Self {
        let (events, recorder) = Recorder::new();
        let conversation = codex.start(launch, events).await.unwrap();
        Self { conversation, events: recorder }
    }
    pub async fn until(&mut self, wanted: impl Fn(&Event) -> bool) -> &Event {
        self.events.until(SOON, wanted).await
    }
    pub async fn turn_starts(&mut self) {
        self.until(|event| matches!(event, Event::TurnStarted { .. })).await;
    }
    pub async fn turn_ends(&mut self) {
        self.until(|event| matches!(event, Event::TurnEnded { .. })).await;
    }
    /// The latest form of every item so far, in order of appearance.
    pub fn items(&self) -> Vec<Item> {
        let mut items: Vec<Item> = Vec::new();
        for event in &self.events.seen {
            match event {
                Event::Item(item) => match items.iter_mut().find(|old| old.id == item.id) {
                    Some(old) => *old = (**item).clone(),
                    None => items.push((**item).clone()),
                },
                Event::Append { id, text } => {
                    let item = items.iter_mut().find(|item| item.id == *id).unwrap();
                    match &mut item.body {
                        harness::Body::Assistant { text: old, .. }
                        | harness::Body::Thinking { text: old } => old.push_str(text),
                        other => panic!("cannot append to {other:?}"),
                    }
                }
                Event::Remove { id } => items.retain(|item| item.id != *id),
                _ => {}
            }
        }
        items
    }
    pub fn ids(&self) -> Vec<String> {
        self.items().iter().map(|item| item.id.to_string()).collect()
    }
}
