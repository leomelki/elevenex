//! Conversations that work for each other: told once, never in a loop.

use crate::{
    fake::{Call, Talk},
    world::{TASK, World, pass, settle},
};
use base::{Millis, SessionId};
use harness::{Ask, AskKind, Event, Outcome as Ended, Work, WorkKind, WorkStatus};
use session::{
    Address, ArchivedBy, By, Consent, Envelope, Handoff, Happening, Message, Mode, NewChild,
    Outcome, Phase, PromptState, Purpose, Status, Update, Wait,
};
use std::time::Duration;

fn brief(request: &str, text: &str) -> NewChild {
    NewChild { request: request.into(), text: text.into(), ..NewChild::default() }
}
fn message(request: &str, text: &str) -> Message {
    Message { request: request.into(), text: text.into(), ..Message::default() }
}
fn wait(sessions: &[SessionId], after: Option<String>) -> Wait {
    Wait { sessions: sessions.to_vec(), after, limit: Duration::from_secs(60) }
}
fn news(text: &str) -> Vec<Update> {
    Envelope::decode(text).updates
}
fn question(id: &str) -> Event {
    let kind = AskKind::Plan { text: "1. Do it".into() };
    Event::Asked(Ask { id: id.into(), at: Millis::now(), kind, call_id: None, agent_id: None })
}

/// A caller in the middle of a turn, with one delegate that has its brief.
struct Pair {
    caller: SessionId,
    boss: Talk,
    child: SessionId,
    worker: Talk,
    handoff: Handoff,
}

async fn pair(world: &World) -> Pair {
    let caller = world.session().await;
    world.send(caller, "Split this up").await;
    let mut boss = world.fake.next().await;
    let prompt = boss.takes().await;
    boss.starts(&prompt).await;
    world.until(caller, |now| now.turn.phase == Phase::Running).await;
    let handoff = world.sessions.delegate(caller, brief("r1", "Write the tests")).await.unwrap();
    let mut worker = world.fake.next().await;
    let prompt = worker.takes().await;
    worker.starts(&prompt).await;
    let child = handoff.assignment.child;
    world.until(child, |now| now.turn.item.is_some()).await;
    Pair { caller, boss, child, worker, handoff }
}

