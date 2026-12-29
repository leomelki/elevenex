//! Public commands, actual actors, and a durable database. The scripted agent
//! controls timing, never the truth of an outcome or its user's authority.
use crate::{
    fake::Talk,
    world::{World, settle},
};
use base::{Result, SessionId};
use serde_json::{Value, json};
use session::{
    Limits, Phase,
    inbox::{Access, Query},
};
use std::time::Duration;

async fn command(world: &World, mut body: Value) -> Result<Value> {
    if body.get("requestId").is_none() {
        body["requestId"] = base::uuid().into();
    }
    world.sessions.inbox_command(serde_json::from_value(body).unwrap()).await
}

async fn act(world: &World, id: SessionId, key: &str, body: Value) -> Result<Value> {
    world.sessions.inbox_act(id, key.into(), serde_json::from_value(body).unwrap()).await
}

async fn next(world: &World) -> (Talk, SessionId, String) {
    tokio::time::timeout(Duration::from_secs(8), async {
        let mut agent = world.fake.next().await;
        let id = agent.launch.session;
        let prompt = agent.takes().await;
        agent.starts(&prompt).await;
        world.until(id, |s| s.turn.phase == Phase::Running).await;
        (agent, id, prompt.text.to_string())
    })
    .await
    .expect("authorized delivery")
}

async fn begin() -> (World, Talk, SessionId) {
    let world = World::with_harness("codex", Limits::default(), None).await;
    let goal = json!({"kind":"new","projectId":1,"text":"Guests pay and get one receipt per sale.","requestId":base::uuid()});
    let receipt = command(&world, goal.clone()).await.unwrap();
    assert_eq!(receipt, command(&world, goal.clone()).await.unwrap());
    assert_eq!(
        receipt,
        world
            .sessions
            .inbox_receipt(goal["requestId"].as_str().unwrap().into())
            .await
            .unwrap()
            .unwrap()
    );
    let mut other = goal.clone();
    other["text"] = "Delete the shop".into();
    assert!(command(&world, other).await.unwrap_err().has_code("inbox-id-reused"));
    let (lead, id, prompt) = next(&world).await;
    assert!(prompt.contains("Guests pay and get one receipt per sale."));
    let shown = session::Envelope::decode(&prompt);
    assert_eq!(shown.text, "Guests pay and get one receipt per sale.");
    assert!(shown.from.is_none());
    assert!(shown.note.unwrap().contains("Current context"));
    (world, lead, id)
}

async fn finish(world: &World, mut talk: Talk, answer: &str) {
    talk.says(answer).await;
    talk.ends().await;
    world.idle(talk.launch.session).await;
}

async fn detail(world: &World, id: i64) -> Value {
    world.sessions.inbox_detail(id, None).await.unwrap()
}

fn question() -> Value {
    json!({"kind":"ask","question":"Offer an account?","choices":["On the receipt","Never"],
         "recommendation":"Keep checkout short.","affected":"Only the receipt link."})
}

