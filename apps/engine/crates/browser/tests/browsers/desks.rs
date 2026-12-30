//! The browser of a desktop: jobs are handed over once, over its connection.

use crate::world::{ME, OTHER, SECOND, TASK, World, soon};
use base::TaskResource;
use browser::{Desk, Place, Status};
use serde_json::{Value, json};
use std::time::Duration;

async fn hear(desk: &mut Desk) -> Value {
    serde_json::from_str(&soon(desk.next()).await.expect("a message")).unwrap()
}
async fn open(world: &World, name: &str) -> Desk {
    let mut desk = world.browsers.desk(TASK, name.into()).await.unwrap();
    assert_eq!(hear(&mut desk).await["type"], "ports");
    desk
}
fn done(job: &Value, value: Value) -> String {
    let result = json!({ "sandboxId": "s", "value": value, "logs": ["l"], "images": [
        { "data": "iVA=", "mimeType": "image/png", "width": 2, "height": 1 }] });
    json!({ "type": "done", "id": job["id"], "result": result }).to_string()
}
/// Take the next job and answer it.
async fn serve(desk: &mut Desk, value: Value) -> Value {
    let job = hear(desk).await;
    desk.receive(&done(&job, value)).unwrap();
    job
}

#[tokio::test]
async fn code_goes_to_the_desktop_that_is_open() {
    let world = World::new();
    world.serve(&[3000]);
    let mut desk = world.browsers.desk(TASK, "one".into()).await.unwrap();
    assert_eq!(hear(&mut desk).await, json!({ "type": "ports", "ports": [3000] }));
    let (outcome, job) =
        soon(async { tokio::join!(world.run("return 1"), serve(&mut desk, json!(1))) }).await;
    let outcome = outcome.unwrap();
    assert_eq!((outcome.place, &outcome.value), (Place::Desktop, &json!(1)));
    assert_eq!((outcome.pictures[0].width, &*outcome.pictures[0].bytes), (2, &b"\x89P"[..]));
    assert_eq!(job["code"], "return 1");
    assert_eq!((&job["sessionId"], &job["timeoutMs"]), (&json!(1), &json!(5000)));
    assert_eq!(world.journal(), "", "no other browser was needed");
    // The receipt is good once.
    desk.receive(&done(&job, json!(2))).unwrap();

    world.serve(&[3000, 5173]);
    assert_eq!(hear(&mut desk).await["ports"], json!([3000, 5173]));
    assert!(desk.receive("nonsense").is_err());
}

#[tokio::test]
async fn what_was_handed_over_is_never_handed_over_again() {
    let world = World::new();
    let mut desk = open(&world, "one").await;
    let (lost, ()) = soon(async {
        tokio::join!(world.run("buy()"), async {
            assert_eq!(hear(&mut desk).await["code"], "buy()");
            assert_eq!(world.browsers.running(TASK), 1);
            drop(desk);
        })
    })
    .await;
    let lost = lost.unwrap_err();
    assert!(lost.has_code("browser-left"), "{lost:?}");
    assert_eq!(world.browsers.running(TASK), 0);

    // It comes back and is not told about the past.
    let mut desk = open(&world, "one").await;
    assert!(tokio::time::timeout(SECOND / 10, desk.next()).await.is_err());
    let (outcome, _) =
        soon(async { tokio::join!(world.run("look()"), serve(&mut desk, json!("ok"))) }).await;
    assert_eq!(outcome.unwrap().value, "ok");
}

#[tokio::test]
async fn an_agent_is_told_when_its_pages_are_away() {
    let world = World::new();
    let mut desk = open(&world, "one").await;
    let _ = soon(async { tokio::join!(world.run("a"), serve(&mut desk, json!(1))) }).await;
    drop(desk);
    let away = world.run("say b").await.unwrap_err();
    assert!(away.has_code("browser-away"), "{away:?}");
    assert_eq!(world.journal(), "", "nothing was started behind its back");
    let outcome = soon(world.run("say b")).await.unwrap();
    assert_eq!((outcome.place, outcome.value.as_str()), (Place::Background, Some("b")));

    // From now on its pages are there, whatever opens.
    let mut desk = open(&world, "one").await;
    assert_eq!(soon(world.run("say c")).await.unwrap().place, Place::Background);
    // Others go where the person can see them.
    let other = world.browsers.run(OTHER, "d", SECOND);
    let (outcome, _) = soon(async { tokio::join!(other, serve(&mut desk, json!(1))) }).await;
    assert_eq!(outcome.unwrap().place, Place::Desktop);
    // So does the first, once it wants to.
    soon(world.browsers.reset(ME)).await.unwrap();
    let (outcome, _) =
        soon(async { tokio::join!(world.run("e"), serve(&mut desk, json!(1))) }).await;
    assert_eq!(outcome.unwrap().place, Place::Desktop);
}

