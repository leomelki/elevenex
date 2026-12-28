//! Delivery: at most once, never lost, and never claimed without proof.

use crate::{
    fake::Call,
    world::{World, settle},
};
use base::Error;
use harness::{Event, SendError};
use session::{Draft, Mode, Phase, PromptState};
use std::{sync::Arc, time::Duration};

fn draft(text: &str, mode: Mode) -> Draft {
    Draft { mode, ..Draft::text(text) }
}

#[tokio::test(start_paused = true)]
async fn a_prompt_starts_the_agent_and_is_settled_by_evidence() {
    let world = World::new().await;
    let id = world.session().await;
    let receipt = world.send(id, "Fix the login").await;
    assert_eq!(receipt.state, PromptState::Queued);

    let mut agent = world.fake.next().await;
    assert_eq!(agent.launch.instructions.as_deref(), Some("Be brief."));
    assert!(agent.launch.saved.is_none());
    let Call::Send(prompt, reply) = agent.next().await else { panic!() };
    assert_eq!((&*prompt.id, &*prompt.text), (&*receipt.id, "Fix the login"));
    assert_eq!(world.state(&receipt).await, "pending");
    let now = world.until(id, |now| now.turn.phase == Phase::Starting).await;
    assert_eq!(now.sent[0].id, receipt.id, "it stays visible on its way");

    reply.send(Ok(())).unwrap();
    let item = agent.starts(&prompt).await;
    let now = world.until(id, |now| now.turn.item.is_some()).await;
    assert_eq!(now.turn.item.as_ref(), Some(&item));
    assert!(now.sent.is_empty() && now.started);
    agent.says("Done.").await;
    agent.ends().await;
    world.idle(id).await;
    let settled = world.sessions.receipt(&receipt.id).await.unwrap().unwrap();
    assert_eq!((settled.state, settled.item.as_deref()), (PromptState::Accepted, Some(&*item)));
}

#[tokio::test(start_paused = true)]
async fn sending_twice_with_one_id_sends_once() {
    let world = World::new().await;
    let id = world.session().await;
    let first = draft("Do it", Mode::Auto);
    let (a, b) = tokio::join!(
        world.sessions.send(id, first.clone()),
        world.sessions.send(id, first.clone())
    );
    assert_eq!(a.unwrap().id, b.unwrap().id);
    let mut agent = world.fake.next().await;
    agent.turn("ok").await;
    world.idle(id).await;
    // A reply that got lost is asked for again, much later.
    let again = world.sessions.send(id, first.clone()).await.unwrap();
    assert_eq!(again.state, PromptState::Accepted);
    settle().await;
    assert!(agent.calls.try_recv().is_err(), "the agent saw it once");

    let mut other = first;
    other.envelope.text = "Do something else".into();
    let refused = world.sessions.send(id, other).await.unwrap_err();
    assert!(refused.has_code("prompt-conflict"));
}

#[tokio::test(start_paused = true)]
async fn a_lost_reply_is_unconfirmed_until_the_agent_proves_otherwise() {
    let world = World::new().await;
    let id = world.session().await;
    let receipt = world.send(id, "Deploy").await;
    let waiting = draft("Then test", Mode::Queue);
    let mut agent = world.fake.next().await;
    let Call::Send(prompt, reply) = agent.next().await else { panic!() };
    world.sessions.send(id, waiting).await.unwrap();
    reply.send(Err(SendError::Unknown(Error::unavailable("The pipe broke.")))).unwrap();

    let now = world.until(id, |now| !now.undelivered.is_empty()).await;
    assert_eq!(now.undelivered[0].state, PromptState::Unconfirmed);
    assert_eq!(&*now.undelivered[0].reason, "The pipe broke.");
    assert!(now.paused && now.queue.len() == 1, "nothing else runs on top of doubt");
    assert!(
        world.sessions.retry(id, &receipt.id, false).await.unwrap_err().has_code("unconfirmed")
    );
    settle().await;
    assert!(agent.calls.try_recv().is_err());

    // It had arrived after all.
    agent.starts(&prompt).await;
    let now = world.until(id, |now| now.undelivered.is_empty()).await;
    assert_eq!(now.turn.prompt, Some(receipt.id.clone()));
    assert_eq!(world.state(&receipt).await, "accepted");
}