#[tokio::test(start_paused = true)]
async fn a_decision_never_holds_other_work_or_turns_a_worker_wake_into_a_personal_reply() {
    let (world, lead, id) = begin().await;
    let decision = act(&world, id, "choice", question()).await.unwrap();
    assert_eq!(
        act(&world, id, "same", question()).await.unwrap()["decision"],
        decision["decision"]
    );
    let present = json!({"kind":"present","output":"Guest checkout","evidence":"One sale"});
    assert!(act(&world, id, "early", present).await.unwrap_err().has_code("decision-open"));
    let assignment = json!({"kind":"delegate","title":"Search","brief":"Put exact matches first."});
    let worker = act(&world, id, "parallel", assignment.clone()).await.unwrap();
    assert_eq!(worker, act(&world, id, "parallel", assignment).await.unwrap());
    let (search, peer, brief) = next(&world).await;
    assert!(brief.contains("Put exact matches first."));
    let shown = session::Envelope::decode(&brief);
    assert_eq!(shown.from.unwrap().session, id);
    assert_eq!(shown.text, "Put exact matches first.");
    assert!(!brief.contains("Offer an account?"), "a worker does not need the private decision");
    assert_ne!(lead.launch.session, peer);
    finish(&world, lead, "Search continues while you decide.").await;
    let output = act(
        &world,
        peer,
        "deliver",
        json!({"kind":"present","output":"Search",
        "evidence":"Exact matches came first in the local test."}),
    )
    .await
    .unwrap();
    assert_eq!(
        world
            .sessions
            .inbox_candidate(peer, output["result"].as_i64().unwrap())
            .await
            .unwrap()
            .0
            .get(),
        2
    );
    finish(&world, search, "Private assignment report.").await;
    let (returned, recipient, prompt) = next(&world).await;
    assert_eq!(recipient, id);
    assert!(prompt.contains("Private coordination"));
    finish(&world, returned, "This is a background wake").await;
    let rows = world.sessions.rows(vec![id, peer]).await.unwrap();
    assert_eq!(rows.len(), 2);
    for row in rows {
        assert!(row.inbox_outcome_id.is_some());
        assert_eq!(row.status, session::Status::Done, "private work is not a new personal reply");
    }
    let current = detail(&world, 1).await;
    let personal: Vec<_> =
        current["events"].as_array().unwrap().iter().filter(|e| e["kind"] == "reply").collect();
    assert_eq!(personal.len(), 1);
    assert_eq!(personal[0]["text"], "Search continues while you decide.");
    let page =
        world.sessions.inbox(Query { attention_only: true, ..Query::default() }).await.unwrap();
    assert_eq!((page["attention"].as_i64(), page["ready"].as_i64()), (Some(1), Some(0)));
    assert_eq!(detail(&world, 2).await["outcome"]["state"], "ready");
    let answer = json!({"kind":"answer","outcomeId":1,"decisionId":decision["decision"],"generation":1,"revision":1,"text":"Never"});
    let (a, b) = tokio::join!(command(&world, answer.clone()), command(&world, answer));
    assert_ne!(a.is_ok(), b.is_ok());
    let (agent, _, prompt) = next(&world).await;
    assert!(prompt.contains("Never"));
    assert_eq!(detail(&world, 1).await["decisions"], json!([]));
    let proof = act(
        &world,
        id,
        "proof",
        json!({"kind":"record","subject":"guest receipts",
        "finding":"A second confirmation must reuse the sale.","evidence":"order 42 twice"}),
    )
    .await
    .unwrap();
    let result = act(
        &world,
        id,
        "present",
        json!({"kind":"present","output":"Test order and receipt",
        "evidence":"Two confirmations, one receipt and $48 in sales.","gaps":"No live provider.",
        "basedOn":[proof["event"],output["result"]]}),
    )
    .await
    .unwrap();
    finish(&world, agent, "Ready to try.").await;
    let delivered = detail(&world, 1).await;
    assert_eq!(delivered["result"]["id"], result["result"]);
    assert!(delivered["result"]["sourceId"].is_number());
    assert_eq!(delivered["events"][0]["kind"], "activity");
    assert_eq!(delivered["outcome"]["headline"], "Test order and receipt");
    let receipt = command(
        &world,
        json!({"kind":"accept","outcomeId":1,"revision":2,"generation":1,
        "resultId":result["result"]}),
    )
    .await
    .unwrap();
    assert_eq!(receipt["revision"], 3);
    assert_eq!(detail(&world, 1).await["outcome"]["state"], "accepted");
    settle().await;
    assert_eq!(world.fake.starts.lock().len(), 4, "no idle model calls or universal review");
}

