//! That work is handed in, by rules of the engine and not by what an agent remembers.

use super::{repos::eventually, *};
use session::Envelope;
use std::{path::Path, time::Duration};

const QUIET: Duration = Duration::from_millis(700);

/// A goal whose lead has no plan yet.
struct Small {
    w: World,
    lead: Agent,
    task: i64,
}

impl Small {
    async fn new(name: &str, brief: &str) -> Self {
        let w = World::new().await;
        let (_, repo) = w.project("Page").await;
        let task = w.task(repo, name).await;
        let session = w.session(task).await;
        let start = json!({"requestId":"start","task":task,"revision":0,"command":{"action":"start",
            "session":session,"brief":brief,"limits":{"integrate":true}}});
        w.post(API, start).await.ok();
        let lead = Agent::launched(&w, 1).await;
        Self { w, lead, task }
    }
    async fn goal(&self) -> Value {
        self.w.get(format!("{API}/{}", self.task)).await.ok()["goal"].clone()
    }
    async fn say(&self, command: Value) -> Value {
        let revision = self.goal().await["revision"].clone();
        let id = crate::chat::uuid();
        let request =
            json!({"requestId":id,"task":self.task,"revision":revision,"command":command});
        self.w.post(API, request).await.ok()
    }
    async fn tell(&self, text: &str) {
        self.say(json!({"action":"tell","text":text,"mode":"auto"})).await;
    }
    async fn name(&self) -> String {
        let task = self.w.get(format!("/api/desktop-workspace/tasks/{}", self.task)).await.ok();
        task["name"].as_str().unwrap().to_owned()
    }
    /// What the engine told the lead by itself, without what it says about itself.
    fn reminders(&self) -> Vec<String> {
        let prompts = self.w.agent.prompts();
        let told = prompts.iter().map(|text| Envelope::decode(text)).filter(|told| {
            told.from.as_ref().is_some_and(|from| from.title.as_deref() == Some("Elevenex"))
        });
        told.map(|told| told.text).filter(|text| !text.starts_with("You ended")).collect()
    }
    async fn reminded(&self, count: usize) -> String {
        eventually(async || self.reminders().get(count - 1).cloned()).await
    }
    async fn still(&self, count: usize) {
        tokio::time::sleep(QUIET).await;
        assert_eq!(self.reminders().len(), count, "{:?}", self.reminders());
    }
    async fn write(&self, text: &str) {
        let folder = self.w.checkout(self.task).await;
        std::fs::write(folder.join("README.md"), text).unwrap();
    }
}