#[tokio::test(start_paused = true)]
async fn a_silent_agent_leaves_a_prompt_unconfirmed() {
    let world = World::new().await;
    let id = world.session().await;
    let receipt = world.send(id, "Hello?").await;
    let mut agent = world.fake.next().await;
    let Call::Send(_, late) = agent.next().await else { panic!() };
    crate::world::pass(world.limits.send + Duration::from_millis(1)).await;
    let now = world.idle(id).await;
    assert_eq!(now.undelivered[0].prompt.id, receipt.id);
    assert_eq!(world.state(&receipt).await, "unconfirmed");

    // A person looked, and decides that it did not arrive.
    world.sessions.retry(id, &receipt.id, true).await.unwrap();
    let Call::Send(retry, reply) = agent.next().await else { panic!() };
    assert_eq!(retry.id, receipt.id);
    // The first attempt's answer cannot settle the retry, even with the same id.
    let _ = late.send(Err(SendError::Refused(Error::conflict("Too late."))));
    settle().await;
    assert_eq!(world.state(&receipt).await, "pending");
    reply.send(Ok(())).unwrap();
    agent.starts(&retry).await;
    agent.ends().await;
    assert!(world.idle(id).await.undelivered.is_empty());
    assert_eq!(world.state(&receipt).await, "accepted");
}

#[tokio::test(start_paused = true)]
async fn a_refused_prompt_keeps_its_text_and_can_be_retried() {
    let world = World::new().await;
    let id = world.session().await;
    world.fake.refuse.lock().push_back(Some(Error::unavailable("Sign in to Fake first.")));
    // Someone looks at it. Otherwise it is put away as soon as nothing is left to do,
    // and only the reason beside the prompt is kept.
    let mut chat = world.sessions.watch(id).await.unwrap();
    let receipt = world.send(id, "Important words").await;
    let now = crate::world::until(&mut chat, |now| !now.undelivered.is_empty()).await;
    assert_eq!(now.turn.phase, Phase::Idle);
    assert_eq!(now.undelivered[0].state, PromptState::Failed);
    assert_eq!(&*now.undelivered[0].prompt.text, "Important words");
    assert_eq!(now.error.as_deref(), Some("Sign in to Fake first."));
    assert!(!now.started, "the agent never had anything");

    world.sessions.retry(id, &receipt.id, false).await.unwrap();
    let mut agent = world.fake.next().await;
    assert_eq!(agent.turn("ok").await.id, receipt.id);
    let now = world.idle(id).await;
    assert!(now.undelivered.is_empty() && now.error.is_none());
    assert_eq!(world.state(&receipt).await, "accepted");

    // Or it is dismissed, and the receipt still tells what happened.
    let id = world.session().await;
    *world.places.missing.lock() = Some("This task is finished.");
    let lost = world.send(id, "Too late").await;
    world.until(id, |now| !now.undelivered.is_empty()).await;
    world.sessions.discard(id, &lost.id).await.unwrap();
    assert!(world.sessions.snapshot(id).await.unwrap().undelivered.is_empty());
    assert_eq!(world.state(&lost).await, "failed");
}

#[tokio::test(start_paused = true)]
async fn queued_prompts_run_in_order_and_can_be_rearranged() {
    let world = World::new().await;
    let id = world.session().await;
    world.send(id, "first").await;
    let mut agent = world.fake.next().await;
    let first = agent.takes().await;
    agent.starts(&first).await;
    let mut queued = Vec::new();
    for text in ["a", "b", "c", "d"] {
        queued.push(world.sessions.send(id, draft(text, Mode::Queue)).await.unwrap().id);
    }
    let [a, b, c, d] = &queued[..] else { panic!() };
    world.sessions.discard(id, b).await.unwrap();
    let stale = world.sessions.reorder(id, vec![a.clone(), b.clone(), c.clone()]).await;
    assert!(stale.unwrap_err().has_code("stale-queue"));
    world.sessions.reorder(id, vec![d.clone(), a.clone(), c.clone()]).await.unwrap();
    settle().await;
    assert!(agent.calls.try_recv().is_err(), "queued means after the turn");
    agent.ends().await;
    let mut seen = Vec::new();
    for _ in 0..3 {
        seen.push(agent.turn("ok").await.text);
    }
    assert_eq!(seen, ["d", "a", "c"]);
    let late = world.sessions.discard(id, a).await.unwrap_err();
    assert!(late.has_code("already-sent"));
}