#[tokio::test(start_paused = true)]
async fn passive_facts_questions_cycle_checks_and_versioned_dependencies() {
    let (world, lead, id) = begin().await;
    act(
        &world,
        id,
        "assign",
        json!({"kind":"delegate","title":"Receipts","brief":"Check nullable accounts."}),
    )
    .await
    .unwrap();
    let (child, peer, _) = next(&world).await;
    let finding = act(
        &world,
        peer,
        "found",
        json!({"kind":"record","subject":"Hidden dependency",
        "finding":"Sales report joins orders by account id.","dependsOn":[1]}),
    )
    .await
    .unwrap();
    let child_result = act(
        &world,
        peer,
        "ready",
        json!({"kind":"present","output":"Receipt preview",
        "evidence":"Reporting query checked","basedOn":[finding["event"]]}),
    )
    .await
    .unwrap();
    finish(&world, child, "Reporting check").await;
    finish(&world, lead, "Receipt preview is separate.").await;
    let (wake, _, _) = next(&world).await;
    let found = world.sessions.inbox_context(id, "joins".into(), None).await.unwrap();
    assert_eq!(found["records"][0]["id"], finding["event"]);
    act(
        &world,
        id,
        "info",
        json!({"kind":"send","target":2,"intent":"inform","text":"For information only."}),
    )
    .await
    .unwrap();
    settle().await;
    assert_eq!(world.fake.starts.lock().len(), 3);
    let asked = act(
        &world,
        id,
        "ask",
        json!({"kind":"send","target":2,"intent":"question","text":"Which report?"}),
    )
    .await
    .unwrap();
    let (answer, _, _) = next(&world).await;
    assert!(
        act(&world, peer, "cycle", json!({"kind":"resumeWhen","target":1,"after":9999}))
            .await
            .unwrap_err()
            .has_code("inbox-cycle")
    );
    let reply = json!({"kind":"send","target":1,"intent":"reply","text":"Daily sales","replyTo":asked["event"]});
    act(&world, peer, "reply", reply.clone()).await.unwrap();
    assert!(act(&world, peer, "twice", reply).await.is_err());
    finish(&world, answer, "No direct reply.").await;
    finish(&world, wake, "Received.").await;
    let (answered, _, _) = next(&world).await;
    finish(&world, answered, "Read the answer.").await;
    command(&world,json!({"kind":"steer","outcomeId":1,"revision":1,"generation":1,"text":"Keep sign-up optional everywhere."})).await.unwrap();
    let child = detail(&world, 2).await;
    assert_eq!(child["result"]["id"], child_result["result"]);
    assert_eq!(child["result"]["stale"], true);
    assert_eq!(child["outcome"]["state"], "active");
    assert!(command(&world,json!({"kind":"accept","outcomeId":2,"revision":1,"generation":1,"resultId":child_result["result"]})).await.is_err());
}

#[tokio::test(start_paused = true)]
async fn crash_holds_decisions_and_pending_work_until_an_explicit_new_checkpoint() {
    let (world, _lead, id) = begin().await;
    act(&world, id, "choice", question()).await.unwrap();
    command(
        &world,
        json!({"kind":"message","outcomeId":1,"revision":1,"generation":1,"text":"How far along?"}),
    )
    .await
    .unwrap();
    let world = world.crash().await;
    let recovered = detail(&world, 1).await;
    assert_eq!(recovered["goal"], "Guests pay and get one receipt per sale.");
    assert_eq!(recovered["outcome"]["state"], "recovery");
    assert_eq!(recovered["decisions"].as_array().unwrap().len(), 1);
    assert_eq!(world.sessions.inbox_access(id).await.unwrap(), Some(Access::Revoked));
    for _ in 0..5 {
        world.sessions.inbox(Query::default()).await.unwrap();
    }
    settle().await;
    assert!(world.fake.starts.lock().is_empty());
    assert_eq!(world.sql("SELECT CAST(count(*) AS TEXT) FROM inbox_delivery WHERE state IN ('waiting','sending','accepted')").await,"0");
    command(&world, json!({"kind":"resume","outcomeId":1,"revision":recovered["outcome"]["revision"],"generation":1})).await.unwrap();
    let (resumed, owner, prompt) = next(&world).await;
    assert_eq!(owner, id);
    assert!(prompt.contains("Reconcile the checkpoint"));
    assert!(prompt.contains("Offer an account?"));
    finish(&world, resumed, "The receipt choice is still open.").await;
    settle().await;
    assert_eq!(world.fake.starts.lock().len(), 1, "a checkpoint must not replay interrupted mail");
}

