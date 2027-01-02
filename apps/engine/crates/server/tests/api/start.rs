//! From one message to a lead, on a computer with nothing on it. The home folder
//! is the test's own.

use crate::world::{Reply, World, config};
use base::Result;
use base64::{Engine as _, prelude::BASE64_STANDARD};
use harness::{
    AgentPage, Catalog, Command, Conversation, Events, Fork, Harness, Info, ItemId, Later, Launch,
    OneShot, Saved, Timeline,
};
use http::Method;
use serde_json::{Value, json};
use server::Engine;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use store::rusqlite::Connection;

pub const START: &str = "/api/desktop-workspace/start";
const TASKS: &str = "/api/desktop-workspace/tasks";

async fn begin(world: &mut World) {
    let agents: Vec<Arc<dyn Harness>> = vec![world.agent.clone()];
    begin_with(world, agents).await;
}

async fn begin_with(world: &mut World, agents: Vec<Arc<dyn Harness>>) {
    let root = world.folder.path();
    let mut config = config(&root.join("data"), &world.agent);
    config.agents = Some(agents);
    let engine = Engine::start(config).await.unwrap();
    world.base = format!("http://{}", engine.address().unwrap());
    world.engine = Some(engine);
    world.token = world.open(json!({ "role": "workspace" })).await;
}

