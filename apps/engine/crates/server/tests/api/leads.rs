use crate::{browser::Agent, world::World};
use serde_json::{Value, json};
mod agents;
mod delivery;
mod desk;
mod ending;
mod repos;
const API: &str = "/api/desktop-workspace/leads";

async fn start(w: &World) -> (i64, Agent) {
    let (_, repo) = w.project("Work").await;
    let task = w.task(repo, "Feature").await;
    let session = w.session(task).await;
    let request = json!({"requestId":"first","task":task,"revision":0,"command":{"action":"start","session":session,"brief":"Make the example runnable","limits":{"parallel":3,"assignments":12,"integrate":true}}});
    let receipt = w.post(API, request.clone()).await.ok();
    assert_eq!(receipt, w.post(API, request).await.ok());
    let lead = Agent::launched(w, 1).await;
    let guide = lead.call(w, "lead_brief", json!({})).await.unwrap();
    assert_eq!(guide["goal"]["task"], task);
    lead.call(w,"lead_plan",json!({"requestId":"plan","revision":1,"criteria":["Build passes"],"summary":"Example","next":"Compile it"})).await.unwrap();
    (task, lead)
}

async fn add(w: &World, lead: &Agent, revision: i64, role: &str) -> i64 {
    let new = json!({"revision":revision,"requestId":format!("add{revision}"),"name":role,"role":role,"group":"Code","scope":["src"],"brief":"Check the example","after":[]});
    let reply = lead.call(w, "lead_task", new.clone()).await.unwrap();
    assert_eq!(reply, lead.call(w, "lead_task", new).await.unwrap());
    reply["child"].as_i64().unwrap()
}