#[tokio::test(start_paused = true)]
async fn fresh_owner_keeps_the_goal_and_revokes_the_previous_generation() {
    let (world, lead, id) = begin().await;
    act(
        &world,
        id,
        "handoff",
        json!({"kind":"handoff","brief":"Reconcile order 42 before proceeding."}),
    )
    .await
    .unwrap();
    assert!(act(&world, id, "late", question()).await.is_err());
    finish(&world, lead, "Passing context.").await;
    let (new, owner, prompt) = next(&world).await;
    assert_ne!(id, owner);
    assert!(prompt.contains("Reconcile order 42"));
    assert!(prompt.contains("Guests pay and get one receipt per sale."));
    assert_eq!(world.sessions.inbox_access(id).await.unwrap(), Some(Access::Revoked));
    assert!(command(&world,json!({"kind":"message","recipientId":id,"outcomeId":1,"revision":1,"generation":1,"text":"late"})).await.is_err());
    assert!(
        act(&world, id, "bad", json!({"kind":"present","output":"old","evidence":"none"}))
            .await
            .is_err()
    );
    finish(&world, new, "Checked.").await;
    command(&world, json!({"kind":"stop","outcomeId":1,"revision":1,"generation":2}))
        .await
        .unwrap();
    assert_eq!(world.sessions.inbox_access(owner).await.unwrap(), Some(Access::Revoked));
    assert!(!world.sessions.inbox_task_managed(crate::world::TASK).await.unwrap());
    assert!(
        command(&world, json!({"kind":"resume","outcomeId":1,"revision":2,"generation":2}))
            .await
            .is_err()
    );
}

#[tokio::test(start_paused = true)]
async fn one_local_change_is_available_even_without_explicit_tool_ceremony() {
    let (world, lead, _) = begin().await;
    world.places.changed.store(true, std::sync::atomic::Ordering::Relaxed);
    finish(&world, lead, "Fixed the local change and ran the regression.").await;
    let item = detail(&world, 1).await;
    assert_eq!(item["outcome"]["state"], "ready");
    assert_eq!(item["result"]["candidate"], "b".repeat(40));
    assert_eq!(item["result"]["sourceId"], 1);
    assert!(item["result"]["gaps"].as_str().unwrap().contains("agent-reported"));
    world.places.drifted.store(true, std::sync::atomic::Ordering::Relaxed);
    let accept = json!({"kind":"accept","outcomeId":1,"revision":1,"generation":1,
        "resultId":item["result"]["id"]});
    assert!(command(&world, accept).await.unwrap_err().has_code("candidate-changed"));
    command(
        &world,
        json!({"kind":"message","outcomeId":1,"revision":1,"generation":1,
        "resultId":item["result"]["id"],"text":"What changed?"}),
    )
    .await
    .unwrap();
    let (answer, _, _) = next(&world).await;
    finish(&world, answer, "One file.").await;
    let after = detail(&world, 1).await;
    assert_eq!(after["result"], item["result"]);
    assert_eq!(after["events"][0]["kind"], "reply");
}

#[tokio::test(start_paused = true)]
async fn an_already_integrated_assignment_causes_no_extra_model_turn() {
    let (world, lead, id) = begin().await;
    act(
        &world,
        id,
        "parallel",
        json!({"kind":"delegate","title":"Search","brief":"Check search."}),
    )
    .await
    .unwrap();
    let (worker, peer, _) = next(&world).await;
    let result = act(
        &world,
        peer,
        "deliver",
        json!({"kind":"present","output":"Search","evidence":"23 checks"}),
    )
    .await
    .unwrap();
    finish(&world, worker, "Search").await;
    act(
        &world,
        id,
        "integrate",
        json!({"kind":"present","output":"Integrated","evidence":"Guest order and search.",
        "basedOn":[result["result"]]}),
    )
    .await
    .unwrap();
    finish(&world, lead, "Integrated").await;
    settle().await;
    assert_eq!(world.fake.starts.lock().len(), 2);
    let page =
        world.sessions.inbox(Query { attention_only: true, ..Query::default() }).await.unwrap();
    assert_eq!(page["ready"], 1);
    assert_eq!(page["items"].as_array().unwrap().len(), 1);
    assert_eq!(detail(&world, 1).await["events"][0]["kind"], "result");
    command(&world, json!({"kind":"pause","outcomeId":1,"revision":1,"generation":1}))
        .await
        .unwrap();
    assert_eq!(detail(&world, 2).await["outcome"]["state"], "paused");
    assert!(
        command(&world, json!({"kind":"resume","outcomeId":2,"revision":2,"generation":1}))
            .await
            .is_err()
    );
    command(&world, json!({"kind":"resume","outcomeId":1,"revision":2,"generation":1}))
        .await
        .unwrap();
    settle().await;
    assert_eq!(world.fake.starts.lock().len(), 2, "resuming completed previews costs no turns");
    assert_eq!(detail(&world, 2).await["outcome"]["state"], "ready");
    command(&world, json!({"kind":"stop","outcomeId":1,"revision":3,"generation":1}))
        .await
        .unwrap();
    assert_eq!(world.sessions.inbox_access(peer).await.unwrap(), Some(Access::Revoked));
}