impl World {
    async fn again(&mut self) {
        self.close().await;
        begin(self).await;
    }
    pub async fn say(&self, request: &str, text: &str, more: Value) -> Reply {
        let mut body = json!({ "requestId": request, "text": text });
        body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        self.post(START, body).await
    }
    async fn start_of(&self, task: &Value) -> Value {
        self.get(format!("{TASKS}/{task}")).await.ok()["start"].clone()
    }
    /// Follow the changes until the message of this task looks like that.
    async fn held_until(&self, task: &Value, is: impl Fn(&Value) -> bool) -> Value {
        let mut changes = self.changes(None, "").await;
        let wait = async {
            loop {
                let start = self.start_of(task).await;
                if is(&start) {
                    return start;
                }
                changes.next().await;
            }
        };
        match tokio::time::timeout(Duration::from_secs(20), wait).await {
            Ok(start) => start,
            Err(_) => panic!("{}", self.get(format!("{TASKS}/{task}")).await.ok()),
        }
    }
    pub async fn sent(&self, task: &Value) {
        self.held_until(task, Value::is_null).await;
    }
    async fn failed(&self, task: &Value) -> String {
        let start = self.held_until(task, |start| start["state"] == "failed").await;
        start["message"].as_str().unwrap().to_owned()
    }
    /// What the agent has received, without what the engine adds for it.
    async fn heard(&self, count: usize) -> Vec<String> {
        let all = async {
            while self.agent.prompts().len() < count {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(20), all).await.expect("nothing was sent");
        // Time for one too many.
        tokio::time::sleep(Duration::from_millis(150)).await;
        let prompts = self.agent.prompts();
        prompts.iter().map(|text| session::Envelope::decode(text).text.to_string()).collect()
    }
    async fn upload(&self, receipt: &Value, name: &str, bytes: &[u8]) {
        let path =
            format!("{TASKS}/{}/sessions/{}/chat/attachments", receipt["task"], receipt["session"]);
        let piece = json!({ "id": base::uuid(), "name": name, "size": bytes.len(), "offset": 0,
                            "data": BASE64_STANDARD.encode(bytes) });
        assert!(self.post(path, piece).await.ok()["path"].is_string());
    }
    fn database(&self) -> Connection {
        assert!(self.engine.is_none(), "the engine has it");
        Connection::open(self.folder.path().join("data/engine.db")).unwrap()
    }
}

fn git(folder: &Path, args: &[&str]) -> String {
    let done = std::process::Command::new("git").current_dir(folder).args(args).output().unwrap();
    assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
    String::from_utf8_lossy(&done.stdout).trim().to_owned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_message_on_an_empty_computer_puts_a_lead_to_work() {
    let mut world = World::new().await;
    let offer = world.get(START).await.ok();
    assert_eq!(offer["repositories"], json!([]));
    assert_eq!(offer["providers"], json!([{ "id": "claude", "label": "Echo" }]));
    assert_eq!((&offer["presets"], &offer["defaultPreset"]), (&json!([]), &Value::Null));
    let found = world.get(format!("{START}?provider=claude&wait=1")).await.ok();
    assert_eq!((&found["searching"], &found["catalog"]["model"]), (&json!(false), &json!("big")));
    assert_eq!(world.get(format!("{START}?provider=none")).await.ok()["catalog"], Value::Null);

    let text = "Build a recipe box\n\nwith photos";
    let receipt = world.say("r-1", text, json!({})).await.ok();
    let task = world.get(format!("{TASKS}/{}", receipt["task"])).await.ok();
    assert_eq!(task["name"], "Build a recipe box");
    assert_eq!((&task["projectId"], &task["repoId"]), (&receipt["project"], &receipt["repo"]));
    world.sent(&receipt["task"]).await;
    assert_eq!(world.heard(1).await, [text]);
    let lead = world.get(format!("/api/desktop-workspace/leads/{}", receipt["task"])).await.ok();
    assert_eq!(lead["goal"]["session"], receipt["session"]);
    let made = world.home("code/recipe-box");
    let told = session::Envelope::decode(&world.agent.prompts()[0]).note.expect("it is a lead");
    let listed = format!("{} recipe-box (", receipt["repo"]);
    assert!(told.contains(&listed) && told.contains(", home) "), "{told}");
    assert_eq!(git(&made, &["rev-list", "--count", "HEAD"]), "1");

    // The same again is the same, also later and in another run.
    assert_eq!(world.say("r-1", text, json!({})).await.ok(), receipt);
    world.again().await;
    assert_eq!(world.say("r-1", text, json!({})).await.ok(), receipt);
    let other = world.say("r-1", "Something else", json!({})).await;
    assert_eq!((other.status.as_u16(), &other.json()["code"]), (409, &json!("request-reused")));
    assert_eq!(world.heard(1).await.len(), 1);
    let found = world.get(format!("{START}?wait=1")).await.ok();
    let known = &found["repositories"][0];
    assert_eq!((&known["repoId"], &known["name"]), (&receipt["repo"], &json!("recipe-box")));
    assert!(known["usedAt"].as_i64().unwrap() > 1_700_000_000_000);
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_as_long_as_it_may_be_reaches_the_lead_whole() {
    let mut world = World::new().await;
    world.repository("home/web-shop");
    // As clients count: units of UTF-16, most of them three bytes long here.
    let text = format!("Long\n\n{}😀.", "値".repeat(64_000 - 9));
    assert_eq!(base::utf16_len(&text), 64_000);
    let other = world.say("r-0", &format!("{text}!"), json!({})).await;
    assert_eq!(other.json()["code"], "text-too-long");

    let plain = world.say("r-1", &text, json!({})).await.ok();
    world.sent(&plain["task"]).await;
    assert!(world.heard(1).await[0] == text, "not a character less");
    let leads = "/api/desktop-workspace/leads";
    let goal = world.get(format!("{leads}/{}", plain["task"])).await.ok()["goal"].clone();
    let brief = goal["brief"].as_str().unwrap();
    assert!(base::utf16_len(brief) == 8_000 && text.starts_with(brief), "{}", brief.len());

    // The links to its files come on top, and the same text can be sent again later.
    let files = json!([{ "id": "a", "name": "a.txt", "size": 1 }]);
    let receipt = world.say("r-2", &text, json!({ "files": files })).await.ok();
    world.until(receipt["task"].as_i64().unwrap(), "ready").await;
    world.upload(&receipt, "a.txt", b"1").await;
    world.sent(&receipt["task"]).await;
    let heard = world.heard(2).await.remove(1);
    assert!(heard.strip_prefix(&text).is_some_and(|rest| rest.starts_with("\n\n[a.txt](<")));
    let more = json!({ "requestId": "more", "task": goal["task"], "revision": goal["revision"],
        "command": { "action": "tell", "text": text, "mode": "queue" } });
    world.post(leads, more).await.ok();
    assert!(world.heard(3).await[2] == text);
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn files_and_the_chosen_agent_come_with_the_message() {
    let mut world = World::new().await;
    world.repository("home/web-shop");
    world.repository("home/other-kit");
    let files = json!([{ "id": "a", "name": "the plan.txt", "size": 4 },
                       { "id": "b", "name": "x.bin", "size": 0 }]);
    let agent = json!({ "provider": "claude", "model": "small", "reasoning": "high", "fast": true,
                        "permissionMode": "bypassPermissions" });
    let more = json!({ "files": files, "agent": agent });
    let receipt = world.say("r-1", " Make web-shop faster ", more.clone()).await.ok();
    let task = receipt["task"].as_i64().unwrap();
    world.until(task, "ready").await;
    world.upload(&receipt, "the plan.txt", b"plan").await;
    let start = world.start_of(&receipt["task"]).await;
    let held = json!({ "requestId": "r-1", "text": " Make web-shop faster ", "state": "waiting" });
    assert_eq!(start, held, "one file is missing");
    // It waits in the next run as well, and the first file is still there.
    world.again().await;
    assert_eq!(world.start_of(&receipt["task"]).await, held);
    assert!(world.agent.prompts().is_empty());
    world.upload(&receipt, "x.bin", b"").await;
    world.sent(&receipt["task"]).await;
    let heard = world.heard(1).await.remove(0);
    assert!(heard.starts_with("Make web-shop faster\n\n[the plan.txt](<"), "{heard}");
    assert!(heard.contains("the_plan.txt>)\n\n[x.bin](<") && heard.ends_with("x.bin>)"), "{heard}");
    let launch = world.agent.launches().remove(0);
    assert_eq!(launch.selection.model.as_deref(), Some("small"));
    assert_eq!(launch.selection.effort.as_deref(), Some("high"));
    assert!(launch.selection.fast);
    assert_eq!(launch.permission_mode.as_deref(), Some("bypassPermissions"));
    let task = world.get(format!("{TASKS}/{task}")).await.ok();
    assert_eq!(task["repoName"], "web-shop");

    // What cannot be used is refused before anything is made.
    for more in [
        json!({ "preset": "gone" }),
        json!({ "agent": { "provider": "none", "model": null, "reasoning": null, "fast": false } }),
        json!({ "agent": { "provider": "claude", "model": null, "reasoning": null, "fast": false,
                           "permissionMode": "never" } }),
        json!({ "paths": [world.home("nowhere")] }),
        json!({ "projectId": 99 }),
    ] {
        let refused = world.say("r-2", "Anything", more.clone()).await;
        assert!(refused.status.is_client_error() || refused.status == 409, "{more}");
    }
    let page = world.get(TASKS).await.ok();
    assert_eq!(page["items"].as_array().unwrap().len(), 1);
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_fails_keeps_the_message_until_it_can_go() {
    let mut world = World::new().await;
    let root = world.repository("home/web-shop");
    let first = world.say("r-1", "Begin", json!({})).await.ok();
    world.sent(&first["task"]).await;
    world.heard(1).await;

    // The workspace cannot be made.
    let away = world.folder.path().join("away");
    let agent = json!({ "provider": "claude", "model": "gone", "reasoning": null, "fast": false });
    let more = json!({ "agent": agent, "files": [{ "id": "a", "name": "a.txt", "size": 1 }] });
    let receipt = world.say("r-2", "Go on", more).await.ok();
    let task = receipt["task"].clone();
    world.until(task.as_i64().unwrap(), "ready").await;
    world.close().await;
    // As if the folder had disappeared before the message could go.
    let place: String = {
        let db = world.database();
        let sql = "SELECT path FROM task WHERE id = ?1";
        db.query_row(sql, [task.as_i64()], |row| row.get(0)).unwrap()
    };
    std::fs::rename(&root, &away).unwrap();
    std::fs::remove_dir_all(&place).unwrap();
    begin(&mut world).await;
    let task_now = world.get(format!("{TASKS}/{task}")).await.ok();
    assert_eq!(
        (&task_now["state"], &task_now["start"]["state"]),
        (&json!("failed"), &json!("failed"))
    );
    assert_eq!(task_now["start"]["text"], "Go on");
    assert!(task_now["start"]["message"].as_str().unwrap().contains("missing"));
    world.upload(&receipt, "a.txt", b"1").await;
    std::fs::rename(&away, &root).unwrap();
    let recovery = json!({ "recovery": "new-workspace" });
    let retry = format!("{TASKS}/{task}/retry");
    let again = world.post(&retry, recovery).await;
    if !again.status.is_success() {
        world.post(&retry, json!({})).await.ok();
    }

    // Then the agent does not offer what was chosen.
    assert!(world.failed(&task).await.contains("model"), "the workspace is fine by now");
    assert_eq!(world.get(format!("{TASKS}/{task}")).await.ok()["state"], "ready");
    assert_eq!(world.agent.prompts().len(), 1);
    let chat = format!("{TASKS}/{task}/sessions/{}/chat", receipt["session"]);
    world.post(chat, json!({ "type": "model", "model": "small" })).await.ok();
    world.post(&retry, json!({})).await.ok();
    world.sent(&task).await;
    let heard = world.heard(2).await;
    assert!(heard[1].starts_with("Go on\n\n[a.txt]("), "{heard:?}");

    // Closing a task drops what it holds.
    let more = json!({ "files": [{ "id": "a", "name": "never.txt", "size": 1 }] });
    let receipt = world.say("r-3", "Not any more", more).await.ok();
    world.until(receipt["task"].as_i64().unwrap(), "ready").await;
    let finish = format!("{TASKS}/{}/finish", receipt["task"]);
    world.post(finish, json!({ "confirmStop": false })).await.ok();
    world.upload_late(&receipt).await;
    assert!(world.start_of(&receipt["task"]).await.is_null());
    world.again().await;
    assert_eq!(world.heard(2).await.len(), 2);
    world.close().await;
}

impl World {
    /// Whether it is still taken does not matter here.
    async fn upload_late(&self, receipt: &Value) {
        let path =
            format!("{TASKS}/{}/sessions/{}/chat/attachments", receipt["task"], receipt["session"]);
        let piece =
            json!({ "id": "late", "name": "never.txt", "size": 1, "offset": 0, "data": "MQ==" });
        self.post(path, piece).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_is_sent_once_whenever_the_engine_stops() {
    let mut world = World::new().await;
    world.repository("home/web-shop");
    // At the same time, as after a lost connection.
    let (one, two) =
        tokio::join!(world.say("r-1", "Begin", json!({})), world.say("r-1", "Begin", json!({})));
    let receipt = one.ok();
    assert_eq!(receipt, two.ok());
    let task = receipt["task"].as_i64().unwrap();
    world.sent(&receipt["task"]).await;
    world.heard(1).await;

    // What the last try looked like while it was going on. Its row in the journal
    // is the real one, so the request has to be the same to the letter.
    let hold = |world: &World, number: u32, command: Value, revision: u32| {
        let request = json!({ "requestId": format!("r-1:start:{number}"), "task": task,
                              "revision": revision, "command": command });
        let db = world.database();
        db.pragma_update(None, "foreign_keys", true).unwrap();
        let held = "UPDATE start SET state = 'waiting', text = 'Begin', handover = ?2, attempt = ?3
                    WHERE task_id = ?1";
        assert_eq!(db.execute(held, (task, request.to_string(), number)).unwrap(), 1);
        db
    };
    let start = json!({ "action": "start", "session": receipt["session"], "brief": "Begin",
                        "limits": { "integrate": true } });
    // The answer of the journal was not written down.
    let no_answer = "UPDATE lead_action SET result = NULL WHERE result IS NOT NULL";

    // The lead had the message, and that was not written down here.
    world.close().await;
    drop(hold(&world, 1, start.clone(), 0));
    begin(&mut world).await;
    world.sent(&receipt["task"]).await;
    assert_eq!(world.heard(1).await.len(), 1);

    // Nor in the journal.
    world.close().await;
    hold(&world, 1, start.clone(), 0).execute(no_answer, []).unwrap();
    begin(&mut world).await;
    world.sent(&receipt["task"]).await;
    assert_eq!(world.heard(1).await.len(), 1);

    // There was no lead yet, so the message goes out now.
    world.close().await;
    let db = hold(&world, 1, start.clone(), 0);
    db.execute_batch(&format!("{no_answer}; DELETE FROM lead; DELETE FROM prompt")).unwrap();
    drop(db);
    begin(&mut world).await;
    world.sent(&receipt["task"]).await;
    assert_eq!(world.heard(2).await.len(), 2);

    // The lead was there, but nobody had told it anything.
    world.close().await;
    let db = hold(&world, 2, start, 0);
    db.execute_batch(&format!("{no_answer}; DELETE FROM prompt")).unwrap();
    drop(db);
    begin(&mut world).await;
    world.sent(&receipt["task"]).await;
    assert_eq!(world.heard(3).await[2], "Begin");

    // And the same for the message that a lead got afterwards.
    world.close().await;
    let tell = json!({ "action": "tell", "text": "Begin", "mode": "auto" });
    hold(&world, 3, tell, 1).execute(no_answer, []).unwrap();
    begin(&mut world).await;
    world.sent(&receipt["task"]).await;
    assert_eq!(world.heard(3).await.len(), 3);
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_address_in_the_message_is_cloned() {
    let mut world = World::new().await;
    let seed = world.repository("seed");
    let to = seed.to_str().unwrap().replace('\\', "/");
    let settings = world.folder.path().join("gitconfig");
    let more = format!("[url \"{to}\"]\n\tinsteadOf = https://github.com/acme/tool\n");
    std::fs::write(&settings, std::fs::read_to_string(&settings).unwrap() + &more).unwrap();
    world.repository("home/web-shop");
    let text = "Fix https://github.com/acme/tool/issues/3";
    let receipt = world.say("r-1", text, json!({})).await.ok();
    world.sent(&receipt["task"]).await;
    assert_eq!(world.heard(1).await, [text]);
    assert!(world.home("code/tool/src/main.rs").is_file());
    let project = world.get(format!("/api/desktop-workspace/projects/{}", receipt["project"]));
    assert_eq!(project.await.ok()["project"]["name"], "tool");
    world.close().await;
}

/// How long a person waits, in a copy of a repository of your choice:
/// `ELEVENEX_START_REPO=/path cargo test --release -p server --test api start::timings -- --ignored --nocapture`
#[tokio::test(flavor = "multi_thread")]
#[ignore = "measures; needs a repository"]
async fn timings() {
    let source = std::env::var("ELEVENEX_START_REPO").unwrap();
    let mut world = World::new().await;
    let root = world.home("big-one");
    git(world.folder.path(), &["clone", "--quiet", &source, root.to_str().unwrap()]);
    if let Ok(origin) = std::env::var("ELEVENEX_START_ORIGIN") {
        git(&root, &["remote", "set-url", "origin", &origin]);
    }
    println!("{} files", git(&root, &["ls-files"]).lines().count());
    let began = Instant::now();
    world.get(format!("{START}?provider=claude")).await.ok();
    let known = began.elapsed();
    world.get(format!("{START}?provider=claude&wait=1")).await.ok();
    println!("offer {known:?}, searched {:?}", began.elapsed());
    for round in 1..=4 {
        let (id, text) = (format!("r-{round}"), format!("Try number {round}"));
        let began = Instant::now();
        let receipt = world.say(&id, &text, json!({})).await.ok();
        let accepted = began.elapsed();
        let (mut changes, mut step) = (world.changes(None, "").await, Value::Null);
        let ready = loop {
            let now = world.get(format!("{TASKS}/{}", receipt["task"])).await.ok();
            if now["state"] == "ready" {
                break began.elapsed();
            }
            assert_eq!(now["state"], "preparing", "{now}");
            if now["setupStep"] != step {
                step = now["setupStep"].clone();
                println!("   {step} from {:?}", began.elapsed());
            }
            changes.next().await;
        };
        while world.agent.prompts().len() < round {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        println!(
            "{round}: receipt {accepted:?}, workspace {ready:?}, prompt {:?}",
            began.elapsed()
        );
        if round == 2 {
            // The next one finds a workspace to reuse.
            let finish = format!("{TASKS}/{}/finish", receipt["task"]);
            world.request_finish(&finish).await;
        }
    }
    world.close().await;
}

impl World {
    async fn request_finish(&self, path: &str) {
        let body = Some(json!({ "confirmStop": true }));
        let request = self.window_request(&self.token, Method::POST, path, body);
        self.receive(request).await.ok();
    }
}

/// Installed, and never says what it offers, or only that nobody is signed in.
struct Silent(Info, Option<&'static str>);
impl Harness for Silent {
    fn info(&self) -> &Info {
        &self.0
    }
    fn catalog(&self, _: bool) -> Later<'_, Result<Arc<Catalog>>> {
        match self.1 {
            Some(why) => Box::pin(async move {
                Ok(Arc::new(Catalog { unavailable: Some(why.into()), ..Catalog::default() }))
            }),
            None => Box::pin(std::future::pending()),
        }
    }
    fn commands(&self, _: PathBuf) -> Later<'_, Result<Vec<Command>>> {
        Box::pin(std::future::pending())
    }
    fn start(&self, _: Launch, _: Events) -> Later<'_, Result<Arc<dyn Conversation>>> {
        Box::pin(std::future::pending())
    }
    fn history(&self, _: Saved, _: Option<Arc<Timeline>>) -> Later<'_, Result<Arc<Timeline>>> {
        Box::pin(async { Ok(Timeline::empty()) })
    }
    fn image(&self, _: Saved, _: ItemId, _: usize) -> Later<'_, Result<Vec<u8>>> {
        Box::pin(std::future::pending())
    }
    fn agent(&self, _: Saved, _: Arc<str>, _: Option<String>) -> Later<'_, Result<AgentPage>> {
        Box::pin(std::future::pending())
    }
    fn fork(&self, _: Fork) -> Later<'_, Result<Saved>> {
        Box::pin(std::future::pending())
    }
    fn complete(&self, _: OneShot) -> Later<'_, Result<String>> {
        Box::pin(std::future::pending())
    }
    fn shutdown(&self) -> Later<'_, ()> {
        Box::pin(async {})
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_silent_agent_delays_nothing() {
    let mut world = World::new().await;
    world.close().await;
    world.repository("home/web-shop");
    let can = world.agent.info().can;
    let info = Info { id: "silent", label: "Silent", can, permission_modes: vec!["default"] };
    let agents: Vec<Arc<dyn Harness>> = vec![Arc::new(Silent(info, None)), world.agent.clone()];
    begin_with(&mut world, agents).await;
    let began = Instant::now();
    let offer = world.get(format!("{START}?provider=silent")).await.ok();
    assert!(began.elapsed() < Duration::from_secs(1), "{:?}", began.elapsed());
    assert_eq!(offer["catalog"], Value::Null);
    assert_eq!(offer["providers"][0], json!({ "id": "silent", "label": "Silent" }));

    // Its conversation is there at once as well, and so is that of a preset.
    let agent = json!({ "provider": "silent", "model": "x", "reasoning": null, "fast": false });
    let began = Instant::now();
    let first = world.say("r-1", "Go", json!({ "agent": agent })).await.ok();
    assert!(began.elapsed() < Duration::from_secs(2), "{:?}", began.elapsed());
    let other = world.say(
        "r-2",
        "Go",
        json!({ "agent": { "provider": "claude", "model": null,
        "reasoning": null, "fast": false }, "files": [{ "id": "a", "name": "a", "size": 1 }] }),
    );
    let other = other.await.ok();
    let chat = format!("{TASKS}/{}/sessions/{}/chat", other["task"], other["session"]);
    let save = json!({ "type": "save-preset", "id": "quick", "name": "Quick", "model": "small",
        "reasoning": "low", "fast": true, "expectedProvider": "claude" });
    world.post(&chat, save).await.ok();
    let offer = world.get(format!("{START}?provider=claude")).await.ok();
    let state = world.get(&chat).await.ok()["state"].clone();
    assert_eq!(offer["presets"], state["presets"], "the same as in a conversation");
    assert_eq!(offer["presets"][0]["modelLabel"], "SMALL");
    let text = "long ".repeat(1600);
    let third = world.say("r-3", &text, json!({ "preset": "quick" })).await.ok();
    world.sent(&third["task"]).await;
    assert_eq!(world.heard(1).await, [text.trim()]);
    assert_eq!(world.agent.launches()[0].selection.model.as_deref(), Some("small"));
    assert_ne!(first["task"], third["task"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_first_agent_that_can_answer_is_the_usual_one() {
    let mut world = World::new().await;
    world.close().await;
    world.repository("home/web-shop");
    let can = world.agent.info().can;
    let installed = |id, why| {
        let info = Info { id, label: "Other", can, permission_modes: vec!["default"] };
        Arc::new(Silent(info, why)) as Arc<dyn Harness>
    };
    let agents = vec![
        installed("out", Some("Sign in first.")),
        installed("slow", None),
        world.agent.clone(),
    ];
    begin_with(&mut world, agents).await;
    let began = Instant::now();
    let offer = world.get(START).await.ok();
    assert!(began.elapsed() < Duration::from_secs(1), "nobody waits: {:?}", began.elapsed());
    assert_eq!(offer["catalog"]["provider"], "claude", "{offer}");
    assert_eq!(offer["providers"][0]["id"], "out", "the menu stays as it is");
    // The message goes where the offer said.
    let receipt = world.say("r-1", "Go", json!({})).await.ok();
    world.sent(&receipt["task"]).await;
    assert_eq!(world.heard(1).await, ["Go"]);
    world.close().await;
}