#[tokio::test]
async fn of_several_desktops_a_conversation_keeps_to_one() {
    let world = World::new();
    let mut first = open(&world, "one").await;
    let _ = soon(async { tokio::join!(world.run("a"), serve(&mut first, json!(1))) }).await;
    let mut second = open(&world, "two").await;
    let _ = soon(async { tokio::join!(world.run("b"), serve(&mut first, json!(1))) }).await;
    let other = world.browsers.run(OTHER, "c", SECOND);
    let (outcome, _) = soon(async { tokio::join!(other, serve(&mut second, json!(1))) }).await;
    outcome.unwrap();
    // The same browser over a new connection ends the old one.
    let _again = open(&world, "one").await;
    assert_eq!(soon(first.next()).await, None);
}

#[tokio::test]
async fn giving_up_and_resetting_reach_the_desktop() {
    let world = World::new();
    let mut desk = open(&world, "one").await;
    assert!(tokio::time::timeout(SECOND / 10, world.run("forever()")).await.is_err());
    let job = hear(&mut desk).await;
    assert_eq!(hear(&mut desk).await, json!({ "type": "cancel", "id": job["id"] }));

    let (stopped, reset) = soon(async {
        tokio::join!(world.run("forever()"), async {
            let running = hear(&mut desk).await;
            let (reset, ()) = tokio::join!(world.browsers.reset(ME), async {
                let order = hear(&mut desk).await;
                assert_eq!((&order["type"], &order["sessionId"]), (&json!("reset"), &json!(1)));
                let failed = json!({ "type": "failed", "id": running["id"], "message": "Reset." });
                desk.receive(&failed.to_string()).unwrap();
                desk.receive(&done(&order, json!(null))).unwrap();
            });
            reset
        })
    })
    .await;
    assert_eq!(stopped.unwrap_err().message(), "Reset.");
    reset.unwrap();
}

#[tokio::test]
async fn a_person_answers_in_the_desktop_even_after_a_while_away() {
    let world = World::new();
    let mut desk = open(&world, "one").await;
    let request = |status: &str| {
        json!({ "id": "r", "sessionId": 1, "tabId": "t", "kind": "action", "message": "Sign in",
            "status": status, "expiresAt": base::Millis::now().0 + 60_000 })
    };
    let ask = async {
        let job = hear(&mut desk).await;
        let result = json!({ "sandboxId": "s", "value": null, "requests": [request("pending")] });
        let done = json!({ "type": "done", "id": job["id"], "result": result });
        desk.receive(&done.to_string()).unwrap();
    };
    soon(async { tokio::join!(world.run("ask()"), ask) }).await.0.unwrap();
    drop(desk);
    let (asked, ()) = soon(async {
        tokio::join!(world.browsers.wait(ME, "r", 10 * SECOND), async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let desk = open(&world, "one").await;
            let news = json!({ "type": "requests", "requests": [request("completed")] });
            desk.receive(&news.to_string()).unwrap();
        })
    })
    .await;
    assert_eq!(asked.unwrap().request.status, Status::Completed);
}

#[tokio::test]
async fn closing_the_task_ends_the_connection() {
    let world = World::new();
    let mut desk = open(&world, "one").await;
    let (outcome, ()) = soon(async {
        tokio::join!(world.run("forever()"), async {
            hear(&mut desk).await;
            world.browsers.stop(TASK).await.unwrap();
        })
    })
    .await;
    assert!(outcome.unwrap_err().has_code("browser-left"));
    assert_eq!(soon(desk.next()).await, None);
}