#[tokio::test(start_paused = true)]
async fn a_request_for_a_checkpoint_is_one_shot_cancellable_and_private() {
    let (world, lead, id) = begin().await;
    act(&world, id, "assign", json!({"kind":"delegate","title":"Receipts","brief":"Check mail."}))
        .await
        .unwrap();
    let (child, peer, _) = next(&world).await;
    let fact =
        json!({"kind":"record","subject":"Receipts","finding":"Use saved IDs.","updateBrief":true});
    let recorded = act(&world, peer, "fact", fact.clone()).await.unwrap();
    let watch =
        json!({"kind":"resumeWhen","target":2,"after":recorded["event"],"timeoutSeconds":3600});
    let done = act(&world, id, "already", json!({"kind":"resumeWhen","target":2,"after":0}))
        .await
        .unwrap();
    assert_eq!(done["satisfied"], true);
    assert_eq!(act(&world, id, "watch", watch.clone()).await.unwrap()["satisfied"], false);
    act(&world, id, "cancel", json!({"kind":"resumeWhen","target":2,"after":0,"cancel":true}))
        .await
        .unwrap();
    act(&world, peer, "passive", fact.clone()).await.unwrap();
    let latest = detail(&world, 2).await["events"][0]["id"].clone();
    let watch = json!({"kind":"resumeWhen","target":2,"after":latest});
    act(&world, id, "again", watch).await.unwrap();
    finish(&world, lead, "Waiting for a new finding.").await;
    settle().await;
    assert_eq!(world.fake.starts.lock().len(), 2);
    act(&world, peer, "new", fact.clone()).await.unwrap();
    let (resumed, who, prompt) = next(&world).await;
    assert_eq!(who, id);
    assert!(prompt.contains("Private coordination"));
    act(&world, peer, "another", fact).await.unwrap();
    finish(&world, resumed, "Private follow-up").await;
    settle().await;
    assert_eq!(world.fake.starts.lock().len(), 3);
    assert!(detail(&world, 2).await["brief"].as_str().unwrap().contains("Use saved IDs."));
    drop(child);
}

#[tokio::test(start_paused = true)]
async fn main_receives_published_summaries_and_no_private_questions() {
    let (world, lead, id) = begin().await;
    act(
        &world,
        id,
        "preview",
        json!({"kind":"present","output":"Receipt preview","evidence":"Passed locally","gaps":"Real payments untested."}),
    )
    .await
    .unwrap();
    finish(&world, lead, "Response to the person").await;
    command(&world,json!({"kind":"message","outcomeId":1,"revision":1,"generation":1,"text":"Private message to project owner"})).await.unwrap();
    let (_private, _, _) = next(&world).await;
    command(&world, json!({"kind":"main","text":"Which goals can I try?"})).await.unwrap();
    let (main, who, prompt) = next(&world).await;
    assert_eq!(world.sessions.inbox_access(who).await.unwrap(), Some(Access::Main));
    assert!(prompt.contains("Receipt preview"));
    assert!(prompt.contains("Real payments untested."));
    assert_eq!(session::Envelope::decode(&prompt).text, "Which goals can I try?");
    assert!(!prompt.contains("Private message to project owner"));
    assert!(!prompt.contains("Passed locally"));
    assert!(act(&world, who, "escalate", question()).await.is_err());
    finish(&world, main, "Try the receipt preview.").await;
    assert_eq!(detail(&world, 2).await["events"][0]["kind"], "reply");
}

