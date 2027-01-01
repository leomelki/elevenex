//! Which agent does what, and what a lead is told when it starts.

use super::*;

async fn begin(w: &World, brief: &str, limits: Value) -> (i64, Agent) {
    let (_, repo) = w.project("Work").await;
    let task = w.task(repo, "Feature").await;
    let session = w.session(task).await;
    let request = json!({"requestId":"first","task":task,"revision":0,"command":{"action":"start",
        "session":session,"brief":brief,"limits":limits}});
    w.post(API, request).await.ok();
    (task, Agent::launched(w, 1).await)
}

async fn ask(w: &World, lead: &Agent, name: &str, role: &str, more: Value) -> Result<Value, Value> {
    let mut new = json!({"requestId":name,"name":name,"role":role,"group":"Code","scope":[name],
        "brief":"Check the example","after":[]});
    new.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    lead.call(w, "lead_task", new).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_lead_chooses_from_what_there_is() {
    let mut w = World::new().await;
    let (task, lead) = begin(&w, "Make it run", json!({"integrate":true})).await;
    let listed = lead.call(&w, "list_agent_harnesses", json!({"harness":"claude"})).await.unwrap();
    assert_eq!(listed["models"][1]["id"], "small");

    // A wrong choice costs nothing and is answered with the right ones.
    let wrong = [
        ("agent", json!({"harness":"cursor"}), "unknown-agent", "Choose one of claude."),
        ("model", json!({"model":"huge"}), "unknown-model", "Choose one of big, small."),
        ("effort", json!({"model":"small","effort":"max"}), "unknown-effort", "one of low, high."),
    ];
    for (name, choice, code, said) in wrong {
        let refused = ask(&w, &lead, name, "builder", choice).await.unwrap_err();
        assert_eq!(refused["code"], code);
        assert!(refused["message"].as_str().unwrap().contains(said), "{refused}");
    }
    let long = json!({"model":"small","why":"y".repeat(61)});
    assert!(ask(&w, &lead, "why", "builder", long).await.is_err());
    let tasks = w.get("/api/desktop-workspace/tasks?state=active").await.ok();
    assert_eq!(tasks["items"].as_array().unwrap().len(), 1, "no checkout was made");

    let choice = json!({"harness":"claude","model":"small","effort":"low","why":"Mechanical"});
    let child = ask(&w, &lead, "rename", "builder", choice).await.unwrap()["child"].clone();
    let url = format!("{API}/{task}");
    let row = w.get(&url).await.ok()["goal"]["workers"][0].clone();
    assert_eq!(
        [&row["harness"], &row["model"], &row["effort"], &row["why"], &row["agent"]],
        ["claude", "small", "low", "Mechanical", "small"]
    );
    let go = |id: &str, more: Value| {
        let mut go = json!({"requestId":id,"child":child,"instruction":"Begin"});
        go.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        go
    };
    lead.call(&w, "lead_dispatch", go("go", json!({}))).await.unwrap();
    let worker = Agent::launched(&w, 2).await;
    let used = w.agent.launches()[1].selection.clone();
    assert_eq!((used.model.as_deref(), used.effort.as_deref()), (Some("small"), Some("low")));

    // More for a correction. What the new model lacks is not kept.
    let refused = lead.call(&w, "lead_dispatch", go("most", json!({"effort":"max"}))).await;
    assert!(refused.unwrap_err()["message"].as_str().unwrap().contains("one of low, high."));
    let raised = go("raise", json!({"model":"big","effort":"high"}));
    lead.call(&w, "lead_dispatch", raised).await.unwrap();
    let row = w.get(&url).await.ok()["goal"]["workers"][0].clone();
    assert_eq!([&row["model"], &row["effort"], &row["agent"]], ["big", "high", "big"]);
    let now = worker.call(&w, "get_current_session", json!({})).await.unwrap();
    assert_eq!([&now["session"]["model"], &now["session"]["effort"]], ["big", "high"]);

    // Without a choice it is the person’s default, and no reason is made up.
    ask(&w, &lead, "plain", "investigator", json!({})).await.unwrap();
    let row = w.get(&url).await.ok()["goal"]["workers"][1].clone();
    assert_eq!(row["harness"], "claude");
    assert!(row.get("why").is_none() && row.get("model").is_none(), "{row}");
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_preset_for_a_role_is_the_persons_word() {
    let mut w = World::new().await;
    let (_, repo) = w.project("Presets").await;
    let other = w.task(repo, "Other").await;
    let (_, session) = Agent::start(&w, other).await;
    let chat = format!("/api/desktop-workspace/tasks/{other}/sessions/{session}/chat");
    let save = json!({"type":"save-preset","id":"p1","name":"Careful","expectedProvider":"claude",
        "provider":"claude","model":"small","reasoning":"high","fast":false});
    w.post(&chat, save).await.ok();
    let before = w.agent.launches().len();
    let task = w.task(repo, "Feature").await;
    let lead = w.session(task).await;
    let limits = json!({"integrate":true,"verifier":"p1"});
    let request = json!({"requestId":"first","task":task,"revision":0,"command":{"action":"start",
        "session":lead,"brief":"Make it run","limits":limits}});
    w.post(API, request).await.ok();
    let lead = Agent::launched(&w, before + 1).await;
    let choice = json!({"model":"big"});
    let refused = ask(&w, &lead, "check", "verifier", choice.clone()).await.unwrap_err();
    assert_eq!(refused["code"], "preset-chosen");
    assert!(refused["message"].as_str().unwrap().contains("Careful"), "{refused}");
    let child = ask(&w, &lead, "check-it", "verifier", json!({})).await.unwrap()["child"].clone();
    let row = w.get(format!("{API}/{task}")).await.ok()["goal"]["workers"][0].clone();
    assert_eq!([&row["model"], &row["effort"]], ["small", "high"]);
    let raise = json!({"requestId":"go","child":child,"instruction":"Begin","effort":"low"});
    assert_eq!(lead.call(&w, "lead_dispatch", raise).await.unwrap_err()["code"], "preset-chosen");
    // Only that role is fixed.
    ask(&w, &lead, "build", "builder", choice).await.unwrap();
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_first_message_arrives_whole_with_what_the_lead_needs() {
    let mut w = World::new().await;
    let long = format!("{}é", "Make it run. ".repeat(4900));
    assert!(long.chars().count() > 63_000);
    let (task, _) = begin(&w, &long, json!({"integrate":true})).await;
    let prompt = session::Envelope::decode(
        &super::repos::eventually(async || w.agent.prompts().first().cloned()).await,
    );
    assert_eq!(prompt.text, long);
    let note = prompt.note.unwrap();
    assert!(note.contains("- claude: big (low high), small (low high)"), "{note}");
    assert!(note.contains("Work-files (Work, home)"), "{note}");
    for word in ["lead_commit", "lead_repos", "lead_integrate", "Never ask which repository"] {
        assert!(note.contains(word), "{word}");
    }
    let brief = w.get(format!("{API}/{task}")).await.ok()["goal"]["brief"].clone();
    assert_eq!(brief.as_str().unwrap().encode_utf16().count(), 8000);

    let (_, repo) = w.project("More").await;
    let task = w.task(repo, "Too long").await;
    let session = w.session(task).await;
    let request = json!({"requestId":"long","task":task,"revision":0,"command":{"action":"start",
        "session":session,"brief":"y".repeat(64_001),"limits":{"integrate":true}}});
    assert!(!w.post(API, request).await.status.is_success());
    w.close().await;
}