#[tokio::test(start_paused = true)]
async fn a_delegate_gets_a_brief_it_can_trace_and_repeating_the_call_starts_nothing() {
    let world = World::new().await;
    let caller = world.session().await;
    world.send(caller, "Go").await;
    let mut boss = world.fake.next().await;
    boss.turn("ok").await;
    world.idle(caller).await;
    let work = brief("r1", "Write the tests");
    let (a, b) = tokio::join!(
        world.sessions.delegate(caller, work.clone()),
        world.sessions.delegate(caller, work)
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_eq!(a.assignment.id, b.assignment.id);
    let mut worker = world.fake.next().await;
    let sent = Envelope::decode(&worker.takes().await.text);
    let from = sent.from.unwrap();
    assert_eq!(
        (from.session, from.purpose, sent.text.as_str()),
        (caller, Purpose::Assignment, "Write the tests")
    );
    assert_eq!(from.id, *a.receipt.id);
    let row = world.sessions.row(a.assignment.child).await.unwrap();
    assert_eq!((row.parent, row.delegated_by.unwrap().id, row.task), (Some(caller), caller, TASK));
    let other = world.sessions.delegate(caller, brief("r1", "Something else")).await;
    assert!(other.unwrap_err().has_code("request-conflict"));
    assert_eq!(world.sessions.delegates(caller).await.unwrap().len(), 1);
    let bad = NewChild { model: Some("imaginary".into()), ..brief("r2", "x") };
    assert!(world.sessions.delegate(caller, bad).await.unwrap_err().has_code("unknown-model"));
}

#[tokio::test(start_paused = true)]
async fn a_busy_caller_hears_the_result_in_its_turn_once() {
    let world = World::new().await;
    let mut p = pair(&world).await;
    p.worker.says("All 12 tests pass.").await;
    p.worker.ends().await;
    let told = p.boss.takes_steer().await;
    let updates = news(&told.text);
    assert_eq!(updates.len(), 1);
    assert_eq!((updates[0].session, updates[0].outcome), (p.child, Outcome::Done));
    assert_eq!(updates[0].reply, "All 12 tests pass.");
    assert_eq!(updates[0].assignment, p.handoff.assignment.id);
    p.boss.shows(&told).await;
    p.boss.ends().await;
    pass(Duration::from_secs(60)).await;
    assert!(p.boss.calls.try_recv().is_err(), "once");
    let settled = &world.sessions.assignments(p.child, None).await.unwrap()[0];
    assert!(settled.reported_at.is_some() && settled.item.is_some());
}

#[tokio::test(start_paused = true)]
async fn an_idle_or_closed_caller_is_woken_with_everything_there_is() {
    let world = World::new().await;
    let mut p = pair(&world).await;
    let second = world.sessions.delegate(p.caller, brief("r2", "Write docs")).await.unwrap();
    let mut writer = world.fake.next().await;
    p.boss.ends().await;
    world.idle(p.caller).await;
    // Its agent was closed in the meantime.
    pass(world.limits.idle).await;
    assert!(!p.boss.is_alive());
    writer.turn("Docs are written.").await;
    let mut boss = world.fake.next().await;
    let told = boss.takes().await;
    assert_eq!(news(&told.text)[0].session, second.assignment.child);
    p.worker.says("Tests too.").await;
    p.worker.ends().await;
    boss.starts(&told).await;
    let more = boss.takes_steer().await;
    assert_eq!(news(&more.text)[0].reply, "Tests too.");
}

#[tokio::test(start_paused = true)]
async fn results_wait_for_a_caller_that_a_person_stopped() {
    let world = World::new().await;
    let mut p = pair(&world).await;
    let (stopped, ()) = tokio::join!(world.sessions.interrupt(p.caller, By::Person), async {
        let Call::Interrupt(reply) = p.boss.next().await else { panic!() };
        reply.send(Ok(())).unwrap();
        p.boss.emit(Event::TurnEnded { outcome: Ended::Interrupted }).await;
    });
    stopped.unwrap();
    p.worker.says("Finished.").await;
    p.worker.ends().await;
    pass(Duration::from_secs(60)).await;
    assert!(p.boss.calls.try_recv().is_err(), "stopped means quiet");
    world.send(p.caller, "Go on").await;
    let prompt = p.boss.takes().await;
    assert_eq!(prompt.text, "Go on");
    p.boss.starts(&prompt).await;
    assert_eq!(news(&p.boss.takes_steer().await.text)[0].reply, "Finished.");
}

#[tokio::test(start_paused = true)]
async fn a_decision_is_told_once_and_the_result_still_follows() {
    let world = World::new().await;
    let mut p = pair(&world).await;
    p.worker.emit(question("plan-1")).await;
    let told = p.boss.takes_steer().await;
    assert_eq!(news(&told.text)[0].outcome, Outcome::Decision);
    p.boss.shows(&told).await;
    p.boss.ends().await;
    world.idle(p.caller).await;
    p.worker.emit(question("plan-1")).await;
    pass(Duration::from_secs(1)).await;
    assert!(p.boss.calls.try_recv().is_err(), "the same question is not news");
    p.worker.emit(Event::Withdrawn { id: "plan-1".into() }).await;
    p.worker.says("Done without it.").await;
    p.worker.ends().await;
    assert_eq!(news(&p.boss.takes().await.text)[0].outcome, Outcome::Done);
}

#[tokio::test(start_paused = true)]
async fn a_refused_decision_notification_is_still_owed() {
    let world = World::new().await;
    let mut p = pair(&world).await;
    p.boss.ends().await;
    world.idle(p.caller).await;
    p.worker.emit(question("plan-1")).await;
    let Call::Send(_, reply) = p.boss.next().await else { panic!() };
    reply.send(Err(harness::SendError::Refused(base::Error::unavailable("Signed out.")))).unwrap();
    world.until(p.caller, |now| now.error.is_some()).await;
    world.send(p.caller, "Signed in").await;
    p.boss.turn("Ready").await;
    let Call::Send(prompt, _) = p.boss.next().await else { panic!() };
    assert_eq!(news(&prompt.text)[0].outcome, Outcome::Decision);
}

#[tokio::test(start_paused = true)]
async fn failure_and_a_stop_by_a_person_are_reported() {
    let world = World::new().await;
    let mut p = pair(&world).await;
    p.worker.fails("Out of credit").await;
    let told = p.boss.takes_steer().await;
    let update = &news(&told.text)[0];
    assert_eq!((update.outcome, update.reply.as_str()), (Outcome::Failed, "Out of credit"));
    p.boss.shows(&told).await;

    let more = message("r2", "Try again");
    let more = world.sessions.assign(p.caller, p.child, more).await.unwrap();
    let prompt = p.worker.takes().await;
    p.worker.starts(&prompt).await;
    let (stopped, ()) = tokio::join!(world.sessions.interrupt(p.child, By::Person), async {
        let Call::Interrupt(reply) = p.worker.next().await else { panic!() };
        reply.send(Ok(())).unwrap();
        p.worker.emit(Event::TurnEnded { outcome: Ended::Interrupted }).await;
    });
    stopped.unwrap();
    let update = &news(&p.boss.takes_steer().await.text)[0];
    assert_eq!((update.outcome, update.assignment), (Outcome::Cancelled, more.assignment.id));
}

#[tokio::test(start_paused = true)]
async fn an_assignment_is_over_when_its_background_work_is() {
    let world = World::new().await;
    let mut p = pair(&world).await;
    let work = Work {
        id: "w".into(),
        kind: WorkKind::Task,
        title: "tests".into(),
        detail: String::new(),
        status: WorkStatus::Running,
        started_at: None,
        background: true,
        can_stop: true,
        can_background: false,
        call_id: None,
        tokens: None,
        tool_uses: None,
    };
    p.worker.emit(Event::Work(vec![work.clone()])).await;
    p.worker.says("I will report when the tests are through.").await;
    p.worker.ends().await;
    pass(Duration::from_secs(600)).await;
    assert!(p.boss.calls.try_recv().is_err(), "that was not the result");
    // The agent wakes up a moment after the work ends.
    p.worker.emit(Event::Work(vec![])).await;
    pass(world.limits.linger / 2).await;
    p.worker.emit(Event::TurnStarted { prompt: None }).await;
    pass(world.limits.linger).await;
    assert!(p.boss.calls.try_recv().is_err());
    p.worker.says("They all pass.").await;
    p.worker.ends().await;
    let told = p.boss.takes_steer().await;
    assert_eq!(news(&told.text)[0].reply, "They all pass.");
    p.boss.shows(&told).await;

    // And if it does not wake up, what it said last is the result.
    world.sessions.assign(p.caller, p.child, message("r2", "Start the server")).await.unwrap();
    let prompt = p.worker.takes().await;
    p.worker.starts(&prompt).await;
    p.worker.emit(Event::Work(vec![work])).await;
    p.worker.says("It is running.").await;
    p.worker.ends().await;
    p.worker.emit(Event::Work(vec![])).await;
    pass(world.limits.linger).await;
    assert_eq!(news(&p.boss.takes_steer().await.text)[0].reply, "It is running.");
}

#[tokio::test(start_paused = true)]
async fn queued_assignments_have_their_own_results() {
    let world = World::new().await;
    let mut p = pair(&world).await;
    let next = Message { mode: Mode::Queue, ..message("r2", "Then the docs") };
    let next = world.sessions.assign(p.caller, p.child, next).await.unwrap();
    assert_eq!(next.receipt.state, PromptState::Queued);
    assert!(next.assignment.outcome.is_none());
    p.worker.says("Tests done.").await;
    p.worker.ends().await;
    let told = p.boss.takes_steer().await;
    assert_eq!(news(&told.text)[0].assignment, p.handoff.assignment.id);
    p.boss.shows(&told).await;
    p.worker.turn("Docs done.").await;
    let update = news(&p.boss.takes_steer().await.text).remove(0);
    assert_eq!((update.assignment, update.reply.as_str()), (next.assignment.id, "Docs done."));
}

#[tokio::test(start_paused = true)]
async fn a_waiting_caller_gets_the_result_from_the_call_alone() {
    let world = World::new().await;
    let mut p = pair(&world).await;
    let (waited, ()) =
        tokio::join!(world.sessions.wait(Some(p.caller), wait(&[p.child], None)), async {
            settle().await;
            p.worker.says("Finished.").await;
            p.worker.ends().await;
        });
    let waited = waited.unwrap();
    let [happened] = &waited.happened[..] else { panic!("{waited:?}") };
    let Happening::Settled { outcome, reply, assignment, .. } = &happened.what else { panic!() };
    assert_eq!((*outcome, reply.as_deref()), (Outcome::Done, Some("Finished.")));
    assert_eq!(*assignment, Some(p.handoff.assignment.id));
    pass(Duration::from_secs(5)).await;
    assert!(p.boss.calls.try_recv().is_err(), "no message says it again");

    // With the cursor only what happens next counts, even if it is over
    // before the next call begins.
    let after = Some(waited.cursor);
    world.sessions.assign(p.caller, p.child, message("r2", "More")).await.unwrap();
    let hold = world.sessions.wait(Some(p.caller), wait(&[p.child], after.clone()));
    let (waited, ()) = tokio::join!(hold, async {
        settle().await;
        p.worker.turn("More done.").await;
    });
    let waited = waited.unwrap();
    assert!(
        matches!(&waited.happened[0].what, Happening::Settled { reply: Some(r), .. } if r == "More done.")
    );
    let short = Wait { limit: Duration::from_millis(10), ..wait(&[p.child], Some(waited.cursor)) };
    let (nothing, ()) =
        tokio::join!(world.sessions.wait(Some(p.caller), short), pass(Duration::from_millis(10)));
    assert!(nothing.unwrap().happened.is_empty());
}

#[tokio::test(start_paused = true)]
async fn an_abandoned_wait_loses_nothing() {
    let world = World::new().await;
    let mut p = pair(&world).await;
    {
        let waiting = world.sessions.wait(Some(p.caller), wait(&[p.child], None));
        tokio::pin!(waiting);
        tokio::select! {
            _ = &mut waiting => panic!("nothing happened yet"),
            () = settle() => {}
        }
        // The client goes away. Then the child finishes.
    }
    p.worker.says("Finished.").await;
    p.worker.ends().await;
    assert_eq!(news(&p.boss.takes_steer().await.text)[0].reply, "Finished.");
}

#[tokio::test(start_paused = true)]
async fn a_wait_sees_decisions_paused_queues_and_ends_of_any_conversation() {
    let world = World::new().await;
    let mut p = pair(&world).await;
    let (waited, ()) =
        tokio::join!(world.sessions.wait(Some(p.caller), wait(&[p.child], None)), async {
            settle().await;
            p.worker.emit(question("q1")).await;
        });
    let waited = waited.unwrap();
    assert!(matches!(&waited.happened[0].what, Happening::Decision(ask) if &*ask.id == "q1"));
    settle().await;
    assert!(p.boss.calls.try_recv().is_err(), "the call told of it");

    // Someone without delegates can watch too.
    let queue = Message { mode: Mode::Queue, ..message("r3", "later") };
    world.sessions.message(p.caller, Address::Session(p.child), queue).await.unwrap();
    p.worker.emit(Event::Withdrawn { id: "q1".into() }).await;
    p.worker.fails("Overloaded").await;
    let now = world.idle(p.child).await;
    assert!(now.paused);
    let paused = world.sessions.wait(None, wait(&[p.child], None)).await.unwrap();
    assert!(matches!(paused.happened[0].what, Happening::Paused));
    let (gone, archived) =
        tokio::join!(world.sessions.wait(None, wait(&[p.child], Some(paused.cursor))), async {
            settle().await;
            world.sessions.archive(p.child, Consent::default(), ArchivedBy::Person).await
        });
    archived.unwrap();
    assert!(matches!(gone.unwrap().happened[0].what, Happening::Gone));
    let me = world.sessions.wait(Some(p.caller), wait(&[p.caller], None)).await.unwrap_err();
    assert!(me.has_code("self-target"));
}

#[tokio::test(start_paused = true)]
async fn messages_find_the_delegator_and_ask_for_nothing_back() {
    let world = World::new().await;
    let mut p = pair(&world).await;
    let ask = message("q", "Which framework?");
    let receipt = world.sessions.message(p.child, Address::Delegator, ask.clone()).await.unwrap();
    let heard = p.boss.takes_steer().await;
    let envelope = Envelope::decode(&heard.text);
    assert_eq!(envelope.from.as_ref().unwrap().session, p.child);
    assert_eq!(envelope.from.unwrap().purpose, Purpose::Message);
    p.boss.shows(&heard).await;
    let done = world.sessions.delivered(p.caller, &receipt.id, Duration::from_secs(5)).await;
    assert_eq!(done.unwrap().unwrap().state, PromptState::Accepted);
    let again = world.sessions.message(p.child, Address::Delegator, ask).await.unwrap();
    assert_eq!((again.id, again.state), (receipt.id, PromptState::Accepted));
    let top = world.sessions.message(p.caller, Address::Delegator, message("x", "?")).await;
    assert!(top.unwrap_err().has_code("no-delegator"));
    let own = world.sessions.assign(p.child, p.caller, message("y", "Do my work")).await;
    assert!(own.unwrap_err().has_code("not-your-delegate"), "work cannot go in a circle");
    // An answer is a message too. It starts no assignment.
    world
        .sessions
        .message(p.caller, Address::Session(p.child), message("a", "vitest"))
        .await
        .unwrap();
    let answer = p.worker.takes_steer().await;
    p.worker.shows(&answer).await;
    assert_eq!(world.sessions.assignments(p.child, None).await.unwrap().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn cancelling_reaches_everything_below_and_tells_nobody() {
    let world = World::new().await;
    let mut p = pair(&world).await;
    let deeper = world.sessions.delegate(p.child, brief("d", "A part of it")).await.unwrap();
    let mut third = world.fake.next().await;
    let prompt = third.takes().await;
    third.starts(&prompt).await;
    let grandchild = deeper.assignment.child;
    assert_eq!(world.sessions.row(grandchild).await.unwrap().parent, Some(p.caller), "two levels");
    let queue = Message { mode: Mode::Queue, ..message("r2", "later") };
    world.sessions.assign(p.caller, p.child, queue).await.unwrap();
    let stop = async |talk: &mut Talk| {
        let Call::Interrupt(reply) = talk.next().await else { panic!() };
        reply.send(Ok(())).unwrap();
        talk.emit(Event::TurnEnded { outcome: Ended::Interrupted }).await;
    };
    let (cancelled, (), ()) = tokio::join!(
        world.sessions.cancel(p.caller, p.child),
        stop(&mut p.worker),
        stop(&mut third)
    );
    assert_eq!(cancelled.unwrap(), 2);
    pass(Duration::from_secs(5)).await;
    assert!(p.boss.calls.try_recv().is_err() && p.worker.calls.try_recv().is_err());
    assert!(world.sessions.snapshot(p.child).await.unwrap().queue.is_empty());
    let all = world.sessions.assignments(p.child, None).await.unwrap();
    assert!(all.iter().all(|a| a.outcome == Some(Outcome::Cancelled) && a.reported_at.is_some()));
    // It can be given something else right away.
    world.sessions.assign(p.caller, p.child, message("r3", "This instead")).await.unwrap();
    assert_eq!(Envelope::decode(&p.worker.takes().await.text).text, "This instead");
}

#[tokio::test(start_paused = true)]
async fn an_archived_delegate_is_reported_and_an_archived_caller_hears_nothing() {
    let world = World::new().await;
    let mut p = pair(&world).await;
    let stop = Consent { stop: true, ..Consent::default() };
    world.sessions.archive(p.child, stop.clone(), ArchivedBy::Person).await.unwrap();
    let told = p.boss.takes_steer().await;
    assert_eq!(news(&told.text)[0].outcome, Outcome::Cancelled);

    let next = world.sessions.delegate(p.caller, brief("r2", "Again")).await.unwrap();
    let mut worker = world.fake.next().await;
    world.sessions.archive(p.caller, stop, ArchivedBy::Person).await.unwrap();
    worker.turn("Finished.").await;
    world.idle(next.assignment.child).await;
    pass(Duration::from_secs(5)).await;
    assert_eq!(world.sessions.row(p.caller).await.unwrap().status, Status::Archived);
    assert_eq!(world.fake.starts.lock().len(), 3);
}

#[tokio::test(start_paused = true)]
async fn news_that_cannot_be_delivered_stays_owed_without_a_loop() {
    let world = World::new().await;
    let mut p = pair(&world).await;
    let body = harness::Body::Error { text: "something saved".into() };
    let item = harness::Item { id: "saved".into(), at: Millis(0), body };
    world.fake.save(&p.boss.native_id, &[item.into()]);
    p.boss.ends().await;
    world.idle(p.caller).await;
    pass(world.limits.idle).await;
    assert!(!p.boss.is_alive());
    world.fake.refuse.lock().push_back(Some(base::Error::unavailable("Signed out.")));
    p.worker.says("Finished.").await;
    p.worker.ends().await;
    for _ in 0..50 {
        settle().await;
        if world.fake.starts.lock().len() == 3 {
            break;
        }
    }
    pass(Duration::from_secs(600)).await;
    let starts = world.fake.starts.lock().len();
    assert_eq!(starts, 3, "one attempt");
    assert!(world.sessions.assignments(p.child, None).await.unwrap()[0].reported_at.is_none());
    assert!(world.sessions.snapshot(p.caller).await.unwrap().undelivered.is_empty());
    world.send(p.caller, "I signed in again").await;
    let mut boss = world.fake.next().await;
    let prompt = boss.takes().await;
    boss.starts(&prompt).await;
    boss.ends().await;
    assert_eq!(news(&boss.takes().await.text)[0].reply, "Finished.");
}

#[tokio::test(start_paused = true)]
async fn delegation_has_a_depth_and_needs_an_approved_plan() {
    let world = World::new().await;
    let mut caller = world.session().await;
    for n in 0..4 {
        let work = brief(&format!("r{n}"), "Do a part of it");
        caller = world.sessions.delegate(caller, work).await.unwrap().assignment.child;
    }
    let deep = world.sessions.delegate(caller, brief("r", "And you too")).await.unwrap_err();
    assert!(deep.has_code("too-deep"));
    let id = world.session().await;
    let plan = harness::Settings { plan: Some(true), ..Default::default() };
    world.sessions.configure(id, plan, None).await.unwrap();
    let planning = world.sessions.delegate(id, brief("r", "Start already")).await.unwrap_err();
    assert!(planning.has_code("plan-mode"));
}
