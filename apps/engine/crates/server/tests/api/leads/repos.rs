//! One goal in several repositories, with real checkouts and remotes.

use super::*;
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

const TASKS: &str = "/api/desktop-workspace/tasks";

fn git(path: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git").current_dir(path).args(args).output().unwrap();
    assert!(out.status.success(), "{args:?}: {out:?}");
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

/// A goal in one repository, and another project whose repository it may use. Its lead is in a
/// turn until [`Two::rested`], as an agent is that calls a tool.
struct Two {
    w: World,
    lead: Agent,
    task: i64,
    web: i64,
    api: i64,
}

impl Two {
    async fn new() -> Self {
        Self::on(World::new().await).await
    }
    async fn on(w: World) -> Self {
        let (_, web) = w.project("Web").await;
        let (_, api) = w.project("Api").await;
        let task = w.task(web, "Show the price").await;
        let session = w.session(task).await;
        let start = json!({"requestId":"start","task":task,"revision":0,"command":{"action":"start",
            "session":session,"brief":"Show the price, then wait","limits":{"integrate":true}}});
        w.post(API, start).await.ok();
        let lead = Agent::launched(&w, 1).await;
        let plan = json!({"requestId":"plan","revision":1,"criteria":["Price is shown"],
            "summary":"Price","next":"Build both sides"});
        lead.call(&w, "lead_plan", plan).await.unwrap();
        Self { w, lead, task, web, api }
    }

    async fn goal(&self) -> Value {
        self.w.get(format!("{API}/{}", self.task)).await.ok()["goal"].clone()
    }
    async fn say(&self, id: &str, command: Value) -> crate::world::Reply {
        let revision = self.goal().await["revision"].clone();
        let request =
            json!({"requestId":id,"task":self.task,"revision":revision,"command":command});
        self.w.post(API, request).await
    }
    /// A lead tool that needs the latest revision.
    async fn act(&self, tool: &str, id: &str, mut arguments: Value) -> Result<Value, Value> {
        arguments["requestId"] = id.into();
        if matches!(tool, "lead_integrate" | "lead_plan" | "lead_result") {
            arguments["revision"] = self.goal().await["revision"].clone();
        }
        self.lead.call(&self.w, tool, arguments).await
    }
    async fn add(&self, name: &str, role: &str, more: Value) -> Result<Value, Value> {
        let mut new = json!({"name":name,"role":role,"group":"Code","scope":["src"],
            "brief":"Show the price","after":[]});
        new.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let mut made = self.act("lead_task", name, new).await?;
        if made.get("repo").is_some() {
            assert!(made["repo"].get("task").is_none(), "a lead took it for a child: {made}");
            // For the tests, from the plan.
            let task =
                find(&self.goal().await["repos"], "repo", &made["repo"]["repo"])["task"].clone();
            made["repo"]["task"] = task;
        }
        Ok(made)
    }
    /// The agent at work on it, its ticket and what it was told.
    async fn dispatch(&self, child: i64) -> (Agent, Value, String) {
        let before = self.w.agent.launches().len();
        let id = format!("go-{child}-{before}");
        let go = json!({"child":child,"instruction":"Begin"});
        self.act("lead_dispatch", &id, go).await.unwrap();
        let worker = Agent::launched(&self.w, before + 1).await;
        let brief = worker.call(&self.w, "lead_brief", json!({"full":true})).await.unwrap();
        let ticket = brief["goal"]["workers"][0]["ticket"].clone();
        let told = |text: &String| {
            let note = session::Envelope::decode(text).note?;
            note.contains(ticket.as_str().unwrap()).then_some(note)
        };
        let note = eventually(async || self.w.agent.prompts().iter().find_map(told)).await;
        (worker, ticket, note)
    }
    async fn folder(&self, task: &Value) -> PathBuf {
        let task = self.lead.call(&self.w, "get_task", json!({"taskId":task})).await.unwrap();
        task["path"].as_str().unwrap_or_else(|| panic!("{task}")).into()
    }
    /// Make a change in a task and put it into the candidate of its repository.
    async fn build(&self, child: i64, text: &str) {
        let (worker, ticket, _) = self.dispatch(child).await;
        std::fs::write(self.folder(&json!(child)).await.join("src/main.rs"), text).unwrap();
        let report = json!({"requestId":format!("ready {ticket}"),"ticket":ticket,"status":"ready",
            "note":"Built","files":["src/main.rs"]});
        worker.call(&self.w, "worker_report", report).await.unwrap();
        self.rest(child).await;
        let goal = self.goal().await;
        let row = find(&goal["workers"], "task", &json!(child));
        let candidate = match row["repo"].as_i64() {
            Some(repo) => find(&goal["repos"], "repo", &json!(repo))["candidate"].clone(),
            None => goal["candidate"].clone(),
        };
        let join = json!({"child":child,"tip":row["tip"],"candidate":candidate});
        self.act("lead_integrate", &format!("join {ticket}"), join).await.unwrap();
    }
    async fn rest(&self, task: i64) {
        let session = json!(self.w.session(task).await);
        eventually(async || {
            let running = self.w.get(API).await.ok()["running"].clone();
            (!running.as_array().unwrap().contains(&session)).then_some(())
        })
        .await;
    }
    async fn check(&self, name: &str, more: Value) -> (i64, String) {
        let made = self.add(name, "verifier", more).await.unwrap();
        let child = made["child"].as_i64().unwrap();
        (child, self.judge(child, "passed").await)
    }
    /// Let a verifier look and say so. What it was told comes back.
    async fn judge(&self, child: i64, verdict: &str) -> String {
        let (checker, ticket, note) = self.dispatch(child).await;
        let base = find(&self.goal().await["workers"], "task", &json!(child))["base"].clone();
        let report = json!({"requestId":format!("checked {ticket}"),"ticket":ticket,
            "status":"checked","note":"Checked","evidence":{"candidate":base,"checks":[
                {"criterion":"Price is shown","ran":"cargo test","verdict":verdict,"observation":"Ran both together"}]}});
        checker.call(&self.w, "worker_report", report).await.unwrap();
        self.w.until(child, "finished").await;
        note
    }
    /// After a restart the lead gets a new process as soon as somebody writes to it.
    async fn restart(&mut self) {
        let before = self.w.agent.launches().len();
        self.w.restart().await;
        let hello = json!({"action":"tell","text":"Go on, then wait","mode":"queue"});
        self.say(&format!("hello-{before}"), hello).await.ok();
        self.lead = Agent::launched(&self.w, before + 1).await;
    }
    /// The lead ends its turn, hears what came meanwhile and rests.
    async fn rested(&mut self) {
        self.w.agent.go_on();
        self.quiet().await;
        self.lead = self.agent(self.task).await.0;
    }
    async fn quiet(&self) {
        let session = json!(self.w.session(self.task).await);
        let mut quiet = 0;
        while quiet < 15 {
            let running = self.w.get(API).await.ok()["running"].clone();
            quiet = if running.as_array().unwrap().contains(&session) { 0 } else { quiet + 1 };
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    /// The latest process for a task, and the folders it has beside the uploads.
    async fn agent(&self, task: i64) -> (Agent, Vec<PathBuf>) {
        let session = self.w.session(task).await;
        let launches = self.w.agent.launches();
        let at = launches.iter().rposition(|l| l.session.get() == session).expect("it ran");
        let (uploads, folders) = launches[at].extra_dirs.split_first().unwrap();
        assert!(uploads.ends_with("attachments"), "{uploads:?}");
        (Agent::launched(&self.w, at + 1).await, folders.to_vec())
    }
    async fn starts(&self, task: i64) -> usize {
        let session = self.w.session(task).await;
        self.w.agent.launches().iter().filter(|l| l.session.get() == session).count()
    }
    /// What the lead was last told about returned work.
    fn told(&self) -> Value {
        let mut notes = self.w.agent.prompts().into_iter().filter_map(|text| {
            let prompt = session::Envelope::decode(&text);
            prompt.note.filter(|note| note.starts_with("Goal update"))
        });
        let note = notes.next_back().expect("the lead heard of it");
        serde_json::from_str(&note[note.find('{').unwrap()..]).unwrap()
    }
    async fn card(&self) -> Value {
        self.w.get(API).await.ok()["items"][0].clone()
    }
}

fn find(rows: &Value, key: &str, wanted: &Value) -> Value {
    let found = rows.as_array().unwrap().iter().find(|row| row[key] == *wanted);
    found.unwrap_or_else(|| panic!("no {key} {wanted} in {rows}")).clone()
}

pub async fn eventually<T>(look: impl AsyncFn() -> Option<T>) -> T {
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            if let Some(found) = look().await {
                return found;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("this never happened")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn work_runs_in_two_repositories_side_by_side() {
    let mut two = Two::new().await;
    let (old, _) = two.w.project("Old").await;
    let archive = format!("/api/desktop-workspace/projects/{old}/archive");
    two.w.post(archive, json!({})).await.ok();
    let listed = two.lead.call(&two.w, "lead_repos", json!({})).await.unwrap();
    let rows = listed["repos"].as_array().unwrap();
    assert_eq!(
        rows.iter().map(|r| r["id"].as_i64().unwrap()).collect::<Vec<_>>(),
        [two.web, two.api]
    );
    assert_eq!((&rows[0]["inGoal"], &rows[1]["inGoal"]), (&json!(true), &Value::Null));
    assert_eq!((&rows[1]["name"], &rows[1]["project"]), (&json!("Api-files"), &json!("Api")));
    let found = two.lead.call(&two.w, "lead_repos", json!({"query":"API"})).await.unwrap();
    assert_eq!(found["repos"].as_array().unwrap().len(), 1);
    let rest = two.lead.call(&two.w, "lead_repos", json!({"after":two.web})).await.unwrap();
    assert_eq!(rest["repos"][0]["id"], two.api);

    // While there is one repository the plan reads as it always did.
    let web = two.add("Web", "builder", json!({})).await.unwrap();
    assert!(web.get("repo").is_none() && web["updates"].get("repos").is_none(), "{web}");
    let goal = two.goal().await;
    assert!(goal.get("repos").is_none() && goal["workers"][0].get("repo").is_none());
    assert!(two.w.get(API).await.ok()["items"][0].get("repos").is_none());

    let api = two.add("Api", "builder", json!({"repo":two.api})).await.unwrap();
    let root = &api["repo"];
    assert_eq!((&root["repo"], &root["name"]), (&json!(two.api), &json!("Api-files")));
    let goal = two.goal().await;
    assert_eq!(goal["repos"].as_array().unwrap().len(), 2);
    assert_eq!(goal["repos"][0]["repo"], two.web);
    for key in ["task", "branch", "candidate"] {
        assert_eq!(goal["repos"][0][key], goal[key], "home is the goal’s own");
    }
    assert_eq!(
        (&goal["repos"][1]["task"], &goal["repos"][1]["candidate"]),
        (&root["task"], &root["candidate"])
    );
    assert_eq!(goal["workers"][0]["repo"], two.web);
    assert_eq!(goal["workers"][1]["repo"], two.api);
    let card = &two.w.get(API).await.ok()["items"][0];
    assert_eq!(card["repos"], json!(["Web-files", "Api-files"]));

    // The next one there shares the branch. Its checkout is nobody’s to write in.
    let more = two.add("More", "builder", json!({"repo":two.api})).await.unwrap();
    assert_eq!(more["repo"]["task"], root["task"]);
    let held = root["task"].as_i64().unwrap();
    let chat = format!("{TASKS}/{held}/sessions/{}/chat", two.w.session(held).await);
    let hi = || json!({"type":"send","text":"hi","queue":false,"deliveryId":crate::chat::uuid()});
    assert_eq!(two.w.post(&chat, hi()).await.status, 409);

    // Equal paths overlap only within a repository, and prerequisites count across them.
    let id = |made: &Value| made["child"].as_i64().unwrap();
    let after = json!({"repo":two.web,"after":[id(&api)],"scope":["docs"]});
    let after = two.add("After", "builder", after).await.unwrap();
    two.build(id(&web), "web\n").await;
    let early = json!({"child":id(&after),"instruction":"Begin"});
    let refused = two.act("lead_dispatch", "early", early.clone()).await.unwrap_err();
    assert!(refused["message"].as_str().unwrap().contains("not complete"), "{refused}");
    let (worker, ticket, note) = two.dispatch(id(&api)).await;
    // It is told where the work of the other repository is, which its own folder does not have.
    let context: Value = serde_json::from_str(&note[note.rfind("\n{").unwrap()..]).unwrap();
    let [home] = &context["alongside"].as_array().unwrap()[..] else { panic!("{context}") };
    assert_eq!(
        (&home["repository"], &home["candidate"]),
        (&json!("Web-files"), &two.goal().await["candidate"])
    );
    let there = Path::new(home["path"].as_str().unwrap()).join("src/main.rs");
    assert_eq!(std::fs::read_to_string(there).unwrap().trim(), "web");
    assert!(note.contains("never change them"), "{note}");
    let same = json!({"child":id(&more),"instruction":"Begin"});
    let refused = two.act("lead_dispatch", "overlap", same).await.unwrap_err();
    assert!(refused["message"].as_str().unwrap().contains("overlapping"), "{refused}");
    let folder = two.folder(&json!(id(&api))).await;
    std::fs::write(folder.join("src/main.rs"), "api\n").unwrap();
    let report = json!({"requestId":"ready","ticket":ticket,"status":"ready","note":"Built",
        "files":["src/main.rs"]});
    let report = worker.call(&two.w, "worker_report", report).await.unwrap();
    assert_eq!(report["updates"]["candidate"], root["candidate"], "that of its repository");
    two.rest(id(&api)).await;

    // The candidate of home is not that of the other, and the answer has the right one.
    let goal = two.goal().await;
    let tip = &report["updates"]["workers"][0]["tip"];
    let join = |candidate: &Value| json!({"child":id(&api),"tip":tip,"candidate":candidate});
    let wrong = two.act("lead_integrate", "wrong", join(&goal["candidate"])).await.unwrap_err();
    assert_eq!(wrong["code"], "stale-candidate");
    assert!(wrong["message"].as_str().unwrap().contains(root["candidate"].as_str().unwrap()));
    two.act("lead_integrate", "right", join(&root["candidate"])).await.unwrap();
    two.act("lead_dispatch", "now", early).await.unwrap();

    let checkout = Path::new(root["yourCheckout"].as_str().unwrap()).to_path_buf();
    assert!(root["use"].as_str().unwrap().contains("Never make another"), "{root}");
    assert_eq!(std::fs::read_to_string(checkout.join("src/main.rs")).unwrap().trim(), "api");
    let home = two.w.checkout(two.task).await;
    assert_eq!(std::fs::read_to_string(home.join("src/main.rs")).unwrap().trim(), "web");
    let theirs = two.w.folder.path().join("Api-files");
    assert_eq!(git(&theirs, &["rev-parse", "main"]), root["candidate"].as_str().unwrap());

    two.w.restart().await;
    assert_eq!(two.goal().await["repos"][1]["candidate"], *tip);
    assert_eq!(two.w.post(&chat, hi()).await.status, 409, "still reserved");
    two.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_proof_is_about_both_and_both_are_published() {
    let mut two = Two::new().await;
    let web = two.add("Web", "builder", json!({})).await.unwrap()["child"].as_i64().unwrap();
    let api = two.add("Api", "builder", json!({"repo":two.api})).await.unwrap();
    let (api, root) = (api["child"].as_i64().unwrap(), api["repo"].clone());
    two.build(web, "web\n").await;
    two.build(api, "api\n").await;
    two.restart().await;

    // The verifier has the other repository beside its own, at the exact candidate.
    let silent = json!({"brief":"Look, then give up"});
    let made = two.add("Look", "verifier", silent).await.unwrap()["child"].as_i64().unwrap();
    let (_, _, note) = two.dispatch(made).await;
    let context: Value = serde_json::from_str(&note[note.rfind("\n{").unwrap()..]).unwrap();
    let goal = two.goal().await;
    assert_eq!(context["candidate"], goal["candidate"]);
    let beside = &context["alongside"][0];
    assert_eq!(beside["candidate"], goal["repos"][1]["candidate"]);
    let copy = Path::new(beside["path"].as_str().unwrap());
    assert_ne!(beside["path"], root["yourCheckout"]);
    assert_eq!(git(copy, &["rev-parse", "HEAD"]), beside["candidate"].as_str().unwrap());
    assert_eq!(std::fs::read_to_string(copy.join("src/main.rs")).unwrap().trim(), "api");

    let (first, _) = two.check("Check", json!({})).await;
    let goal = two.goal().await;
    let pinned = json!([{"repo":two.api,"candidate":goal["repos"][1]["candidate"]}]);
    assert_eq!((&goal["proof"]["stale"], &goal["proof"]["candidates"]), (&json!(false), &pinned));
    let copy = find(&goal["workers"], "task", &json!(first))["pins"][0]["task"].as_i64().unwrap();
    two.w.until(copy, "finished").await;

    // Any change in the second repository ends that proof, also one that is not committed.
    let accept = |goal: &Value| json!({"action":"accept","candidate":goal["candidate"]});
    let checkout = Path::new(root["yourCheckout"].as_str().unwrap());
    std::fs::write(checkout.join("README.md"), "# Price\n").unwrap();
    assert_eq!(two.goal().await["proof"]["stale"], true);
    assert_eq!(two.say("dirty", accept(&goal)).await.status, 409);
    let commit = json!({"files":["README.md"],"message":"docs: name the price","repo":two.api,
        "candidate":goal["repos"][1]["candidate"]});
    two.act("lead_commit", "commit", commit).await.unwrap();
    let goal = two.goal().await;
    assert_eq!(goal["proof"]["stale"], true);
    assert_eq!(two.say("stale", accept(&goal)).await.status, 409);
    // From the other side: its own snapshot is of the second repository.
    let (_, note) = two.check("Again", json!({"repo":two.api})).await;
    assert!(note.contains("\"repository\":\"Api-files\""), "{note}");
    let goal = two.goal().await;
    assert_eq!(goal["proof"]["candidate"], goal["candidate"]);
    two.say("accept", accept(&goal)).await.ok();

    // One remote takes its branch, the other refuses it.
    let mut remotes = Vec::new();
    for (name, folder) in [("web", two.w.checkout(two.task).await), ("api", checkout.into())] {
        let remote = two.w.folder.path().join(format!("{name}.git"));
        git(&folder, &["init", "--bare", remote.to_str().unwrap()]);
        git(&folder, &["remote", "add", "origin", remote.to_str().unwrap()]);
        remotes.push(remote);
    }
    let hook = remotes[1].join("hooks/pre-receive");
    std::fs::write(&hook, "#!/bin/sh\necho closed for today\nexit 1\n").unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&hook, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let detail = two.w.get(format!("{API}/{}", two.task)).await.ok();
    assert_eq!(detail["remote"], "origin");
    assert_eq!(detail["remotes"], json!([{"repo":two.api,"remote":"origin"}]));
    let goal = two.goal().await;
    let children: Vec<_> =
        goal["workers"].as_array().unwrap().iter().map(|w| w["task"].clone()).collect();
    let second = two.api;
    let close = |remote: Value| {
        json!({"action":"close","candidate":goal["candidate"],"remote":remote,
            "remotes":[{"repo":second,"remote":"origin"}],"children":children})
    };
    two.rested().await;
    // The first verifier never answered. Nothing of it runs any more.
    let failed = two.say("close", close(json!("origin"))).await;
    assert_eq!((failed.status.as_u16(), &failed.json()["code"]), (409, &json!("push-incomplete")));
    let message = failed.json()["message"].as_str().unwrap().to_owned();
    assert!(message.starts_with("Pushed: Web-files. Failed: Api-files."), "{message}");
    let why = "The server refused it (pre-receive hook declined): closed for today. The goal is";
    assert!(message.contains(why), "{message}");
    let branch = |at: usize| goal["repos"][at]["branch"].as_str().unwrap().to_owned();
    let tip = |at: usize| goal["repos"][at]["candidate"].as_str().unwrap().to_owned();
    assert_eq!(git(&remotes[0], &["rev-parse", &branch(0)]), tip(0));
    assert_eq!(git(&remotes[1], &["branch", "--list"]), "");
    let detail = two.w.get(format!("{API}/{}", two.task)).await.ok();
    assert_eq!(detail["goal"]["closed"], Value::Null);
    assert_eq!(detail["goal"]["published"]["candidate"], tip(0));
    assert_eq!(detail["goal"]["repos"][0]["published"]["remote"], "origin");
    assert!(detail["goal"]["repos"][1].get("published").is_none());
    assert_eq!(detail["remote"], Value::Null, "that one is done");
    assert_eq!(detail["remotes"], json!([{"repo":two.api,"remote":"origin"}]));

    std::fs::remove_file(hook).unwrap();
    let receipt = two.say("close-again", close(Value::Null)).await.ok();
    assert_eq!(git(&remotes[1], &["rev-parse", &branch(1)]), tip(1));
    let mut all = children.clone();
    all.push(json!(two.task));
    assert_eq!(receipt["closedTasks"], json!(all), "what the desktop named, and the goal");
    all.push(root["task"].clone());
    for id in &all {
        assert_eq!(two.w.get(format!("{TASKS}/{id}")).await.ok()["state"], "finished", "{id}");
    }
    assert_eq!(two.w.get(API).await.ok()["closed"][0]["published"], true);
    two.w.restart().await;
    let again = json!({"requestId":"reopen","task":two.task,"revision":receipt["revision"],
        "command":{"action":"reopen"}});
    two.w.post(API, again).await.ok();
    for id in &all {
        assert_eq!(two.w.get(format!("{TASKS}/{id}")).await.ok()["state"], "ready", "{id}");
    }
    let goal = two.goal().await;
    assert_eq!((&goal["repos"][1]["candidate"], &goal["closed"]), (&json!(tip(1)), &Value::Null));
    two.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failed_check_goes_back_to_the_builder_of_the_second_repository() {
    let mut two = Two::new().await;
    let api = two.add("Api", "builder", json!({"repo":two.api})).await.unwrap();
    let (api, root) = (api["child"].as_i64().unwrap(), api["repo"]["task"].clone());
    two.build(api, "first\n").await;
    two.w.until(api, "finished").await;

    let bad = two.add("Check", "verifier", json!({})).await.unwrap()["child"].as_i64().unwrap();
    let copy = find(&two.goal().await["workers"], "task", &json!(bad))["pins"][0]["task"].clone();
    let copy = copy.as_i64().unwrap();
    two.judge(bad, "failed").await;
    two.w.until(copy, "finished").await;
    two.restart().await;
    // The same candidate can be looked at again. Both checkouts come back for that.
    let note = two.judge(bad, "failed").await;
    assert!(note.contains("\"alongside\":[{"), "{note}");
    two.w.until(copy, "finished").await;

    // The builder goes on from the candidate of its own repository.
    let before = two.goal().await;
    two.build(api, "second\n").await;
    let after = two.goal().await;
    assert_eq!(after["candidate"], before["candidate"], "home did not move");
    assert_ne!(after["repos"][1]["candidate"], before["repos"][1]["candidate"]);
    assert_eq!(after["proof"]["stale"], true);
    assert_eq!(after["changes"][0], "Fix · Api");
    let folder = two.folder(&root).await;
    assert_eq!(std::fs::read_to_string(folder.join("src/main.rs")).unwrap().trim(), "second");
    let worker = find(&after["workers"], "task", &json!(api));
    assert_eq!(git(&folder, &["rev-parse", "HEAD"]), worker["tip"].as_str().unwrap());
    two.check("Again", json!({"replaces":bad})).await;
    assert_eq!(two.goal().await["proof"]["stale"], false);
    two.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_repository_without_its_remote_joins_from_the_last_fetch() {
    let mut two = Two::new().await;
    let folder = two.w.folder.path();
    let (from, remote, clone) =
        (two.w.repository("source"), folder.join("gone.git"), folder.join("clone"));
    git(folder, &["clone", "-q", "--bare", from.to_str().unwrap(), remote.to_str().unwrap()]);
    git(folder, &["clone", "-q", remote.to_str().unwrap(), clone.to_str().unwrap()]);
    let known = git(&clone, &["rev-parse", "origin/main"]);
    std::fs::rename(&remote, folder.join("moved.git")).unwrap();
    let made = two.add("Look", "investigator", json!({"repo":clone})).await.unwrap();
    assert_eq!(made["repo"]["candidate"], known);
    let changes = two.goal().await["changes"].to_string();
    assert!(changes.contains("from its last fetch"), "{changes}");
    two.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_folder_joins_by_its_path_and_a_proof_without_it_ends() {
    let mut two = Two::new().await;
    let (_, _) = two.check("Check", json!({})).await;
    let goal = two.goal().await;
    assert_eq!(goal["proof"]["stale"], false);
    assert!(goal["proof"].get("candidates").is_none());
    let look = |repo: Value| json!({"repo":repo});
    for (name, repo) in [("relative", json!("src")), ("unknown", json!(9999))] {
        assert!(two.add(name, "investigator", look(repo)).await.is_err(), "{name}");
    }
    let plain = two.w.folder.path().join("plain");
    std::fs::create_dir_all(&plain).unwrap();
    let refused = two.add("plain", "investigator", look(json!(plain))).await.unwrap_err();
    assert_eq!(refused["code"], "not-a-repository");
    assert!(two.goal().await.get("repos").is_none());

    // Home by its folder is home, also from a folder inside.
    let inside = two.w.folder.path().join("Web-files").join("src");
    let home = two.add("Home", "investigator", look(json!(inside))).await.unwrap();
    assert!(home.get("repo").is_none(), "{home}");

    let folder = two.w.repository("loose");
    let made = two.add("Loose", "investigator", look(json!(folder))).await.unwrap();
    let goal = two.goal().await;
    let project = two.w.get(format!("/api/desktop-workspace/projects/{}", goal["project"])).await;
    let linked = &project.ok()["repositories"]["items"];
    assert_eq!(linked[1]["name"], "loose");
    assert_eq!(goal["repos"][1]["repo"], linked[1]["id"]);
    // The proof says nothing about the repository that joined.
    assert_eq!(goal["proof"]["stale"], true);
    let accept = json!({"action":"accept","candidate":goal["candidate"]});
    assert_eq!(two.say("accept", accept).await.status, 409);
    // By path, by id or by id as text it stays one.
    let id = linked[1]["id"].as_i64().unwrap();
    for (name, repo) in [("Number", json!(id)), ("Text", json!(id.to_string()))] {
        let again = two.add(name, "investigator", look(repo)).await.unwrap();
        assert_eq!(again["repo"]["task"], made["repo"]["task"]);
    }
    assert_eq!(two.goal().await["repos"].as_array().unwrap().len(), 2);

    // Nothing was done there, so a check needs no copy of it and it is not published.
    let (child, note) = two.check("Anew", json!({})).await;
    assert!(!note.contains("alongside"), "{note}");
    let goal = two.goal().await;
    assert!(find(&goal["workers"], "task", &json!(child))["pins"][0].get("task").is_none());
    assert_eq!(goal["proof"]["candidates"][0]["repo"], id);
    let accept = json!({"action":"accept","candidate":goal["candidate"]});
    two.say("accept-again", accept).await.ok();
    git(&folder, &["remote", "add", "origin", "https://example.com/none.git"]);
    let detail = two.w.get(format!("{API}/{}", two.task)).await.ok();
    assert_eq!(detail["remotes"], json!([{"repo":id,"remote":null}]));
    two.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_lead_commits_exactly_the_small_change_it_names() {
    let mut two = Two::new().await;
    let home = two.w.checkout(two.task).await;
    let before = two.goal().await["candidate"].clone();
    std::fs::write(home.join("README.md"), "# Price\n").unwrap();
    std::fs::write(home.join("notes.txt"), "mine\n").unwrap();
    let commit = |files: Value, candidate: &Value| json!({"files":files,"message":"docs: price\n\nMore","candidate":candidate});
    let some = two.act("lead_commit", "some", commit(json!(["README.md"]), &before)).await;
    let some = some.unwrap_err();
    assert_eq!(some["code"], "more-changes");
    assert!(some["message"].as_str().unwrap().contains("notes.txt"), "{some}");
    assert_eq!(git(&home, &["rev-parse", "HEAD"]), before.as_str().unwrap());
    let elsewhere = json!({"files":["README.md"],"message":"x","candidate":before,"repo":two.api});
    assert!(two.act("lead_commit", "elsewhere", elsewhere).await.is_err());
    let outside = commit(json!(["../README.md", "notes.txt"]), &before);
    assert!(two.act("lead_commit", "outside", outside).await.is_err());

    std::fs::remove_file(home.join("notes.txt")).unwrap();
    let all = commit(json!(["README.md"]), &before);
    let done = two.act("lead_commit", "all", all.clone()).await.unwrap();
    assert_eq!(done, two.act("lead_commit", "all", all.clone()).await.unwrap(), "once");
    let after = done["updates"]["candidate"].clone();
    assert_eq!(git(&home, &["rev-parse", "HEAD"]), after.as_str().unwrap());
    assert_eq!(git(&home, &["rev-parse", "HEAD^"]), before.as_str().unwrap());
    assert_eq!(
        git(&home, &["show", "--name-only", "--format=%s", "HEAD"]),
        "docs: price\n\nREADME.md"
    );
    let goal = two.goal().await;
    assert_eq!((&goal["candidate"], &goal["changes"][0]), (&after, &json!("docs: price")));
    let old = two.act("lead_commit", "old", all).await.unwrap_err();
    assert_eq!(old["code"], "stale-plan");

    // What a builder owns is not for the lead, and a builder has no such tool.
    let child = two.add("Web", "builder", json!({})).await.unwrap()["child"].as_i64().unwrap();
    let (worker, _, _) = two.dispatch(child).await;
    std::fs::write(home.join("src/main.rs"), "lead\n").unwrap();
    let theirs = commit(json!(["src/main.rs"]), &after);
    let refused = two.act("lead_commit", "theirs", theirs.clone()).await.unwrap_err();
    assert!(refused["message"].as_str().unwrap().contains("Web owns"), "{refused}");
    let mut mine = theirs;
    mine["requestId"] = "mine".into();
    assert!(worker.call(&two.w, "lead_commit", mine).await.is_err());
    assert!(worker.call(&two.w, "lead_repos", json!({})).await.is_err());
    two.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_plan_from_before_loads_and_can_grow() {
    let mut two = Two::new().await;
    let child = two.add("Web", "builder", json!({})).await.unwrap()["child"].as_i64().unwrap();
    // As an engine without repositories and agents wrote it.
    let db = two.w.folder.path().join("data/engine.db");
    let db = store::rusqlite::Connection::open(db).unwrap();
    let old = "UPDATE lead SET plan=json_remove(plan,'$.workers[0].harness','$.workers[0].model','$.workers[0].effort')";
    assert_eq!(db.execute(old, []).unwrap(), 1);
    drop(db);
    two.restart().await;
    let goal = two.goal().await;
    for key in ["repo", "harness", "model", "effort", "why", "pins"] {
        assert!(goal["workers"][0].get(key).is_none(), "{key}");
    }
    two.build(child, "web\n").await;
    let api = two.add("Api", "builder", json!({"repo":two.api})).await.unwrap();
    two.build(api["child"].as_i64().unwrap(), "api\n").await;
    let (_, note) = two.check("Check", json!({})).await;
    assert!(note.contains("alongside"));
    assert_eq!(two.goal().await["proof"]["stale"], false);
    two.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_return_names_the_candidate_of_its_repository_as_it_is_now() {
    let mut two = Two::new().await;
    let web = two.add("Web", "builder", json!({})).await.unwrap()["child"].as_i64().unwrap();
    let api = two.add("Api", "builder", json!({"repo":two.api})).await.unwrap();
    let docs = json!({"repo":two.api,"scope":["docs"]});
    let docs = two.add("Docs", "builder", docs).await.unwrap()["child"].as_i64().unwrap();
    let before = api["repo"]["candidate"].clone();
    let (writer, docs_ticket, _) = two.dispatch(docs).await;
    let (maker, web_ticket, _) = two.dispatch(web).await;
    // While both are at work another result joins the second repository.
    two.build(api["child"].as_i64().unwrap(), "api\n").await;
    for (child, agent, ticket, file) in
        [(docs, writer, docs_ticket, "docs/price.md"), (web, maker, web_ticket, "src/main.rs")]
    {
        let path = two.folder(&json!(child)).await.join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "new\n").unwrap();
        let report = json!({"requestId":format!("ready {child}"),"ticket":ticket,"status":"ready",
            "note":"Built","files":[file]});
        agent.call(&two.w, "worker_report", report).await.unwrap();
        two.rest(child).await;
    }
    two.rested().await;

    // What woke the lead is enough to integrate both, without a refused try.
    let (goal, told) = (two.goal().await, two.told());
    let now = &goal["repos"][1]["candidate"];
    assert_ne!(*now, before);
    assert_eq!(told["candidate"], goal["candidate"]);
    for (child, id, name, candidate) in
        [(docs, two.api, "Api-files", now), (web, two.web, "Web-files", &goal["candidate"])]
    {
        let back = find(&told["returns"], "task", &json!(child));
        assert_eq!(back["repo"], json!({"repo":id,"name":name,"candidate":candidate}));
        let join = json!({"requestId":format!("join {child}"),"revision":two.goal().await["revision"],
            "child":child,"tip":back["tip"],"candidate":back["repo"]["candidate"]});
        two.lead.call(&two.w, "lead_integrate", join).await.unwrap();
    }
    two.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn each_agent_gets_the_folders_of_its_own_part_and_no_others() {
    let mut two = Two::new().await;
    let nothing: [PathBuf; 0] = [];
    let web = two.add("Web", "builder", json!({})).await.unwrap()["child"].as_i64().unwrap();
    let made = two.add("Api", "builder", json!({"repo":two.api})).await.unwrap();
    let api = made["child"].as_i64().unwrap();
    let checkout = PathBuf::from(made["repo"]["yourCheckout"].as_str().unwrap());

    // The agent of the lead started before. It is told so, in the answer and when it tries.
    assert!(made["repo"]["access"].as_str().unwrap().contains("from your next turn"), "{made}");
    let repo = two.api;
    let commit = |candidate: &Value| {
        json!({"files":["README.md"],"message":"docs: price",
        "repo":repo,"candidate":candidate})
    };
    let early = two.act("lead_commit", "early", commit(&made["repo"]["candidate"])).await;
    let early = early.unwrap_err();
    assert_eq!(early["code"], "folder-pending");
    assert!(early["message"].as_str().unwrap().contains("to a builder"), "{early}");
    assert_eq!((two.agent(two.task).await.1, two.starts(two.task).await), (nothing.to_vec(), 1));
    two.build(api, "api\n").await;
    two.build(web, "web\n").await;
    for builder in [web, api] {
        assert_eq!(two.agent(builder).await.1, nothing, "a builder has its checkout only");
    }

    // The turn goes on to its end. After it the same conversation has the folder, and a message
    // that waited is not lost.
    two.say("more", json!({"action":"tell","text":"Also wait","mode":"queue"})).await.ok();
    assert_eq!(two.starts(two.task).await, 1, "nothing is cut off");
    two.w.agent.go_on();
    let agents = two.w.agent.clone();
    let asked = |text: &str| {
        let prompts = agents.prompts();
        prompts.iter().filter(|p| session::Envelope::decode(p).text == text).count()
    };
    eventually(async || (asked("Also wait") == 1).then_some(())).await;
    two.rested().await;
    let card = two.card().await;
    assert_eq!((&card["stopped"], &card["task"]), (&json!(false), &json!(two.task)), "{card}");
    assert_eq!(two.agent(two.task).await.1, std::slice::from_ref(&checkout));
    let launches = two.w.agent.launches();
    let lead = two.w.session(two.task).await;
    let mine: Vec<_> = launches.iter().filter(|l| l.session.get() == lead).collect();
    assert_eq!(mine.len(), 2, "once");
    assert!(mine[0].saved.is_none() && mine[1].saved.is_some());
    assert_eq!((asked("Show the price, then wait"), asked("Also wait")), (1, 1));
    std::fs::write(checkout.join("README.md"), "# Price\n").unwrap();
    let candidate = two.goal().await["repos"][1]["candidate"].clone();
    two.act("lead_commit", "now", commit(&candidate)).await.unwrap();
    let more = two.add("More", "investigator", json!({"repo":two.api})).await.unwrap();
    assert!(more["repo"].get("access").is_none(), "{more}");
    // Nobody else runs in that checkout, so the folder is the lead's alone.
    let task = two.task;
    let second = two.w.post("/api/desktop-workspace/sessions", json!({"taskId":task})).await.ok();
    let chat = format!("{TASKS}/{task}/sessions/{}/chat", second["id"]);
    let hi = json!({"type":"send","text":"hi","queue":false,"deliveryId":crate::chat::uuid()});
    assert_eq!(two.w.post(&chat, hi).await.status, 409);

    // A verifier has the copies made for it, not where the lead works.
    let check = two.add("Check", "verifier", json!({})).await.unwrap()["child"].as_i64().unwrap();
    let copy = find(&two.goal().await["workers"], "task", &json!(check))["pins"][0]["task"].clone();
    let copied = two.folder(&copy).await;
    two.judge(check, "passed").await;
    assert_eq!(two.agent(check).await.1, std::slice::from_ref(&copied));
    assert_ne!(copied, checkout);
    two.w.until(copy.as_i64().unwrap(), "finished").await;
    let chat = format!("{TASKS}/{check}/sessions/{}/chat", two.w.session(check).await);
    let hi = || json!({"type":"send","text":"hi","queue":false,"deliveryId":crate::chat::uuid()});
    assert!(!two.w.post(&chat, hi()).await.status.is_success(), "its part is over");

    // Closing ends the lead's as well, and reopening brings them back.
    two.quiet().await;
    let goal = two.goal().await;
    two.say("accept", json!({"action":"accept","candidate":goal["candidate"]})).await.ok();
    let children: Vec<_> =
        goal["workers"].as_array().unwrap().iter().map(|w| w["task"].clone()).collect();
    let close = json!({"action":"close","candidate":goal["candidate"],"children":children});
    two.say("close", close).await.ok();
    let starts = two.w.agent.launches().len();
    let chat = format!("{TASKS}/{task}/sessions/{lead}/chat");
    assert!(!two.w.post(&chat, hi()).await.status.is_success());
    assert_eq!(two.w.agent.launches().len(), starts);
    two.say("reopen", json!({"action":"reopen"})).await.ok();
    two.say("hello", json!({"action":"tell","text":"Go on","mode":"queue"})).await.ok();
    eventually(async || (two.w.agent.launches().len() > starts).then_some(())).await;
    let (lead, folders) = two.agent(task).await;
    two.lead = lead;
    assert_eq!(folders, [two.folder(&made["repo"]["task"]).await]);
    two.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_person_who_adds_work_elsewhere_finds_the_lead_ready_for_it() {
    let mut two = Two::new().await;
    two.rested().await;
    let add = json!({"action":"add","name":"Api","role":"builder","group":"Code","scope":["src"],
        "brief":"Show the price","after":[],"repo":two.api});
    two.say("add", add).await.ok();
    // The message about it goes to an agent that has the folder already.
    let told = |text: &String| session::Envelope::decode(text).text.starts_with("I added task");
    eventually(async || two.w.agent.prompts().iter().any(told).then_some(())).await;
    let root = two.goal().await["repos"][1]["task"].clone();
    let lead = two.agent(two.task).await;
    two.lead = lead.0;
    assert_eq!(lead.1, [two.folder(&root).await]);
    assert_eq!(two.starts(two.task).await, 2);
    two.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_card_names_the_tasks_nobody_converses_in() {
    let mut two = Two::new().await;
    two.add("Web", "builder", json!({})).await.unwrap();
    assert!(two.card().await.get("support").is_none());
    let made = two.add("Api", "builder", json!({"repo":two.api})).await.unwrap();
    let root = made["repo"]["task"].clone();
    assert_eq!(two.card().await["support"], json!([root]));
    two.build(made["child"].as_i64().unwrap(), "api\n").await;

    // As an engine before this wrote it. It reads as it is until the plan changes.
    let db = two.w.folder.path().join("data/engine.db");
    let db = store::rusqlite::Connection::open(db).unwrap();
    assert_eq!(db.execute("UPDATE lead SET card=json_remove(card,'$.support')", []).unwrap(), 1);
    drop(db);
    let old = two.card().await;
    assert!(old.get("support").is_none() && old["repos"].is_array(), "{old}");

    let check = two.add("Check", "verifier", json!({})).await.unwrap()["child"].as_i64().unwrap();
    let copy = find(&two.goal().await["workers"], "task", &json!(check))["pins"][0]["task"].clone();
    assert_eq!(two.card().await["support"], json!([root, copy]));
    // Whoever reads it while the copy goes does not hear that it was left open.
    let (judged, seen) = tokio::join!(two.judge(check, "passed"), async {
        for _ in 0..400 {
            let card = two.card().await;
            if card.get("troubles").is_some() {
                return card;
            }
            let verifier = two.w.get(format!("{TASKS}/{check}")).await.ok();
            if card["support"] == json!([root]) && verifier["state"] == "finished" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        Value::Null
    });
    assert!(!judged.is_empty() && seen.is_null(), "{seen}");
    two.w.until(copy.as_i64().unwrap(), "finished").await;
    let card = two.card().await;
    assert_eq!(card["support"], json!([root]), "the copy is gone");
    assert!(card.get("troubles").is_none() && card.get("checkers").is_none(), "{card}");

    // A copy that somebody wants to keep stays open after its check, and the card says so.
    let check = two.add("Again", "verifier", json!({})).await.unwrap()["child"].as_i64().unwrap();
    let copy = find(&two.goal().await["workers"], "task", &json!(check))["pins"][0]["task"].clone();
    assert!(two.card().await.get("troubles").is_none(), "it is needed");
    two.w.post(format!("{TASKS}/{copy}/keep-open"), json!({})).await.ok();
    two.judge(check, "passed").await;
    std::fs::write(two.folder(&copy).await.join("report.txt"), "3 failed\n").unwrap();
    let left = json!([{"task":copy,"repo":"Api-files","kind":"left"}]);
    eventually(async || (two.card().await["troubles"] == left).then_some(())).await;
    assert_eq!(two.card().await["support"], json!([root, copy]));
    let db = two.w.folder.path().join("data/engine.db");
    let db = store::rusqlite::Connection::open(db).unwrap();
    let state = "UPDATE task SET state=?2 WHERE id=?1";
    db.execute(state, (root.as_i64(), "failed")).unwrap();
    let troubles = two.card().await["troubles"].clone();
    assert_eq!(troubles[0], json!({"task":root,"repo":"Api-files","kind":"setup"}));
    db.execute(state, (root.as_i64(), "ready")).unwrap();
    drop(db);

    // Closing the goal closes it too. Its files stay, and the list of closed tasks says where.
    two.rested().await;
    let goal = two.goal().await;
    two.say("accept", json!({"action":"accept","candidate":goal["candidate"]})).await.ok();
    let children: Vec<_> =
        goal["workers"].as_array().unwrap().iter().map(|w| w["task"].clone()).collect();
    let close = json!({"action":"close","candidate":goal["candidate"],"children":children});
    two.say("close", close).await.ok();
    let closed = two.w.get(format!("{TASKS}?state=finished&limit=50")).await.ok();
    let kept = find(&closed["items"], "id", &copy)["keptWorkspace"].clone();
    let file = Path::new(kept["path"].as_str().unwrap()).join("report.txt");
    assert_eq!(std::fs::read_to_string(file).unwrap(), "3 failed\n");
    two.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_while_the_lead_starts_again_is_for_the_new_agent() {
    let mut two = Two::new().await;
    two.w.agent.linger();
    let made = two.add("Api", "builder", json!({"repo":two.api})).await.unwrap();
    two.w.agent.go_on();
    eventually(async || (two.w.agent.leaving() == 1).then_some(())).await;

    // In the conversation itself and from the Desk, while the old one is on its way out. The
    // answer to the first comes once it was delivered.
    let lead = two.w.session(two.task).await;
    let chat = format!("{TASKS}/{}/sessions/{lead}/chat", two.task);
    let hi = json!({"type":"send","text":"In the chat","queue":false,
        "deliveryId":crate::chat::uuid()});
    let tell = json!({"action":"tell","text":"On the Desk","mode":"queue"});
    let (said, told, ()) = tokio::join!(two.w.post(&chat, hi), two.say("desk", tell), async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(two.starts(two.task).await, 1, "never two in one conversation");
        two.w.agent.let_leave();
    });
    said.ok();
    told.ok();

    let asked = |text: &str| {
        let prompts = two.w.agent.prompts();
        prompts.iter().filter(|p| session::Envelope::decode(p).text == text).count()
    };
    eventually(async || (asked("On the Desk") == 1).then_some(())).await;
    two.quiet().await;
    assert_eq!((asked("In the chat"), asked("On the Desk")), (1, 1));
    assert_eq!(two.starts(two.task).await, 2);
    let checkout = PathBuf::from(made["repo"]["yourCheckout"].as_str().unwrap());
    assert_eq!(two.agent(two.task).await.1, [checkout]);
    let page = two.w.get(format!("{chat}?opening=1")).await.ok();
    assert_eq!(page["state"]["queue"].as_array().map_or(0, Vec::len), 0, "{}", page["state"]);
    two.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_repository_that_is_in_no_project_is_known_and_joins_by_its_path() {
    let w = World::new().await;
    let used = |folder: &Path, seconds: i64| {
        let now = std::time::SystemTime::now();
        let at = match u64::try_from(seconds) {
            Ok(later) => now + Duration::from_secs(later),
            Err(_) => now - Duration::from_secs(seconds.unsigned_abs()),
        };
        let log = std::fs::File::options().append(true).open(folder.join(".git/logs/HEAD"));
        log.unwrap().set_modified(at).unwrap();
    };
    let [kit, old, tools] =
        ["kit", "old", "tools"].map(|name| w.repository(&format!("home/code/{name}")));
    let named = json!({"name":"Tools","path":tools});
    w.post("/api/desktop-workspace/projects", named).await.ok();
    for (folder, seconds) in [(&kit, 3600), (&old, -360_000), (&tools, 1800)] {
        let copy = folder.with_extension("copy");
        git(folder, &["worktree", "add", "-q", copy.to_str().unwrap()]);
        used(folder, seconds);
    }
    w.get(format!("{}?wait=1", crate::start::START)).await.ok();
    let mut two = Two::on(w).await;

    // What it knows at once: home, and then whatever was used last, linked or not.
    let first = eventually(async || two.w.agent.prompts().first().cloned()).await;
    let told = session::Envelope::decode(&first).note.unwrap();
    let rows = told.split("lead_repos):\n").nth(1).unwrap().lines();
    let rows: Vec<_> = rows.take_while(|line| line.starts_with("- ")).collect();
    let starts = [
        format!("- {} Web-files (Web, home) ", two.web),
        "- kit ".into(),
        format!("- {} tools (Tools) ", two.web - 1),
        format!("- {} Api-files (Api) ", two.api),
        "- old ".into(),
    ];
    assert_eq!(rows.len(), starts.len(), "{rows:?}");
    assert!(rows.iter().zip(&starts).all(|(row, start)| row.starts_with(start)), "{rows:?}");

    let listed = two.lead.call(&two.w, "lead_repos", json!({})).await.unwrap();
    assert!(listed.get("searching").is_none(), "{listed}");
    let rows = listed["repos"].as_array().unwrap();
    let names: Vec<_> = rows.iter().map(|row| row["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["Web-files", "tools", "Api-files", "kit", "old"], "no worktree, none twice");
    assert!(rows[3].get("id").is_none() && rows[3].get("project").is_none());
    let found = two.lead.call(&two.w, "lead_repos", json!({"query":"KIT"})).await.unwrap();
    assert_eq!(found["repos"], json!([rows[3]]));

    let kit = json!({"repo":rows[3]["path"]});
    let made = two.add("Kit", "builder", kit).await.unwrap();
    two.build(made["child"].as_i64().unwrap(), "kit\n").await;
    let goal = two.goal().await;
    assert_eq!(
        (&goal["repos"][1]["name"], &goal["repos"][1]["task"]),
        (&json!("kit"), &made["repo"]["task"])
    );
    let project = two.w.get(format!("/api/desktop-workspace/projects/{}", goal["project"])).await;
    assert_eq!(project.ok()["repositories"]["items"][1]["id"], made["repo"]["repo"]);
    let found = two.lead.call(&two.w, "lead_repos", json!({"query":"kit"})).await.unwrap();
    assert_eq!(found["repos"].as_array().unwrap().len(), 1, "{found}");
    assert_eq!(
        (&found["repos"][0]["id"], &found["repos"][0]["inGoal"]),
        (&made["repo"]["repo"], &json!(true))
    );
    two.w.close().await;
}