#[tokio::test(start_paused = true)]
async fn failed_queue_writes_leave_the_original_prompts_and_order_visible() {
    let world = World::new().await;
    let id = world.session().await;
    world.send(id, "first").await;
    let mut agent = world.fake.next().await;
    let first = agent.takes().await;
    agent.starts(&first).await;
    let a = world.sessions.send(id, draft("a", Mode::Queue)).await.unwrap();
    let b = world.sessions.send(id, draft("b", Mode::Queue)).await.unwrap();
    world
        .store
        .write(|db| {
            db.execute_batch(
                "CREATE TRIGGER refused BEFORE UPDATE ON prompt
            BEGIN SELECT RAISE(FAIL, 'write failed'); END;",
            )?;
            Ok(())
        })
        .await
        .unwrap();
    let order = vec![b.id.clone(), a.id.clone()];
    assert!(world.sessions.reorder(id, order).await.is_err());
    assert!(world.sessions.promote(id, &b.id).await.is_err());
    assert!(world.sessions.discard(id, &a.id).await.is_err());
    let now = world.sessions.snapshot(id).await.unwrap();
    assert_eq!(now.queue.iter().map(|p| &*p.text).collect::<Vec<_>>(), ["a", "b"]);
    assert_eq!(world.state(&a).await, "queued");
    assert_eq!(world.state(&b).await, "queued");
    world.store.write(|db| Ok(db.execute_batch("DROP TRIGGER refused")?)).await.unwrap();
    world.sessions.discard(id, &a.id).await.unwrap();
    agent.ends().await;
    assert_eq!(agent.turn("ok").await.id, b.id);
}

#[tokio::test(start_paused = true)]
async fn a_message_joins_the_running_turn_and_counts_once_it_is_read() {
    let world = World::new().await;
    let id = world.session().await;
    world.send(id, "Refactor").await;
    let mut agent = world.fake.next().await;
    let first = agent.takes().await;
    // Sent while the turn is only starting: it waits for it, then joins.
    let steer = world.send(id, "Keep the tests").await;
    agent.starts(&first).await;
    let joined = agent.takes_steer().await;
    assert_eq!(joined.id, steer.id);
    settle().await;
    assert_eq!(world.state(&steer).await, "pending", "taken is not read");
    assert_eq!(world.sessions.snapshot(id).await.unwrap().sent[0].id, steer.id);
    agent.shows(&joined).await;
    world.until(id, |now| now.sent.is_empty()).await;
    assert_eq!(world.state(&steer).await, "accepted");
}

#[tokio::test(start_paused = true)]
async fn a_steer_that_misses_the_turn_starts_one() {
    let world = World::new().await;
    let id = world.session().await;
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    let first = agent.takes().await;
    agent.starts(&first).await;
    let steer = world.sessions.send(id, draft("wait", Mode::Steer)).await.unwrap();
    let Call::Steer(prompt, reply) = agent.next().await else { panic!() };
    // The turn ends while the steer is on the wire, in either order.
    agent.ends().await;
    settle().await;
    let gone = Error::conflict("No turn.").code("no-turn");
    reply.send(Err(SendError::Refused(gone))).unwrap();
    let again = agent.turn("ok").await;
    assert_eq!((again.id, again.text), (steer.id.clone(), prompt.text));
    world.idle(id).await;
    assert_eq!(world.state(&steer).await, "accepted");
    let idle = world.sessions.send(id, draft("too late", Mode::Steer)).await.unwrap_err();
    assert!(idle.has_code("no-turn"));
}

#[tokio::test(start_paused = true)]
async fn an_agent_may_run_a_late_steer_as_its_own_turn() {
    let world = World::new().await;
    let id = world.session().await;
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    let first = agent.takes().await;
    agent.starts(&first).await;
    let steer = world.send(id, "also this").await;
    let queued = world.sessions.send(id, draft("later", Mode::Queue)).await.unwrap();
    let joined = agent.takes_steer().await;
    agent.ends().await;
    settle().await;
    assert!(agent.calls.try_recv().is_err(), "the queue waits until that is clear");
    agent.starts(&joined).await;
    agent.ends().await;
    assert_eq!(agent.turn("ok").await.id, queued.id);
    assert_eq!(world.state(&steer).await, "accepted");
}

#[tokio::test(start_paused = true)]
async fn a_steer_nobody_read_is_not_called_delivered() {
    let world = World::new().await;
    let id = world.session().await;
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    let first = agent.takes().await;
    agent.starts(&first).await;
    let steer = world.send(id, "also this").await;
    agent.takes_steer().await;
    agent.ends().await;
    crate::world::pass(world.limits.linger).await;
    let now = world.until(id, |now| !now.undelivered.is_empty()).await;
    assert_eq!(&*now.undelivered[0].prompt.text, "also this");
    assert_eq!(world.state(&steer).await, "unconfirmed");
}