async fn dispatch(w: &World, lead: &Agent, revision: i64, child: i64) -> (Agent, Value) {
    let before = w.agent.launches().len();
    let ask = json!({"revision":revision,"requestId":format!("go{revision}"),"child":child,"instruction":"Check the example"});
    lead.call(w, "lead_dispatch", ask).await.unwrap();
    let worker = Agent::launched(w, before + 1).await;
    let brief = worker.call(w, "lead_brief", json!({})).await.unwrap();
    let ticket = brief["goal"]["workers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["task"] == child)
        .unwrap()["ticket"]
        .clone();
    (worker, ticket)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn direct_steering_advances_the_plan_and_fences_old_reports() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let child = add(&w, &lead, 2, "builder").await;
    let (worker, ticket) = dispatch(&w, &lead, 3, child).await;
    let session = w.session(task).await;
    let chat = format!("/api/desktop-workspace/tasks/{task}/sessions/{session}/chat");
    let say = json!({"type":"send","text":"Keep one region only","queue":true,"deliveryId":crate::chat::uuid()});
    w.post(&chat, say.clone()).await.ok();
    w.post(&chat, say.clone()).await.ok();
    let report = json!({"revision":4,"requestId":"old","status":"progress","ticket":ticket,"note":"Old plan"});
    assert_eq!(worker.call(&w, "worker_report", report).await.unwrap_err()["code"], "stale-plan");
    let actual = lead.call(&w, "lead_brief", json!({})).await.unwrap();
    assert_eq!(actual["goal"]["revision"], 5);
    assert_ne!(actual["goal"]["workers"][0]["note"], "Old plan");
    let talks = w.get(format!("{API}/{task}")).await.ok()["talks"].clone();
    assert_eq!(talks.as_array().unwrap().len(), 1);
    assert_eq!(talks[0]["id"], say["deliveryId"]);
    assert_eq!(talks[0]["text"], "Keep one region only");
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn verification_completes_with_32_occupied_workspaces() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let tasks = "/api/desktop-workspace/tasks";
    let repo = w.get(format!("{tasks}/{task}")).await.ok()["repoId"].as_i64().unwrap();
    // The lead owns the first checkout. The other 31 belong to unrelated tasks.
    for i in 1..32 {
        w.task(repo, &format!("Other work {i}")).await;
    }
    let detail = format!("{API}/{task}");
    let candidate = w.get(&detail).await.ok()["goal"]["candidate"].clone();
    let verifier = add(&w, &lead, 2, "verifier").await;
    let active = w.get(format!("{tasks}?state=active&limit=50")).await.ok();
    let rows = active["items"].as_array().unwrap();
    assert_eq!(rows.len(), 33);
    assert!(rows.iter().all(|row| row["state"] == "ready"));
    w.task(repo, "Ordinary task above 32").await;
    let (checker, ticket) = dispatch(&w, &lead, 3, verifier).await;
    checker.call(&w, "worker_report", json!({
        "requestId":"checked","status":"checked","ticket":ticket,"note":"Verified",
        "evidence":{"candidate":candidate,"checks":[
            {"criterion":"Build passes","ran":"cargo test","observation":"Compiled the example","verdict":"passed"}
        ]}
    })).await.unwrap();
    let result = w.get(&detail).await.ok();
    assert_eq!(result["goal"]["proof"]["candidate"], candidate);
    assert_eq!(result["goal"]["proof"]["checks"][0]["verdict"], "passed");
    w.until(verifier, "finished").await;
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn release_waits_for_the_final_reply_and_respects_keep_open() {
    let mut w = World::new().await;
    let (_, lead) = start(&w).await;
    let tasks = "/api/desktop-workspace/tasks";
    let child = add(&w, &lead, 2, "investigator").await;
    lead.call(
        &w,
        "lead_dispatch",
        json!({"revision":3,"requestId":"start-review",
        "child":child,"instruction":"Review and wait"}),
    )
    .await
    .unwrap();
    let worker = Agent::launched(&w, 2).await;
    let brief = worker.call(&w, "lead_brief", json!({})).await.unwrap();
    let ticket = &brief["goal"]["workers"][0]["ticket"];
    let report = |ticket: &Value| {
        json!({"requestId":"reviewed","ticket":ticket,
        "status":"ready","note":"Reviewed"})
    };
    worker.call(&w, "worker_report", report(ticket)).await.unwrap();
    assert_eq!(w.get(format!("{tasks}/{child}")).await.ok()["state"], "ready");
    w.agent.go_on();
    tokio::time::timeout(std::time::Duration::from_secs(15), w.until(child, "finished"))
        .await
        .expect("the investigation was released after its reply");
    let kept = add(&w, &lead, 5, "investigator").await;
    w.post(format!("{tasks}/{kept}/keep-open"), json!({})).await.ok();
    let (reviewer, ticket) = dispatch(&w, &lead, 6, kept).await;
    reviewer.call(&w, "worker_report", report(&ticket)).await.unwrap();
    assert_eq!(w.get(format!("{tasks}/{kept}")).await.ok()["state"], "ready");
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn integrated_builder_resumes_in_a_new_checkout_for_a_failed_check() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let tasks = "/api/desktop-workspace/tasks";
    let detail = format!("{API}/{task}");
    let repo = w.get(format!("{tasks}/{task}")).await.ok()["repoId"].as_i64().unwrap();
    let candidate = w.get(&detail).await.ok()["goal"]["candidate"].clone();
    let builder = add(&w, &lead, 2, "builder").await;
    let original = w.checkout(builder).await;
    let session = w.session(builder).await;
    let (worker, ticket) = dispatch(&w, &lead, 3, builder).await;
    std::fs::write(original.join("src/main.rs"), "first version").unwrap();
    let report = json!({"requestId":"submit","ticket":ticket,"status":"ready",
        "note":"First attempt","files":["src/main.rs"]});
    let result = worker.call(&w, "worker_report", report).await.unwrap();
    let tip = &result["updates"]["workers"][0]["tip"];
    assert_eq!(w.get(format!("{tasks}/{builder}")).await.ok()["state"], "ready");
    lead.call(
        &w,
        "lead_integrate",
        json!({"requestId":"integrate","revision":5,
        "candidate":candidate,"child":builder,"tip":tip}),
    )
    .await
    .unwrap();
    w.until(builder, "finished").await;

    let other = w.task(repo, "Independent work").await;
    assert_eq!(w.checkout(other).await, original);
    assert_ne!(std::fs::read_to_string(original.join("src/main.rs")).unwrap(), "first version");
    std::fs::write(original.join("notes"), "keep this").unwrap();
    let verifier = add(&w, &lead, 6, "verifier").await;
    let (checker, check) = dispatch(&w, &lead, 7, verifier).await;
    checker
        .call(
            &w,
            "worker_report",
            json!({"requestId":"failure","ticket":check,
            "status":"checked","note":"Needs changes","evidence":{"candidate":tip,"checks":[
                {"criterion":"Build passes","ran":"cargo test","observation":"Syntax error","verdict":"failed"}
            ]}}),
        )
        .await
        .unwrap();
    w.until(verifier, "finished").await;
    let (_, next) = dispatch(&w, &lead, 9, builder).await;
    assert_ne!(ticket, next);
    let restored = w.checkout(builder).await;
    assert_ne!(restored, original);
    assert_eq!(w.session(builder).await, session);
    assert_eq!(w.agent.launches().last().unwrap().cwd, restored);
    assert_eq!(std::fs::read_to_string(restored.join("src/main.rs")).unwrap(), "first version");
    assert_eq!(std::fs::read_to_string(original.join("notes")).unwrap(), "keep this");
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dependencies_overlap_and_role_limits_are_enforced_by_the_engine() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let first = add(&w, &lead, 2, "builder").await;
    let second = add(&w, &lead, 3, "builder").await;
    let (worker, ticket) = dispatch(&w, &lead, 4, first).await;
    let conflicting =
        json!({"revision":5,"requestId":"conflict","child":second,"instruction":"Change src too"});
    assert!(lead.call(&w, "lead_dispatch", conflicting).await.is_err());
    let dependency = json!({"revision":5,"requestId":"requires","name":"Investigate","role":"investigator","group":"Checks","scope":["tests"],"brief":"Measure once","after":[first]});
    let waiting = lead.call(&w, "lead_task", dependency).await.unwrap()["child"].clone();
    assert!(
        lead.call(
            &w,
            "lead_dispatch",
            json!({"revision":6,"requestId":"early","child":waiting,"instruction":"Measure"})
        )
        .await
        .is_err()
    );
    let independent = add(&w, &lead, 6, "investigator").await;
    let (peer, peer_ticket) = dispatch(&w, &lead, 7, independent).await;
    let write = json!({"revision":8,"requestId":"write","ticket":peer_ticket,"status":"ready","note":"Extra work","files":["src/main.rs"]});
    assert!(peer.call(&w, "worker_report", write).await.is_err());
    let cross = json!({"revision":8,"requestId":"cross","ticket":ticket,"status":"ready","note":"Other","files":["README.md"]});
    assert!(worker.call(&w, "worker_report", cross).await.is_err());
    w.post(API,json!({"task":task,"requestId":"pause","revision":8,"command":{"action":"pause","paused":true}})).await.ok();
    assert_eq!(w.get(format!("{API}/{task}")).await.ok()["goal"]["paused"], true);
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn changed_base_and_conflict_leave_both_candidates_intact() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let child = add(&w, &lead, 2, "builder").await;
    let (worker, ticket) = dispatch(&w, &lead, 3, child).await;
    let root = w.checkout(task).await;
    let folder = w.checkout(child).await;
    tokio::fs::write(folder.join("src/main.rs"), "builder work\n").await.unwrap();
    let report = json!({"revision":4,"requestId":"ready","status":"ready","ticket":ticket,
        "files":["src/main.rs"],"note":"Local build complete"});
    worker.call(&w, "worker_report", report).await.unwrap();
    let original = w.get(format!("{API}/{task}")).await.ok()["goal"].clone();
    let tip = &original["workers"][0]["tip"];
    tokio::fs::write(root.join("src/main.rs"), "local change\n").await.unwrap();
    let merge = json!({"revision":5,"requestId":"dirty","child":child,"tip":tip,"candidate":original["candidate"]});
    assert!(lead.call(&w, "lead_integrate", merge).await.is_err());
    let saved = tokio::process::Command::new("git")
        .current_dir(&root)
        .args(["commit", "-am", "Local change"])
        .output()
        .await
        .unwrap();
    assert!(saved.status.success());
    lead.call(
        &w,
        "lead_plan",
        json!({"revision":5,"requestId":"refresh","summary":"Base moved",
        "next":"Check for conflicts","criteria":["Build passes"]}),
    )
    .await
    .unwrap();
    let current = w.get(format!("{API}/{task}")).await.ok()["goal"].clone();
    let merge = json!({"revision":6,"requestId":"conflict","child":child,"tip":tip,"candidate":current["candidate"]});
    assert_eq!(lead.call(&w, "lead_integrate", merge).await.unwrap_err()["code"], "sync-conflict");
    assert_eq!(
        tokio::fs::read_to_string(root.join("src/main.rs")).await.unwrap().replace("\r\n", "\n"),
        "local change\n"
    );
    assert_eq!(
        tokio::fs::read_to_string(folder.join("src/main.rs")).await.unwrap().replace("\r\n", "\n"),
        "builder work\n"
    );
    let clean = tokio::process::Command::new("git")
        .current_dir(root)
        .args(["status", "--porcelain"])
        .output()
        .await
        .unwrap();
    assert!(clean.status.success() && clean.stdout.is_empty());
    assert_eq!(
        w.get(format!("{API}/{task}")).await.ok()["goal"]["workers"][0]["state"],
        "returned"
    );
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn real_checkout_return_integration_and_independent_check() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let child = add(&w, &lead, 2, "builder").await;
    // Keep the mock provider in its turn while it submits its report, just as
    // an agent does before returning to the lead.
    lead.call(
        &w,
        "lead_dispatch",
        json!({"revision":3,"requestId":"go","child":child,"instruction":"Build and wait"}),
    )
    .await
    .unwrap();
    let worker = Agent::launched(&w, 2).await;
    let ticket =
        worker.call(&w, "lead_brief", json!({})).await.unwrap()["goal"]["workers"][0]["ticket"]
            .clone();
    let folder = w.checkout(child).await;
    assert_ne!(folder, w.checkout(task).await);
    std::fs::write(folder.join("src/main.rs"), "fn main(){println!(\"works\");}\n").unwrap();
    let report = json!({"revision":4,"requestId":"ready","status":"ready","note":"Compiled","ticket":ticket,"files":["src/main.rs"]});
    assert!(lead.call(&w, "worker_report", report.clone()).await.is_err());
    assert!(worker.call(&w,"lead_plan",json!({"revision":4,"requestId":"bad","summary":"change","next":"change","criteria":["wrong"]})).await.is_err());
    assert!(worker.call(&w, "get_task", json!({"taskId":9999})).await.is_err());
    assert!(
        worker.call(&w, "create_task", json!({"name":"Unplanned","requestId":"x"})).await.is_err()
    );
    let first = worker.call(&w, "worker_report", report.clone()).await.unwrap();
    assert_eq!(first["updates"]["workers"][0]["state"], "returned");
    assert_eq!(worker.call(&w, "worker_report", report).await.unwrap(), first);
    w.agent.go_on();
    let received = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let received: Vec<_> =
                w.agent.prompts().iter().map(|text| session::Envelope::decode(text)).collect();
            if received.iter().any(|prompt| !prompt.updates.is_empty()) {
                return received;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the lead should receive its cross-task outcome");
    for (tool, context) in
        [("lead_plan", "lead_integrate"), ("worker_report", ticket.as_str().unwrap())]
    {
        let note = received
            .iter()
            .filter_map(|prompt| prompt.note.as_deref())
            .find(|note| note.contains(tool) && note.contains(context))
            .unwrap_or_else(|| panic!("missing instructions for {tool}"));
        assert!(note.contains("own shell tool") && note.contains("read-only Git"), "{note}");
        assert!(note.contains("run_terminal only") && note.contains("take over"), "{note}");
        assert!(note.contains("Never stage, commit or merge with Git"), "{note}");
        assert!(note.contains("Only they make branches and worktrees"), "{note}");
    }
    let update = received
        .into_iter()
        .find(|prompt| !prompt.updates.is_empty())
        .expect("the caller received a cross-task outcome")
        .note
        .unwrap();
    let tip = &first["updates"]["workers"][0]["tip"];
    let plan: Value = serde_json::from_str(&update[update.find('{').unwrap()..]).unwrap();
    let returned = &plan["returns"][0];
    assert_eq!(&returned["tip"], tip);
    assert_eq!(returned["task"], child);
    let integrate = json!({"revision":plan["revision"],"requestId":"join","child":returned["task"],"tip":returned["tip"],"candidate":plan["candidate"]});
    lead.call(&w, "lead_integrate", integrate).await.unwrap();
    assert!(
        std::fs::read_to_string(w.checkout(task).await.join("src/main.rs"))
            .unwrap()
            .contains("works")
    );
    let verifier = add(&w, &lead, 6, "verifier").await;
    let (checker, ticket) = dispatch(&w, &lead, 7, verifier).await;
    let proof = json!({"revision":8,"requestId":"check","ticket":ticket,"status":"checked","note":"Evidence returned","evidence":{
        "candidate":tip,"checks":[{"criterion":"Build passes","ran":"cargo test","observation":"Compiled the example","verdict":"passed"}],"gaps":"Windows only","risk":"Portability","undo":"Revert the change"}});
    let mut wrong = proof.clone();
    wrong["requestId"] = json!("wrong-tip");
    wrong["evidence"]["candidate"] = plan["candidate"].clone();
    assert!(checker.call(&w, "worker_report", wrong).await.is_err());
    checker.call(&w, "worker_report", proof).await.unwrap();
    lead.call(&w, "save_task_artefact", json!({
        "id":"result","title":"Test observation","format":"markdown","content":"Compiled the example"
    })).await.unwrap();
    lead.call(
        &w,
        "lead_result",
        json!({
            "requestId":"attach","revision":9,"candidate":tip,"id":"result","version":1
        }),
    )
    .await
    .unwrap();
    w.post(API,json!({"task":task,"requestId":"accept","revision":10,"command":{"action":"accept","candidate":tip}})).await.ok();
    let detail = format!("{API}/{task}");
    assert_eq!(w.get(&detail).await.ok()["goal"]["proof"]["stale"], false);
    let checked = w.get(&detail).await.ok();
    assert_eq!(checked["goal"]["proof"]["accepted"], true);
    assert_eq!(checked["goal"]["proof"]["result"]["id"], "result");
    std::fs::write(w.checkout(task).await.join("README.md"), "user work").unwrap();
    assert_eq!(w.get(&detail).await.ok()["goal"]["proof"]["stale"], true);
    w.restart().await;
    assert_eq!(w.get(API).await.ok()["items"][0]["done"], 2);
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn one_answer_across_windows_and_safe_handback() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let child = add(&w, &lead, 2, "builder").await;
    let choice = json!({"title":"Which platform?","reason":"Choose coverage","measures":["Systems"],"options":[
        {"title":"Both","values":["2"],"risk":"Time","impacts":[{"task":child,"brief":"Check two systems"}]},
        {"title":"One","values":["1"],"risk":"Coverage","impacts":[]}],"recommend":0,"waiting":"Tests blocked","continues":"Design","evidence":"CI coverage","urgent":false,"delegable":false});
    lead.call(&w, "lead_question", json!({"revision":3,"requestId":"ask","choice":choice}))
        .await
        .unwrap();
    let desk = w.get(API).await.ok();
    let id = &desk["items"][0]["question"]["id"];
    let answer = |key: &str| json!({"revision":4,"requestId":key,"task":task,"command":{"action":"decide","question":id,"answer":{"kind":"option","index":0}}});
    let (a, b) = tokio::join!(w.post(API, answer("a")), w.post(API, answer("b")));
    assert_ne!(a.status.is_success(), b.status.is_success());
    let url = format!("{API}/{task}");
    assert_eq!(w.get(&url).await.ok()["goal"]["workers"][0]["brief"], "Check two systems");
    w.post(API, json!({"task":task,"revision":5,"requestId":"undo","command":{"action":"undo"}}))
        .await
        .ok();
    let (_worker, _) = dispatch(&w, &lead, 6, child).await;
    let session = w.session(child).await;
    w.post(API,json!({"task":task,"revision":7,"requestId":"take","command":{"action":"take","child":child}})).await.ok();
    let chat = format!("/api/desktop-workspace/tasks/{child}/sessions/{session}/chat");
    w.restart().await;
    let say = json!({"type":"send","text":"hi","queue":false,"deliveryId":crate::chat::uuid()});
    assert!(!w.post(&chat, say).await.status.is_success());
    let back = json!({"task":task,"revision":8,"requestId":"back","command":{"action":"handback","child":child,"note":"Preserve my edits"}});
    let first = w.post(API, back.clone()).await.ok();
    assert_eq!(first, w.post(API, back).await.ok());
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn a_choice_stays_reversible_while_the_lead_acts_on_it() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let child = add(&w, &lead, 2, "builder").await;
    let choice = json!({"title":"Which platform?","reason":"Choose coverage","measures":["Systems","Time"],"options":[
        {"title":"Cover both","values":["2","A day"],"risk":"Time","impacts":[{"task":child,"brief":"Check two systems"}]},
        {"title":"Cover one","values":["1","An hour"],"risk":"Coverage","impacts":[]}],"better":[0,1],"recommend":0,"waiting":"Tests blocked","continues":"Design","evidence":"CI coverage","urgent":false,"delegable":false});
    let mut uneven = choice.clone();
    uneven["better"] = json!([0, 7]);
    let ask = |key: &str, choice: &Value| json!({"revision":3,"requestId":key,"choice":choice});
    assert!(lead.call(&w, "lead_question", ask("uneven", &uneven)).await.is_err());
    lead.call(&w, "lead_question", ask("ask", &choice)).await.unwrap();
    let url = format!("{API}/{task}");
    let question = w.get(&url).await.ok()["goal"]["question"].clone();
    assert_eq!(question["choice"]["better"], json!([0, 1]));
    let answer = json!({"revision":4,"requestId":"take","task":task,"command":{"action":"decide","question":question["id"],"answer":{"kind":"option","index":0,"note":"Linux first"}}});
    w.post(API, answer).await.ok();
    let goal = w.get(&url).await.ok()["goal"].clone();
    assert_eq!(goal["changes"][0], "Chose Cover both. Linux first");
    assert_eq!(goal["dated"].as_array().map(Vec::len), goal["changes"].as_array().map(Vec::len));

    // The lead reacts at once, and the person can still change their mind.
    let plan = json!({"revision":5,"requestId":"react","summary":"Two systems","next":"Linux run","criteria":["Build passes"]});
    lead.call(&w, "lead_plan", plan).await.unwrap();
    assert_eq!(w.get(&url).await.ok()["goal"]["undo"]["chosen"], "Cover both");
    w.post(API, json!({"task":task,"revision":6,"requestId":"undo","command":{"action":"undo"}}))
        .await
        .ok();
    let goal = w.get(&url).await.ok()["goal"].clone();
    assert_eq!(goal["question"]["id"], question["id"]);
    assert_eq!(goal["workers"][0]["brief"], "Check the example");
    assert_eq!(goal["undo"], Value::Null);
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn a_window_on_a_plan_hears_what_its_agents_do() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let child = add(&w, &lead, 2, "builder").await;
    let session = w.session(child).await;
    let mut plan = w.changes(None, &format!("?task={task}")).await;
    let mut other = w.changes(None, "").await;
    let go = json!({"revision":3,"requestId":"go","child":child,"instruction":"Say something, then wait"});
    lead.call(&w, "lead_dispatch", go).await.unwrap();
    // Whether a change that says what the agents do names this one.
    let said = |change: &Value| {
        let rows = change["doing"].as_array()?;
        let row = rows.iter().find(|row| row["session"] == session);
        Some(row.is_some_and(|row| row["detail"].as_str().unwrap().starts_with("Echo:")))
    };
    while said(&plan.next().await) != Some(true) {}
    let detail = w.get(format!("{API}/{task}")).await.ok();
    let live = detail["live"].as_array().unwrap().iter().find(|live| live["session"] == session);
    assert_eq!(live.unwrap()["harness"], "claude");
    let running = w.get(API).await.ok()["running"].clone();
    assert!(running.as_array().unwrap().contains(&json!(session)), "{running}");
    w.agent.go_on();
    // An agent that is not named any more has stopped.
    while said(&plan.next().await) != Some(false) {}
    // A window that shows no plan is not told.
    while let Ok(change) =
        tokio::time::timeout(std::time::Duration::from_millis(200), other.next()).await
    {
        assert_eq!(change["doing"], Value::Null);
    }
    w.close().await;
}