#[tokio::test(start_paused = true)]
async fn a_missed_checkpoint_wakes_only_its_subscriber_once() {
    let (world, lead, id) = begin().await;
    act(
        &world,
        id,
        "assign",
        json!({"kind":"delegate","title":"Receipts","brief":"Check the guest receipt."}),
    )
    .await
    .unwrap();
    let (worker, peer, _) = next(&world).await;
    let decision = act(&world, peer, "choice", question()).await.unwrap();
    finish(&world, worker, "I need the account decision.").await;
    act(
        &world,
        id,
        "watch",
        json!({"kind":"resumeWhen","target":2,"after":decision["decision"],"timeoutSeconds":1}),
    )
    .await
    .unwrap();
    finish(&world, lead, "I will check back on the receipt.").await;
    // Deadlines survive process changes and use the wall clock.
    tokio::time::resume();
    let mut talk = tokio::time::timeout(Duration::from_secs(5), world.fake.next()).await.unwrap();
    tokio::time::pause();
    assert_eq!(talk.launch.session, id);
    let prompt = talk.takes().await;
    assert!(prompt.text.contains("checkpoint for outcome 2"));
    talk.starts(&prompt).await;
    finish(&world, talk, "No additional input yet.").await;
    settle().await;
    assert_eq!(world.fake.starts.lock().len(), 3);
    assert_eq!(world.sql("SELECT CAST(count(*) AS TEXT) FROM inbox_watch").await, "0");
    assert_eq!(detail(&world, 1).await["events"][0]["kind"], "activity");
}

#[tokio::test(start_paused = true)]
async fn bounded_source_search_continues_across_empty_windows_and_exact_ids_keep_the_same_grant() {
    let (world, _lead, id) = begin().await;
    let shared = act(
        &world,
        id,
        "shared",
        json!({"kind":"record","subject":"Accounting","finding":"Use saved IDs."}),
    )
    .await
    .unwrap();
    let decision = act(&world, id, "choice", question()).await.unwrap();
    act(
        &world,
        id,
        "child",
        json!({"kind":"delegate","title":"Search","brief":"Check exact matches."}),
    )
    .await
    .unwrap();
    let (_worker, peer, _) = next(&world).await;
    let hidden = world
        .sessions
        .inbox_context(peer, format!("#{}", decision["decision"]), None)
        .await
        .unwrap();
    assert_eq!(hidden["records"], json!([]));
    // A long project with an older source and many unrelated updates.
    world
        .store
        .write(|db| {
            db.execute(
                "WITH RECURSIVE items(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM items WHERE x<260)
            INSERT INTO inbox_event(outcome_id,project_id,kind,revision,at,text)
            SELECT 1,1,'activity',1,x,'internal progress' FROM items",
                [],
            )?;
            Ok(())
        })
        .await
        .unwrap();
    let first = world.sessions.inbox_context(peer, "Accounting".into(), None).await.unwrap();
    assert_eq!(first["records"], json!([]));
    let before = first["before"].as_i64().unwrap();
    let second =
        world.sessions.inbox_context(peer, "Accounting".into(), Some(before)).await.unwrap();
    assert_eq!(second["records"][0]["id"], shared["event"]);
    assert!(second["before"].is_null());
    let direct =
        world.sessions.inbox_context(peer, format!("#{}", shared["event"]), None).await.unwrap();
    assert_eq!(direct["records"], second["records"]);
    let page = detail(&world, 1).await;
    assert_eq!(page["events"].as_array().unwrap().len(), 32);
    let older = world.sessions.inbox_detail(1, page["before"].as_i64()).await.unwrap();
    assert!(older["events"][0]["id"].as_i64() < page["before"].as_i64());
}
