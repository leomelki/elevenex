use super::*;
use std::time::Duration;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn desk_identifies_interrupted_leads_even_without_a_pending_reply() {
    let mut w = World::new().await;
    let (_, repo) = w.project("Stopped").await;
    let task = w.task(repo, "Feature").await;
    let session = w.session(task).await;
    w.post(
        API,
        json!({"requestId":"start","task":task,"revision":0,"command":{"action":"start",
        "session":session,"brief":"Read this and wait","limits":{"integrate":true}}}),
    )
    .await
    .ok();
    // A session becomes busy as it connects. Wait for the provider's turn
    // to start before stopping the engine in the middle of that turn.
    tokio::time::timeout(Duration::from_secs(10), async {
        while !w.get(API).await.ok()["started"][session.to_string()].is_number() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("lead started");
    w.restart().await;
    let card = &w.get(API).await.ok()["items"][0];
    assert_eq!(card["talks"], json!([]));
    assert_eq!(card["stopped"], true);
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn promotion_and_dispatch_offer_only_the_tools_each_owner_can_use() {
    let mut w = World::new().await;
    let (_, repo) = w.project("Roles").await;
    let task = w.task(repo, "Feature").await;
    let (ordinary, session) = Agent::start(&w, task).await;
    let ordinary = ordinary.tools(&w).await;
    let has = |tools: &[Value], name: &str| tools.iter().any(|t| t["name"] == name);
    assert!(has(&ordinary, "create_session"));
    assert!(!has(&ordinary, "worker_report") && !has(&ordinary, "lead_task"));
    // The provider launches before it finishes the ordinary turn. Promotion
    // must never interrupt it, even on a busy test machine.
    tokio::time::timeout(Duration::from_secs(10), async {
        let url = format!("/api/desktop-workspace/tasks/{task}/sessions?view=roots");
        while w.get(&url).await.ok()["items"][0]["status"] != "review" {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("ordinary turn completed before promotion");
    let request = json!({"requestId":"promote","task":task,"revision":0,"command":{"action":"start",
        "session":session,"brief":"Work in parallel","limits":{"integrate":true}}});
    w.post(API, request).await.ok();
    let lead = Agent::launched(&w, 2).await;
    let manager = lead.tools(&w).await;
    assert!(has(&manager, "lead_task") && has(&manager, "lead_brief"));
    assert!(!has(&manager, "worker_report") && !has(&manager, "create_session"));
    let child = add(&w, &lead, 1, "builder").await;
    let (worker, _) = dispatch(&w, &lead, 2, child).await;
    let assignment = worker.tools(&w).await;
    assert!(!has(&assignment, "lead_plan") && !has(&assignment, "send_session_message"));
    assert!(has(&assignment, "lead_brief") && has(&assignment, "review_changes"));
    // A windowless command alone is no reason to open a terminal for the person.
    for tools in [&ordinary, &manager, &assignment] {
        let description = |name: &str| {
            tools.iter().find(|t| t["name"] == name).unwrap()["description"].as_str().unwrap()
        };
        let run = description("run_terminal");
        assert!(run.contains("only when") && run.contains("take over"), "{run}");
        for name in ["run_terminal", "write_terminal", "start_app"] {
            assert!(description(name).contains("own shell tool"), "{name}");
        }
        assert!(!description("start_app").contains("run_terminal"));
    }
    let report = assignment.iter().find(|t| t["name"] == "worker_report").unwrap();
    assert!(report["inputSchema"]["properties"].get("revision").is_none());
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn lead_checkout_creation_and_a_human_message_can_arrive_together() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let session = w.session(task).await;
    let path = format!("/api/desktop-workspace/tasks/{task}/sessions/{session}/chat");
    let delivery = crate::chat::uuid();
    let send = json!({"type":"send","text":"Keep the first version small","queue":true,"deliveryId":delivery});
    let (_, response) = tokio::join!(add(&w, &lead, 2, "builder"), w.post(&path, send));
    response.ok();
    let talk = wait_for(&w, task, &json!(delivery), "answered").await;
    assert_eq!(talk["text"], "Keep the first version small");
    assert_eq!(w.get(format!("{API}/{task}")).await.ok()["goal"]["revision"], 4);
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn concurrent_updates_are_scoped_and_do_not_invalidate_decisions() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let first = add(&w, &lead, 2, "builder").await;
    let second = add(&w, &lead, 3, "investigator").await;
    let (builder, ticket) = dispatch(&w, &lead, 4, first).await;
    let (peer, other) = dispatch(&w, &lead, 5, second).await;
    let progress = |id, ticket: &Value| json!({"requestId":id,"ticket":ticket,"status":"progress","note":"Still working"});
    let (a, b) = tokio::join!(
        builder.call(&w, "worker_report", progress("one", &ticket)),
        peer.call(&w, "worker_report", progress("two", &other))
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_ne!(a["revision"], b["revision"]);
    assert_eq!(a["updates"]["workers"][0]["task"], first);
    assert_eq!(a["updates"]["workers"].as_array().unwrap().len(), 1);
    let read = builder.call(&w, "lead_brief", json!({})).await.unwrap();
    assert_eq!(read["goal"]["workers"].as_array().unwrap().len(), 1);
    assert!(!read.to_string().contains(other.as_str().unwrap()));
    assert_eq!(
        builder.call(&w, "lead_brief", json!({})).await.unwrap(),
        json!({"unchanged":true,"revision":8})
    );
    let plan = json!({"requestId":"same","revision":6,"criteria":["Build passes"],"summary":"Example","next":"Compile it"});
    assert_eq!(lead.call(&w, "lead_plan", plan.clone()).await.unwrap()["revision"], 9);
    assert!(builder.call(&w, "worker_report", progress("wrong", &other)).await.is_err());
    let mut stale = plan;
    stale["requestId"] = json!("stale");
    assert_eq!(lead.call(&w, "lead_plan", stale).await.unwrap_err()["code"], "stale-plan");
    let detail = w.get(format!("{API}/{task}")).await.ok();
    assert!(!detail["goal"]["moments"].to_string().contains("Still working"));
    assert!(!detail["goal"]["changes"].to_string().contains("Still working"));
    w.close().await;
}

async fn wait_for(w: &World, task: i64, id: &Value, state: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let response = w.get(format!("{API}/{task}")).await.ok();
            if let Some(item) = response["talks"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["id"] == *id && t["state"] == state)
            {
                return item.clone();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn queued_prompts_stay_on_hold_until_a_person_resumes_after_restart() {
    let mut w = World::new().await;
    let (task, _) = start(&w).await;
    let session = w.session(task).await;
    let tell = |id, text| {
        json!({"requestId":id,"task":task,"revision":2,
        "command":{"action":"tell","mode":"queue","text":text}})
    };
    let first = w.post(API, tell("first-question", "Please wait here")).await.ok();
    wait_for(&w, task, &first["prompt"], "replying").await;
    let second = w.post(API, tell("second-question", "Continue this work")).await.ok();
    assert_eq!(wait_for(&w, task, &second["prompt"], "waiting").await["held"], false);
    w.restart().await;
    wait_for(&w, task, &first["prompt"], "stopped").await;
    w.post(
        API,
        json!({"task":task,"revision":4,"requestId":"read",
        "command":{"action":"read","prompt":first["prompt"]}}),
    )
    .await
    .ok();
    let page = w.get(API).await.ok();
    let row = &page["items"][0];
    assert_eq!(row["projectName"], "Work");
    assert_eq!(row["stopped"], true);
    assert_eq!(row["talks"][0]["id"], second["prompt"]);
    assert_eq!(row["talks"][0]["held"], true);
    assert_eq!(page["running"], json!([]));
    let chat = format!("/api/desktop-workspace/tasks/{task}/sessions/{session}/chat");
    w.post(&chat, json!({"type":"resume-queue"})).await.ok();
    let answered = wait_for(&w, task, &second["prompt"], "answered").await;
    assert_eq!(answered["held"], false);
    assert_eq!(w.get(API).await.ok()["items"][0]["stopped"], false);
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn desk_follow_up_targets_the_exchange_that_was_visible_and_only_acknowledges_after_queuing()
{
    let mut w = World::new().await;
    let (task, _) = start(&w).await;
    let tell = |id, text, mode, reply: &Value| {
        json!({"requestId":id,"task":task,"revision":2,
        "command":{"action":"tell","mode":mode,"text":text,"replyTo":reply}})
    };
    let a =
        w.post(API, tell("first-ask", "What about the chart?", "queue", &Value::Null)).await.ok();
    wait_for(&w, task, &a["prompt"], "answered").await;
    let b =
        w.post(API, tell("later-ask", "What about the index?", "queue", &Value::Null)).await.ok();
    wait_for(&w, task, &b["prompt"], "answered").await;
    let shown = &w.get(API).await.ok()["items"][0]["talks"][0];
    assert_eq!(shown["id"], a["prompt"]);
    assert_eq!(shown["unread"], 2);
    // Cannot steer an idle provider. The answer stays available.
    let failed = w.post(API, tell("not-live", "Please do", "steer", &a["prompt"])).await;
    assert!(!failed.status.is_success());
    assert_eq!(w.get(API).await.ok()["items"][0]["talks"][0]["id"], a["prompt"]);
    let send = tell("reply", "Please do", "queue", &a["prompt"]);
    let accepted = w.post(API, send.clone()).await.ok();
    assert_eq!(w.post(API, send).await.ok(), accepted);
    let answer = wait_for(&w, task, &accepted["prompt"], "answered").await;
    assert_eq!(answer["text"], "Please do");
    let sent = w.agent.prompts();
    let context = session::Envelope::decode(sent.last().unwrap()).note.unwrap();
    assert!(
        context.contains("What about the chart?") && !context.contains("What about the index?")
    );
    let next = &w.get(API).await.ok()["items"][0]["talks"][0];
    assert_eq!(next["id"], b["prompt"]);
    assert_eq!(next["unread"], 2);
    assert!(
        !w.post(API, tell("too-late", "Please do", "queue", &a["prompt"]))
            .await
            .status
            .is_success()
    );
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn identical_asks_have_independent_delivery_replies_and_read_receipts() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let tell = |id| {
        json!({"requestId":id,"task":task,"revision":2,
        "command":{"action":"tell","mode":"queue","text":"Please wait here"}})
    };
    let first = w.post(API, tell("first-ask")).await.ok();
    assert_eq!(first, w.post(API, tell("first-ask")).await.ok());
    let second = w.post(API, tell("second-ask")).await.ok();
    wait_for(&w, task, &first["prompt"], "replying").await;
    wait_for(&w, task, &second["prompt"], "waiting").await;
    let read = |prompt: &Value| json!({"requestId":"read","task":task,"revision":2,"command":{"action":"read","prompt":prompt}});
    w.post(API, read(&first["prompt"])).await.ok();
    let child = add(&w, &lead, 4, "investigator").await;
    w.agent.go_on();
    let reply = wait_for(&w, task, &first["prompt"], "answered").await;
    assert_eq!(reply["tasks"], json!([child]));
    assert!(reply["reply"].as_str().unwrap().starts_with("Echo: Please wait here"));
    wait_for(&w, task, &second["prompt"], "replying").await;
    assert_eq!(w.get(API).await.ok()["items"][0]["talks"][0]["id"], first["prompt"]);
    w.agent.go_on();
    let answer = wait_for(&w, task, &second["prompt"], "answered").await;
    assert_eq!(answer["tasks"], json!([]));
    assert_eq!(answer["unread"], 2);
    assert_ne!(answer["item"], reply["item"]);
    w.restart().await;
    assert_eq!(w.get(format!("{API}/{task}")).await.ok()["talks"].as_array().unwrap().len(), 2);
    w.post(API, read(&second["prompt"])).await.ok();
    w.post(API, read(&second["prompt"])).await.ok();
    assert_eq!(w.get(API).await.ok()["items"][0]["talks"][0]["id"], first["prompt"]);
    w.post(API, read(&first["prompt"])).await.ok();
    let card = &w.get(API).await.ok()["items"][0];
    assert_eq!(card["talks"], json!([]));
    assert_eq!(card["revision"], 5);
    let bad = vec!["1"; 65].join(",");
    assert!(!w.get(format!("{API}?keep={bad}")).await.status.is_success());
    assert_eq!(w.get(format!("{API}?keep={task}")).await.ok()["pinned"], json!([]));
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn reply_and_selected_project_stay_within_reach_behind_a_full_page_of_newer_goals() {
    let mut w = World::new().await;
    let (old, _) = start(&w).await;
    let sent = w
        .post(
            API,
            json!({"requestId":"check-in","task":old,"revision":2,
        "command":{"action":"tell","mode":"queue","text":"Where are we?"}}),
        )
        .await
        .ok();
    wait_for(&w, old, &sent["prompt"], "answered").await;
    // Use real, isolated tasks and the in-process Echo provider in nine projects.
    let mut teams = Vec::new();
    for n in 0..9 {
        let (project, repo) = w.project(&format!("Project {n}")).await;
        let mut tasks = Vec::new();
        for i in 0..4 {
            let name = format!("Goal {n}-{i}");
            let task = w.task(repo, &name).await;
            let session = w.session(task).await;
            w.post(
                API,
                json!({"requestId":name,"task":task,"revision":0,"command":{"action":"start",
                "session":session,"brief":"Read the project","limits":{"integrate":true}}}),
            )
            .await
            .ok();
            tasks.push(task);
        }
        teams.push((project, tasks));
    }
    let page = w.get(API).await.ok();
    let newest = page["items"].as_array().unwrap();
    assert_eq!(newest.len(), 32);
    assert_eq!(page["more"], true);
    assert_eq!(page["pinned"].as_array().unwrap().len(), 1);
    assert_eq!(page["pinned"][0]["task"], old);
    assert_eq!(page["pinned"][0]["talks"][0]["id"], sent["prompt"]);
    let before = newest.last().unwrap()["task"].as_i64().unwrap();
    let older = w.get(format!("{API}?before={before}")).await.ok();
    assert_eq!(older["items"].as_array().unwrap().len(), 5);
    assert_eq!(older["more"], false);
    let (project, tasks) = &teams[0];
    let page = w
        .get(format!("{API}?project={project}&keep={},{}&task={old}", tasks[0], tasks[1]))
        .await
        .ok();
    let pins = page["pinned"].as_array().unwrap();
    assert_eq!(pins.len(), 5);
    assert!(tasks.iter().all(|task| pins.iter().any(|card| card["task"] == *task)));
    w.post(
        API,
        json!({"requestId":"ack","task":old,"revision":3,"command":{"action":"read",
        "prompt":sent["prompt"]}}),
    )
    .await
    .ok();
    assert_eq!(w.get(API).await.ok()["pinned"], json!([]));
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn concise_proof_retry_then_publish_and_reopen_exact_team() {
    let mut w = World::new().await;
    let (_, repo) = w.project("Proof").await;
    let task = w.task(repo, "Feature").await;
    let session = w.session(task).await;
    let start = json!({"requestId":"start","task":task,"revision":0,"command":{"action":"start",
        "session":session,"brief":"Make the example runnable","limits":{"integrate":true}}});
    w.post(API, start).await.ok();
    let lead = Agent::launched(&w, 1).await;
    let url = format!("{API}/{task}");
    let detail = w.get(&url).await.ok();
    assert!(detail["goal"]["limits"]["parallel"].is_null());
    assert!(detail["goal"]["limits"]["assignments"].is_null());
    let candidate = &detail["goal"]["candidate"];
    let criterion = "é".repeat(40);
    let plan = |id, text: &str| json!({"requestId":id,"revision":1,"criteria":[text],"summary":"Example","next":"Check it"});
    assert!(
        lead.call(&w, "lead_plan", plan("long", &"é".repeat(41))).await.unwrap_err()["message"]
            .as_str()
            .unwrap()
            .contains("40")
    );
    lead.call(&w, "lead_plan", plan("plan", &criterion)).await.unwrap();
    let first = add(&w, &lead, 2, "verifier").await;
    let (checker, ticket) = dispatch(&w, &lead, 3, first).await;
    let mut report = json!({"requestId":"failed","ticket":ticket,"status":"checked","note":"Check complete","evidence":{
        "candidate":candidate,"checks":[{"criterion":criterion,"ran":"The page","verdict":"failed","observation":"Missing feature"}]}});
    checker.call(&w, "worker_report", report.clone()).await.unwrap();
    let failed = &w.get(API).await.ok()["items"][0];
    assert_eq!(failed["checks"], json!(["failed"]));
    assert_eq!(failed["review"], true);
    let again = json!({"requestId":"retry","name":"Retry","role":"verifier","group":"Code","scope":["src"],"brief":"Verify again","after":[],"replaces":first});
    let second = lead.call(&w, "lead_task", again).await.unwrap()["child"].as_i64().unwrap();
    let (verifier, ticket) = dispatch(&w, &lead, 6, second).await;
    report["ticket"] = ticket;
    report["requestId"] = json!("too-long");
    report["evidence"]["checks"][0]["verdict"] = json!("passed");
    report["evidence"]["checks"][0]["observation"] = json!("a".repeat(121));
    assert!(verifier.call(&w, "worker_report", report.clone()).await.is_err());
    report["requestId"] = json!("bad-image");
    report["evidence"]["checks"][0]["observation"] = json!("Rendered all examples");
    report["evidence"]["checks"][0]["proof"] =
        json!({"kind":"shots","shots":[{"label":"Dark","id":"missing","version":1}]});
    assert!(verifier.call(&w, "worker_report", report.clone()).await.is_err());
    report["requestId"] = json!("checked");
    report["evidence"]["checks"][0]["proof"] =
        json!({"kind":"change","before":62,"after":2,"unit":"ms"});
    report["evidence"]["headline"] = json!("Examples work");
    report["evidence"]["open"] = json!([{"kind":"untested","text":"Windows scaling"}]);
    verifier.call(&w, "worker_report", report).await.unwrap();
    let card = &w.get(API).await.ok()["items"][0];
    assert_eq!(card["checks"], json!(["passed"]));
    let proof = &w.get(&url).await.ok()["goal"]["proof"];
    assert_eq!(proof["attempts"], json!([2]));
    assert_eq!(proof["checks"][0]["proof"]["after"], 2.0);
    let close = |id, revision, remote| {
        json!({"task":task,"revision":revision,"requestId":id,
        "command":{"action":"close","candidate":candidate,"remote":remote,"children":[first,second]}})
    };
    assert!(!w.post(API, close("early", 8, "origin")).await.status.is_success());
    w.post(API,json!({"task":task,"requestId":"accept","revision":8,"command":{"action":"accept","candidate":candidate}})).await.ok();
    assert_eq!(w.get(API).await.ok()["items"][0]["review"], false);
    assert!(!w.post(API, close("no-remote", 9, "wrong")).await.status.is_success());
    let root = w.checkout(task).await;
    let remote = w.folder.path().join("remote.git");
    let git = |path: &std::path::Path, args: &[&str]| {
        let out = std::process::Command::new("git").current_dir(path).args(args).output().unwrap();
        assert!(out.status.success(), "{out:?}");
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };
    git(&root, &["init", "--bare", remote.to_str().unwrap()]);
    git(&root, &["remote", "add", "origin", remote.to_str().unwrap()]);
    let branch = git(&root, &["branch", "--show-current"]);
    assert_eq!(w.get(&url).await.ok()["remote"], "origin");
    let receipt = w.post(API, close("close", 9, "origin")).await.ok();
    assert_eq!(receipt["closedTasks"], json!([first, second, task]));
    assert_eq!(receipt, w.post(API, close("close", 9, "origin")).await.ok());
    assert_eq!(git(&remote, &["rev-parse", &branch]), candidate.as_str().unwrap());
    assert_eq!(w.get(API).await.ok()["items"], json!([]));
    w.restart().await;
    assert_eq!(w.get(API).await.ok()["closed"][0]["published"], true);
    w.post(API,json!({"task":task,"requestId":"reopen","revision":receipt["revision"],"command":{"action":"reopen"}})).await.ok();
    for id in [task, first, second] {
        assert_eq!(
            w.get(format!("/api/desktop-workspace/tasks/{id}")).await.ok()["state"],
            "ready"
        );
    }
    assert_eq!(git(&remote, &["rev-parse", &branch]), candidate.as_str().unwrap());
    assert_eq!(w.get(API).await.ok()["closed"], json!([]));
    let restored = w.get(&url).await.ok();
    assert_eq!(restored["goal"]["published"]["candidate"], *candidate);
    assert_eq!(restored["remote"], Value::Null);
    w.close().await;
}
