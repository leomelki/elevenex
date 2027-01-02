//! A worker whose turn is over without a report does not look busy.

use super::{repos::eventually, *};
use session::Envelope;

const SIGNED_OUT: &str = "Claude Code is not signed in. Run `claude auth login` in a terminal.";

/// The worker in the plan once it is in this state.
async fn worker_in(w: &World, goal: i64, child: i64, state: &str) -> Value {
    eventually(async || {
        let goal = w.get(format!("{API}/{goal}")).await.ok()["goal"].clone();
        let mut workers = goal["workers"].as_array().unwrap().iter();
        workers.find(|row| row["task"] == child && row["state"] == state).cloned()
    })
    .await
}

/// What the lead was told of a conversation, with the note that came along.
async fn told_of(w: &World, child: i64) -> Vec<String> {
    let session = w.session(child).await;
    let prompts = w.agent.prompts();
    let told = prompts.iter().map(|text| Envelope::decode(text));
    told.filter(|told| told.updates.iter().any(|update| update.session.get() == session))
        .filter_map(|told| told.note)
        .collect()
}

fn go(id: &str, child: i64, instruction: &str) -> Value {
    json!({"requestId":id,"child":child,"instruction":instruction})
}

/// A new process of the lead, after the one from before the restart is gone.
async fn lead_again(w: &World, task: i64) -> Agent {
    let (before, session) = (w.agent.launches().len(), w.session(task).await);
    let chat = format!("/api/desktop-workspace/tasks/{task}/sessions/{session}/chat");
    let say = json!({"type":"send","text":"Go on","queue":false,"deliveryId":crate::chat::uuid()});
    w.post(&chat, say).await.ok();
    Agent::launched(w, before + 1).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_plan_says_that_a_worker_ended_and_its_work_goes_on() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let child = add(&w, &lead, 2, "builder").await;
    let other = add(&w, &lead, 3, "builder").await;
    lead.call(&w, "lead_dispatch", go("go", child, "Try, then give up")).await.unwrap();
    let row = worker_in(&w, task, child, "blocked").await;
    assert_eq!((&row["note"], &row["failures"]), (&json!("Stopped without handing in"), &json!(1)));
    let card = w.get(API).await.ok()["items"][0].clone();
    assert_eq!(card["children"][0]["state"], "blocked");
    let goal = w.get(format!("{API}/{task}")).await.ok()["goal"].clone();
    assert_eq!((&goal["moments"][0]["kind"], &goal["revision"]), (&json!("blocked"), &json!(6)));
    eventually(async || (!told_of(&w, child).await.is_empty()).then_some(())).await;

    // What it had is free for another agent. The lead names the revision from before the end.
    let mut next = go("next", other, "Try, then give up");
    next["revision"] = json!(5);
    lead.call(&w, "lead_dispatch", next).await.unwrap();
    worker_in(&w, task, other, "blocked").await;
    eventually(async || (!told_of(&w, other).await.is_empty()).then_some(())).await;
    assert_eq!(told_of(&w, child).await.len(), 1, "once");

    let revision = w.get(format!("{API}/{task}")).await.ok()["goal"]["revision"].clone();
    w.restart().await;
    assert_eq!(worker_in(&w, task, child, "blocked").await, row, "nothing is counted again");
    assert_eq!(w.get(format!("{API}/{task}")).await.ok()["goal"]["revision"], revision);

    // Or the same one tries again. After the second time a person looks at it.
    let lead = lead_again(&w, task).await;
    lead.call(&w, "lead_dispatch", go("again", child, "Try, then give up")).await.unwrap();
    let again = eventually(async || {
        let row = worker_in(&w, task, child, "blocked").await;
        (row["ticket"] != goal["workers"][0]["ticket"]).then_some(row)
    })
    .await;
    assert_eq!(again["failures"], 2);
    let refused = lead.call(&w, "lead_dispatch", go("third", child, "And again")).await;
    assert!(refused.unwrap_err()["message"].as_str().unwrap().starts_with("Two failures"));
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_agent_that_cannot_start_gives_its_reason() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let child = add(&w, &lead, 2, "builder").await;
    w.agent.refuse(Some(SIGNED_OUT));
    lead.call(&w, "lead_dispatch", go("out", child, "Build it")).await.unwrap();
    let row = worker_in(&w, task, child, "blocked").await;
    assert_eq!((&row["note"], &row["failures"]), (&json!(SIGNED_OUT), &json!(1)));
    let told = eventually(async || told_of(&w, child).await.pop()).await;
    assert!(told.contains("not signed in") && told.contains("\"blocked\""), "{told}");
    w.agent.refuse(None);
    dispatch(&w, &lead, 4, child).await;
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_restart_ends_what_ran_and_finds_what_had_ended() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let cut = add(&w, &lead, 2, "investigator").await;
    let silent = add(&w, &lead, 3, "investigator").await;
    lead.call(&w, "lead_dispatch", go("cut", cut, "Look and wait")).await.unwrap();
    eventually(async || w.agent.prompts().iter().find(|p| p.contains("and wait")).map(|_| ()))
        .await;
    lead.call(&w, "lead_dispatch", go("silent", silent, "Look, then give up")).await.unwrap();
    let before = worker_in(&w, task, silent, "blocked").await;
    worker_in(&w, task, cut, "assigned").await;
    // As if the engine had crashed between the end of the turn and the change of the plan.
    w.restart_after(move |db| {
        db.execute(
            "UPDATE lead SET plan=json_set(plan,'$.workers[1].state','assigned',
               '$.workers[1].note','Check the example','$.workers[1].failures',0)",
            [],
        )?;
        db.execute("UPDATE lead_member SET held=0 WHERE task_id=?1", [silent])?;
        Ok(())
    })
    .await;
    assert_eq!(worker_in(&w, task, silent, "blocked").await, before, "the same answer");
    // That was no fault of the agent.
    let row = worker_in(&w, task, cut, "blocked").await;
    let lost = json!("Elevenex stopped while this was in progress.");
    assert_eq!((&row["note"], &row["failures"]), (&lost, &json!(0)));
    w.restart().await;
    assert_eq!(worker_in(&w, task, cut, "blocked").await, row);
    let lead = lead_again(&w, task).await;
    lead.call(&w, "lead_dispatch", go("on", cut, "Look again")).await.unwrap();
    w.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_worker_that_a_person_stopped_is_theirs_to_continue() {
    let mut w = World::new().await;
    let (task, lead) = start(&w).await;
    let child = add(&w, &lead, 2, "investigator").await;
    lead.call(&w, "lead_dispatch", go("go", child, "Look and wait")).await.unwrap();
    eventually(async || w.agent.prompts().iter().find(|p| p.contains("and wait")).map(|_| ()))
        .await;
    let session = w.session(child).await;
    let chat = format!("/api/desktop-workspace/tasks/{child}/sessions/{session}/chat");
    w.post(&chat, json!({"type":"stop"})).await.ok();
    eventually(async || told_of(&w, child).await.pop()).await;
    worker_in(&w, task, child, "assigned").await;
    // It goes on with the same ticket, and its lead hears of that end as well.
    let say = json!({"type":"send","text":"Go on","queue":false,"deliveryId":crate::chat::uuid()});
    w.post(&chat, say).await.ok();
    let row = worker_in(&w, task, child, "blocked").await;
    assert_eq!(row["note"], "Stopped without handing in");
    eventually(async || (told_of(&w, child).await.len() == 2).then_some(())).await;
    w.close().await;
}