#[tokio::test(start_paused = true)]
async fn a_queued_prompt_can_be_promoted_into_the_turn() {
    let world = World::new().await;
    let id = world.session().await;
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    let first = agent.takes().await;
    agent.starts(&first).await;
    world.sessions.send(id, draft("one", Mode::Queue)).await.unwrap();
    let two = world.sessions.send(id, draft("two", Mode::Queue)).await.unwrap();
    world.sessions.promote(id, &two.id).await.unwrap();
    let joined = agent.takes_steer().await;
    assert_eq!(joined.text, "two");
    agent.shows(&joined).await;
    agent.ends().await;
    assert_eq!(agent.turn("ok").await.text, "one");
}

#[tokio::test(start_paused = true)]
async fn without_steering_messages_wait_for_their_own_turn() {
    let world = World::new().await;
    let id = world.session().await;
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    let first = agent.takes().await;
    agent.starts(&first).await;
    world.send(id, "more").await;
    let Call::Steer(_, reply) = agent.next().await else { panic!() };
    // This kind of turn cannot be joined. A definite refusal loses nothing.
    let busy = Error::conflict("Not steerable.").code("busy");
    reply.send(Err(SendError::Refused(busy))).unwrap();
    settle().await;
    assert!(agent.calls.try_recv().is_err(), "it is not offered again and again");
    agent.ends().await;
    assert_eq!(agent.turn("ok").await.text, "more");
}

#[tokio::test(start_paused = true)]
async fn images_travel_in_files_and_are_gone_once_delivered() {
    let world = World::new().await;
    let id = world.session().await;
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    let first = agent.takes().await;
    agent.starts(&first).await;
    let picture = harness::PromptImage { mime: "image/png".into(), data: "aGVsbG8=".into() };
    let send = Draft { images: vec![picture], ..draft("Look", Mode::Queue) };
    world.sessions.send(id, send.clone()).await.unwrap();
    let queued = world.sessions.snapshot(id).await.unwrap().queue[0].clone();
    assert_eq!(std::fs::read(&queued.images[0].path).unwrap(), b"hello");
    let body = world.sql("SELECT body FROM prompt WHERE state = 'queued'").await;
    assert!(!body.contains("aGVsbG8"), "{body}");
    agent.ends().await;
    let prompt = agent.turn("Nice").await;
    assert_eq!(&*prompt.images[0].data, "aGVsbG8=");
    world.idle(id).await;
    settle().await;
    assert!(!queued.images[0].path.exists());
    // Repeating the send saves nothing.
    world.sessions.send(id, send).await.unwrap();
    settle().await;
    assert!(!queued.images[0].path.exists());
}

#[tokio::test(start_paused = true)]
async fn a_turn_the_agent_starts_by_itself_does_not_swallow_a_prompt() {
    let world = World::new().await;
    let id = world.session().await;
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    agent.turn("Tests are running in the background").await;
    world.idle(id).await;
    let next = world.send(id, "And then?").await;
    let Call::Send(prompt, reply) = agent.next().await else { panic!() };
    // Background work reports back at the same moment.
    agent.emit(Event::TurnStarted { prompt: None }).await;
    settle().await;
    let busy = Error::conflict("A turn is running.").code("busy");
    reply.send(Err(SendError::Refused(busy))).unwrap();
    agent.ends().await;
    assert_eq!(agent.turn("ok").await.id, prompt.id);
    world.idle(id).await;
    assert_eq!(world.state(&next).await, "accepted");
}

#[tokio::test(start_paused = true)]
async fn a_full_queue_and_unreadable_requests_are_refused() {
    let world = World::with(session::Limits { queue: 1, ..Default::default() }, None).await;
    let id = world.session().await;
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    let first = agent.takes().await;
    agent.starts(&first).await;
    world.sessions.send(id, draft("a", Mode::Queue)).await.unwrap();
    let full = world.sessions.send(id, draft("b", Mode::Queue)).await.unwrap_err();
    assert!(full.has_code("queue-full"));
    for bad in [
        Draft::text("  "),
        Draft { id: Arc::from("not-a-uuid"), ..Draft::text("x") },
        Draft::text("x".repeat(session::PROMPT_BYTES + 1)),
    ] {
        world.sessions.send(id, bad).await.unwrap_err();
    }
}
