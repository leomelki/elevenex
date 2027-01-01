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

/// A goal in one repository, and another project whose repository it may use.
struct Two {
    w: World,
    lead: Agent,
    task: i64,
    web: i64,
    api: i64,
}

impl Two {
    async fn new() -> Self {
        let w = World::new().await;
        let (_, web) = w.project("Web").await;
        let (_, api) = w.project("Api").await;
        let task = w.task(web, "Show the price").await;
        let session = w.session(task).await;
        let start = json!({"requestId":"start","task":task,"revision":0,"command":{"action":"start",
            "session":session,"brief":"Show the price","limits":{"integrate":true}}});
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
        self.act("lead_task", name, new).await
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
                {"criterion":"Price is shown","verdict":verdict,"observation":"Ran both together"}]}});
        checker.call(&self.w, "worker_report", report).await.unwrap();
        self.w.until(child, "finished").await;
        note
    }
    /// After a restart the lead gets a new process as soon as somebody writes to it.
    async fn restart(&mut self) {
        let before = self.w.agent.launches().len();
        self.w.restart().await;
        let hello = json!({"action":"tell","text":"Go on","mode":"queue"});
        self.say(&format!("hello-{before}"), hello).await.ok();
        self.lead = Agent::launched(&self.w, before + 1).await;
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
    let (worker, ticket, _) = two.dispatch(id(&api)).await;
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

    let checkout = Path::new(root["checkout"].as_str().unwrap()).to_path_buf();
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
    let made = two.add("Look", "verifier", json!({})).await.unwrap()["child"].as_i64().unwrap();
    let (_, _, note) = two.dispatch(made).await;
    let context: Value = serde_json::from_str(&note[note.rfind("\n{").unwrap()..]).unwrap();
    let goal = two.goal().await;
    assert_eq!(context["candidate"], goal["candidate"]);
    let beside = &context["alongside"][0];
    assert_eq!(beside["candidate"], goal["repos"][1]["candidate"]);
    let copy = Path::new(beside["path"].as_str().unwrap());
    assert_ne!(beside["path"], root["checkout"]);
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
    let checkout = Path::new(root["checkout"].as_str().unwrap());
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
    let close = |remote: Value| {
        json!({"action":"close","candidate":goal["candidate"],"remote":remote,
            "remotes":[{"repo":two.api,"remote":"origin"}],"children":children})
    };
    // The first verifier never answered. Nothing of it runs any more.
    let failed = two.say("close", close(json!("origin"))).await;
    assert_eq!((failed.status.as_u16(), &failed.json()["code"]), (409, &json!("push-incomplete")));
    let message = failed.json()["message"].as_str().unwrap().to_owned();
    assert!(message.starts_with("Pushed: Web-files. Failed: Api-files."), "{message}");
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
    all.extend([root["task"].clone(), json!(two.task)]);
    assert_eq!(receipt["closedTasks"], json!(all));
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