fn clean(folder: &Path) -> bool {
    let out = std::process::Command::new("git")
        .current_dir(folder)
        .args(["status", "--porcelain"])
        .output()
        .unwrap();
    assert!(out.status.success());
    out.stdout.is_empty()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn edits_a_lead_leaves_behind_are_named_once() {
    let mut s = Small::new("Feature", "Change the page, then wait").await;
    s.write("# One\n").await;
    s.w.agent.go_on();
    let told = s.reminded(1).await;
    let candidate = s.goal().await["candidate"].as_str().unwrap().to_owned();
    for part in [
        "your checkout (files README.md",
        "lead_commit, which also makes the plan",
        "or restore them",
        &candidate,
    ] {
        assert!(told.contains(part), "{part}: {told}");
    }
    s.still(1).await;
    // Nobody reads it as something the person wrote, and the Desk has no answer to it.
    let session = s.w.session(s.task).await;
    let page = format!("/api/desktop-workspace/tasks/{}/sessions/{session}/chat?opening=1", s.task);
    let items = s.w.get(page).await.ok()["items"].clone();
    let shown = items
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["sender"]["session"]["title"] == "Elevenex");
    let shown = shown.unwrap_or_else(|| panic!("{items}"));
    assert_eq!(
        (&shown["sender"]["purpose"], &shown["editable"]),
        (&json!("message"), &Value::Null)
    );
    assert_eq!(s.w.get(API).await.ok()["items"][0]["talks"], json!([]));

    // The same edits are no news, whatever else it does, also for the next engine.
    s.tell("What did you change?").await;
    s.still(1).await;
    s.w.restart().await;
    s.tell("And now?").await;
    s.still(1).await;
    s.write("# Two\n").await;
    s.tell("Once more").await;
    s.reminded(2).await;
    s.still(2).await;
    s.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_lead_that_waits_or_may_not_is_left_alone() {
    let mut s = Small::new("Feature", "Look around").await;
    s.still(0).await;
    // With an open question the person has the word.
    let choice = json!({"title":"Which platform?","reason":"Choose coverage","measures":["Systems"],"options":[
        {"title":"Both","values":["2"],"risk":"Time","impacts":[]},
        {"title":"One","values":["1"],"risk":"Coverage","impacts":[]}],"recommend":0,"waiting":"Tests","continues":"Design","evidence":"CI","urgent":false,"delegable":false});
    let ask = json!({"revision":1,"requestId":"ask","choice":choice});
    s.lead.call(&s.w, "lead_question", ask).await.unwrap();
    s.write("# One\n").await;
    s.tell("Take your time").await;
    s.still(0).await;
    // Paused, it is not told either, and its next turn is.
    s.say(json!({"action":"pause","paused":true})).await;
    s.still(0).await;
    s.say(json!({"action":"pause","paused":false})).await;
    s.still(0).await;
    let question = s.goal().await["question"]["id"].clone();
    s.say(json!({"action":"decide","question":question,"answer":{"kind":"option","index":0}}))
        .await;
    s.reminded(1).await;
    // Without the right to commit there is nothing it could do.
    s.write("# Two\n").await;
    s.say(json!({"action":"limits","limits":{"integrate":false}})).await;
    s.tell("Go on").await;
    s.still(1).await;
    s.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_small_change_is_one_call() {
    let first = "Add dark mode to the landing page, and remember what people chose there last time they came";
    // As desktops name it that cut the line themselves.
    let cut: String = first.chars().take(76).collect();
    let mut s = Small::new(&cut, &format!("{first}\nPlease")).await;
    assert_eq!(
        s.name().await,
        "Add dark mode to the landing page, and remember what people chose there…"
    );
    s.write("# Dark\n").await;
    let candidate = s.goal().await["candidate"].clone();
    let commit = json!({"requestId":"small","files":["README.md"],"candidate":candidate,
        "message":"feat(page): follow the theme of the system and remember it\n\nAsked for"});
    let done = s.lead.call(&s.w, "lead_commit", commit).await.unwrap();
    assert!(done["next"].as_str().unwrap().contains("verifier"), "{done}");
    let goal = s.goal().await;
    assert_eq!(goal["criteria"], json!(["Follow the theme of the system and…"]));
    assert_eq!(goal["summary"], "Follow the theme of the system and remember it");
    assert_ne!(goal["candidate"], candidate);
    assert_eq!(done["updates"]["candidate"], goal["candidate"]);
    assert!(clean(&s.w.checkout(s.task).await));
    assert_eq!(s.name().await, "Follow the theme of the system and…");

    // A verifier can be given exactly that, and a later plan replaces it.
    let revision = goal["revision"].as_i64().unwrap();
    let verifier = add(&s.w, &s.lead, revision, "verifier").await;
    let (checker, ticket) = dispatch(&s.w, &s.lead, revision + 1, verifier).await;
    let proof = json!({"requestId":"checked","ticket":ticket,"status":"checked","note":"Ran it",
        "evidence":{"candidate":goal["candidate"],"checks":[{"criterion":goal["criteria"][0],
            "ran":"cargo test","observation":"Opened it in both themes","verdict":"passed"}]}});
    checker.call(&s.w, "worker_report", proof).await.unwrap();
    assert_eq!(s.goal().await["proof"]["checks"][0]["verdict"], "passed");
    s.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_plan_can_be_made_over_edits_and_names_the_goal() {
    let mut s = Small::new("Show the year", "Show the year").await;
    s.write("# 2027\n").await;
    let plan = |id: &str, revision: i64, more: Value| {
        let mut plan = json!({"requestId":id,"revision":revision,"criteria":["Year is shown"],
            "summary":"Year","next":"Commit it"});
        plan.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        plan
    };
    let named =
        s.lead.call(&s.w, "lead_plan", plan("plan", 1, json!({"title":"Year in the page"})));
    assert_eq!(named.await.unwrap()["title"], "Year in the page");
    assert_eq!(
        (s.name().await, &s.goal().await["title"]),
        ("Year in the page".into(), &json!("Year in the page"))
    );
    assert!(!clean(&s.w.checkout(s.task).await), "its edits are as they were");
    // The name is not the automatic one any more, so it stays.
    let again = s.lead.call(&s.w, "lead_plan", plan("more", 2, json!({"title":"Something else"})));
    assert_eq!(again.await.unwrap()["title"], "Year in the page");
    // What needs a clean checkout says how to get one.
    let new = json!({"requestId":"add","name":"Build","role":"builder","group":"Code","scope":["src"],
        "brief":"Build it","after":[]});
    let refused = s.lead.call(&s.w, "lead_task", new).await.unwrap_err();
    assert!(refused["message"].as_str().unwrap().contains("lead_commit"), "{refused}");
    s.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_name_that_a_person_gave_stays() {
    let mut s = Small::new("Show the year", "Show the year").await;
    let path = format!("/api/desktop-workspace/tasks/{}", s.task);
    let patch =
        s.w.window_request(&s.w.token, http::Method::PATCH, &path, Some(json!({"name":"My page"})));
    s.w.receive(patch).await.ok();
    let plan = json!({"requestId":"plan","revision":1,"criteria":["Year is shown"],"summary":"Year",
        "next":"Commit it","title":"Year in the page"});
    s.lead.call(&s.w, "lead_plan", plan).await.unwrap();
    assert_eq!(s.name().await, "My page");
    s.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refusal_says_what_to_do() {
    let mut w = World::new().await;
    let (_, lead) = start(&w).await;
    let child = add(&w, &lead, 2, "builder").await;
    let new = |after: i64| {
        json!({"requestId":format!("after-{after}"),"name":"Later","role":"builder",
        "group":"Code","scope":["docs"],"brief":"Write it down","after":[after]})
    };
    let refused = lead.call(&w, "lead_task", new(99)).await.unwrap_err();
    assert_eq!(
        refused["message"],
        format!(
            "after names task 99, which is not a task of this goal. Use the child ids lead_task answered: {child}."
        )
    );
    // Refused, it changed nothing, so the corrected call may have the same id.
    let mut right = new(99);
    right["after"] = json!([child]);
    let made = lead.call(&w, "lead_task", right.clone()).await.unwrap();
    assert!(made["next"].as_str().unwrap().contains("lead_dispatch"), "{made}");
    assert_eq!(lead.call(&w, "lead_task", right).await.unwrap(), made, "once, as ever");
    let refused = lead.call(&w, "lead_task", new(99)).await.unwrap_err();
    assert!(refused["message"].as_str().unwrap().contains("Use a new one"), "{refused}");
    let wrong = json!({"requestId":"wrong","child":99,"instruction":"Go"});
    let refused = lead.call(&w, "lead_dispatch", wrong).await.unwrap_err();
    assert!(refused["message"].as_str().unwrap().contains(&format!("answered: {child}, ")));

    // Every line that is too long at once, and nothing is claimed: the same id works after it.
    let plan = |summary: String, outcome: String| {
        json!({"requestId":"again","revision":4,
        "summary":summary,"next":"Go on","criteria":["Builds",outcome],"title":"t".repeat(50)})
    };
    let refused =
        lead.call(&w, "lead_plan", plan("s".repeat(72), "o".repeat(44))).await.unwrap_err();
    assert_eq!(
        refused["message"],
        "Too long: summary has 72 of 60 characters, outcome 2 has 44 of 40 characters, title has 50 of 40 characters. Nothing was changed. Correct all and call again."
    );
    let mut short = plan("Shorter".into(), "Runs".into());
    short["title"] = json!("Runnable example");
    lead.call(&w, "lead_plan", short).await.unwrap();
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_scope_grows_while_nobody_else_has_it() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let child = add(&w, &lead, 2, "builder").await;
    let (worker, ticket) = dispatch(&w, &lead, 3, child).await;
    let folder = w.checkout(child).await;
    std::fs::write(folder.join("README.md"), "# Changed\n").unwrap();
    let report = |id: &str, ticket: &Value| {
        json!({"requestId":id,"ticket":ticket,"status":"ready",
        "note":"Done","files":["README.md"]})
    };
    let refused = worker.call(&w, "worker_report", report("early", &ticket)).await.unwrap_err();
    let said = refused["message"].as_str().unwrap();
    assert!(said.starts_with("README.md is outside this assignment, which has src."), "{said}");

    let other = json!({"requestId":"other","name":"Docs","role":"builder","group":"Docs",
        "scope":["README.md"],"brief":"Write it down","after":[]});
    let other = lead.call(&w, "lead_task", other).await.unwrap()["child"].as_i64().unwrap();
    let (_, docs) = dispatch(&w, &lead, 5, other).await;
    let wider = |id: &str| json!({"requestId":id,"child":child,"instruction":"Take it","scope":["README.md"]});
    let refused = lead.call(&w, "lead_dispatch", wider("taken")).await.unwrap_err();
    assert!(refused["message"].as_str().unwrap().contains("overlapping"), "{refused}");
    let hold = json!({"requestId":"hold","child":other,"reason":"Not needed"});
    lead.call(&w, "lead_hold", hold).await.unwrap();
    assert!(docs.is_string());
    lead.call(&w, "lead_dispatch", wider("free")).await.unwrap();
    let goal = w.get(format!("{API}/{task}")).await.ok()["goal"].clone();
    let row = goal["workers"].as_array().unwrap().iter().find(|row| row["task"] == child).unwrap();
    assert_eq!(row["scope"], json!(["src", "README.md"]));
    worker.call(&w, "worker_report", report("now", &row["ticket"])).await.unwrap();
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_worker_that_ends_without_a_report_is_told_before_its_lead() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let child = add(&w, &lead, 2, "builder").await;
    let go = json!({"requestId":"go","child":child,"instruction":"Try it, then give up"});
    lead.call(&w, "lead_dispatch", go).await.unwrap();
    let goal = w.get(format!("{API}/{task}")).await.ok()["goal"].clone();
    let ticket = &goal["workers"][0]["ticket"];
    let prompts =
        || w.agent.prompts().iter().map(|text| Envelope::decode(text)).collect::<Vec<_>>();
    let note = eventually(async || {
        prompts().into_iter().filter(|told| !told.updates.is_empty()).find_map(|told| told.note)
    })
    .await;
    for part in ["Stopped without handing in", "\"blocked\"", "give its work to another agent"] {
        assert!(note.contains(part), "{part}: {note}");
    }
    let about =
        |told: &&Envelope| told.text.contains(&format!("ticket {}", ticket.as_str().unwrap()));
    assert_eq!(prompts().iter().filter(about).count(), 1);
    // How the assignment itself asks for the result.
    let raw = w.agent.prompts();
    let brief = raw.iter().find(|text| text.contains("\"purpose\":\"assignment\"")).unwrap();
    assert!(
        brief.contains("the way the note below says") && !brief.contains("final reply"),
        "{brief}"
    );
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_goal_does_not_rest_halfway() {
    let mut s = Small::new("Feature", "Change the page, then wait").await;
    s.write("# One\n").await;
    let candidate = s.goal().await["candidate"].clone();
    let commit = json!({"requestId":"small","files":["README.md"],"candidate":candidate,"message":"Change the page"});
    s.lead.call(&s.w, "lead_commit", commit).await.unwrap();
    s.w.agent.go_on();
    // One after the other, each as long as only the lead can go on.
    let candidate = s.goal().await["candidate"].as_str().unwrap().to_owned();
    let told = s.reminded(1).await;
    assert!(told.contains("nobody has checked") && told.contains(&candidate), "{told}");
    let verifier = add(&s.w, &s.lead, 2, "verifier").await;
    s.tell("Thanks").await;
    let told = s.reminded(2).await;
    assert!(
        told.contains(&format!("{verifier} (verifier)")) && told.contains("lead_dispatch"),
        "{told}"
    );
    s.still(2).await;

    // Passed is what it ran. What it says it ran is in its note.
    let (checker, ticket) = dispatch(&s.w, &s.lead, 3, verifier).await;
    let proof = |ran: &str| {
        json!({"requestId":"checked","ticket":ticket,"status":"checked","note":"Fine",
        "evidence":{"candidate":candidate,"checks":[{"criterion":"Change the page","ran":ran,
            "observation":"The heading is there","verdict":"passed"}]}})
    };
    let read = proof("git show HEAD:README.md");
    let refused = checker.call(&s.w, "worker_report", read).await.unwrap_err();
    assert_eq!(refused["code"], "nothing-ran");
    // Without an id the same call is the same report.
    let begun = json!({"ticket":ticket,"status":"progress","note":"Opening it"});
    let first = checker.call(&s.w, "worker_report", begun.clone()).await.unwrap();
    assert_eq!(checker.call(&s.w, "worker_report", begun).await.unwrap(), first);
    // And what it found may stand beside the evidence instead of in it.
    let mut ran = proof("Opened the page");
    let evidence = ran.as_object_mut().unwrap().remove("evidence").unwrap();
    ran.as_object_mut().unwrap().extend(evidence.as_object().unwrap().clone());
    checker.call(&s.w, "worker_report", ran).await.unwrap();
    let goal = s.goal().await;
    assert_eq!(goal["workers"][0]["note"], "Fine\nRan: Opened the page");
    assert!(goal["proof"]["checks"][0].get("ran").is_none(), "desktops know no such field");
    s.tell("And now?").await;
    s.still(2).await;
    s.w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_person_decides_while_an_agent_reports() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let child = add(&w, &lead, 2, "builder").await;
    // A worker is called what its task is called, wherever its returns are shown.
    let rows =
        w.get(format!("/api/desktop-workspace/tasks/{child}/sessions?view=roots")).await.ok();
    assert_eq!(rows["items"][0]["name"], "builder", "{rows}");
    let choice = json!({"title":"Which platform?","reason":"Choose coverage","measures":["Systems"],"options":[
        {"title":"Both","values":["2"],"risk":"Time","impacts":[]},
        {"title":"One","values":["1"],"risk":"Coverage","impacts":[]}],"recommend":0,"waiting":"Tests","continues":"Design","evidence":"CI","urgent":false,"delegable":false});
    let ask = json!({"revision":3,"requestId":"ask","choice":choice});
    lead.call(&w, "lead_question", ask).await.unwrap();
    let (worker, ticket) = dispatch(&w, &lead, 4, child).await;
    let url = format!("{API}/{task}");
    let shown = w.get(&url).await.ok()["goal"].clone();
    let stuck =
        json!({"requestId":"stuck","ticket":ticket,"status":"blocked","note":"No compiler"});
    worker.call(&w, "worker_report", stuck).await.unwrap();
    assert!(w.get(&url).await.ok()["goal"]["basis"].as_i64() > shown["revision"].as_i64());
    // Each was clicked on what was shown before the report.
    let mut id = 0;
    let mut say = |command: Value| {
        id += 1;
        json!({"requestId":format!("late-{id}"),"task":task,"revision":shown["revision"],"command":command})
    };
    let question = &shown["question"]["id"];
    w.post(API, say(json!({"action":"defer","question":question}))).await.ok();
    let other =
        json!({"action":"decide","question":"another","answer":{"kind":"option","index":0}});
    assert_eq!(w.post(API, say(other)).await.status, 409, "not the one that is open");
    let answer =
        json!({"action":"decide","question":question,"answer":{"kind":"option","index":0}});
    w.post(API, say(answer.clone())).await.ok();
    assert_eq!(w.post(API, say(answer)).await.status, 409, "it was answered");
    w.post(API, say(json!({"action":"pause","paused":true}))).await.ok();
    assert_eq!(w.post(API, say(json!({"action":"pause","paused":true}))).await.status, 409);
    w.post(API, say(json!({"action":"pause","paused":false}))).await.ok();
    // What does not name what it is about still needs the latest plan.
    let limits = json!({"action":"limits","limits":{"integrate":false}});
    assert_eq!(w.post(API, say(limits)).await.status, 409);
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_result_is_combined_although_another_worker_reports() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let first = add(&w, &lead, 2, "builder").await;
    let other = json!({"requestId":"other","name":"Docs","role":"builder","group":"Docs",
        "scope":["README.md"],"brief":"Write it down","after":[]});
    let second = lead.call(&w, "lead_task", other).await.unwrap()["child"].as_i64().unwrap();
    let (builder, one) = dispatch(&w, &lead, 4, first).await;
    let (writer, two) = dispatch(&w, &lead, 5, second).await;
    let ready = |id: &str, ticket: &Value, file: &str| {
        json!({"requestId":id,"ticket":ticket,
        "status":"ready","note":"Done","files":[file]})
    };
    std::fs::write(w.checkout(first).await.join("src/main.rs"), "one\n").unwrap();
    std::fs::write(w.checkout(second).await.join("README.md"), "two\n").unwrap();
    let done = builder.call(&w, "worker_report", ready("one", &one, "src/main.rs")).await.unwrap();
    let (seen, tip) = (done["revision"].clone(), done["updates"]["workers"][0]["tip"].clone());
    writer.call(&w, "worker_report", ready("two", &two, "README.md")).await.unwrap();
    w.until(first, "ready").await;
    let url = format!("{API}/{task}");
    let goal = w.get(&url).await.ok()["goal"].clone();
    assert!(goal["basis"].as_i64() > seen.as_i64(), "the other report came later");
    let join = json!({"requestId":"join","revision":seen,"child":first,"tip":tip,"candidate":goal["candidate"]});
    lead.call(&w, "lead_integrate", join).await.unwrap();
    assert_eq!(w.get(&url).await.ok()["goal"]["workers"][0]["state"], "integrated");

    // What the person says meanwhile may change what is wanted.
    let (session, seen) = (w.session(task).await, w.get(&url).await.ok()["goal"].clone());
    let chat = format!("/api/desktop-workspace/tasks/{task}/sessions/{session}/chat");
    let say = json!({"type":"send","text":"Leave the docs","queue":true,"deliveryId":crate::chat::uuid()});
    w.post(&chat, say).await.ok();
    let tip = &seen["workers"][1]["tip"];
    let join = json!({"requestId":"late","revision":seen["revision"],"child":second,"tip":tip,"candidate":seen["candidate"]});
    assert_eq!(lead.call(&w, "lead_integrate", join).await.unwrap_err()["code"], "stale-plan");
    w.close().await;
}
