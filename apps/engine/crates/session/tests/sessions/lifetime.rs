//! When agents run, when they do not, and what stays when they are gone.

use crate::{
    fake::Talk,
    world::{OTHER_TASK, TASK, World, pass, settle},
};
use base::{Millis, SessionId, TaskResource, Topic};
use harness::{Body, Event, Item, Notice, NoticeKind, Tone, Work, WorkKind, WorkStatus};
use session::{AgentState, CompletionKind, Draft, Limits, Mode, New, PromptState, Read, Status};
use std::{sync::Arc, time::Duration};

async fn used(world: &World) -> (SessionId, Talk) {
    let id = world.session().await;
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    agent.turn("Done").await;
    world.idle(id).await;
    (id, agent)
}

fn work(kind: WorkKind) -> Work {
    Work {
        id: "w".into(),
        kind,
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
    }
}

#[tokio::test(start_paused = true)]
async fn an_idle_agent_is_closed_and_comes_back_with_the_next_prompt() {
    let world = World::new().await;
    let (id, mut agent) = used(&world).await;
    // Background work keeps it, however long it takes.
    agent.emit(Event::Work(vec![work(WorkKind::Task)])).await;
    settle().await;
    pass(world.limits.idle * 3).await;
    assert!(agent.is_alive());
    agent.emit(Event::Work(vec![])).await;
    pass(world.limits.idle - Duration::from_secs(1)).await;
    assert!(agent.is_alive());
    pass(Duration::from_secs(1)).await;
    assert!(agent.closed.try_recv().is_ok(), "it was asked to save, not killed");
    settle().await;
    assert!(!agent.is_alive());

    world.send(id, "More").await;
    let mut next = world.fake.next().await;
    assert_eq!(next.launch.saved.as_ref().unwrap().native_id, agent.native_id);
    next.turn("ok").await;
}

#[tokio::test(start_paused = true)]
async fn a_prompt_that_meets_a_closing_agent_waits_for_a_new_one() {
    let world = World::new().await;
    world.fake.stubborn.store(true, std::sync::atomic::Ordering::SeqCst);
    let (id, agent) = used(&world).await;
    world.fake.stubborn.store(false, std::sync::atomic::Ordering::SeqCst);
    pass(world.limits.idle).await;
    let now = world.sessions.snapshot(id).await.unwrap();
    assert_eq!(now.agent, AgentState::Closing);
    let receipt = world.send(id, "More").await;
    settle().await;
    assert_eq!(world.fake.starts.lock().len(), 1, "never two processes on one history");
    pass(world.limits.close).await;
    assert!(!agent.is_alive(), "it did not exit in time");
    let mut next = world.fake.next().await;
    assert_eq!(next.turn("ok").await.id, receipt.id);
}

#[tokio::test(start_paused = true)]
async fn only_a_few_idle_agents_stay_warm() {
    let world = World::with(Limits { warm: 2, ..Limits::default() }, None).await;
    let (_, first) = used(&world).await;
    let (_, second) = used(&world).await;
    let (third_id, third) = used(&world).await;
    settle().await;
    assert!(!first.is_alive(), "the one idle for longest goes");
    assert!(second.is_alive() && third.is_alive());
    // Prewarming never costs another agent its place.
    let new = world.session().await;
    world.sessions.prewarm(new).await.unwrap();
    settle().await;
    assert_eq!(world.fake.starts.lock().len(), 3);
    world
        .sessions
        .archive(third_id, Default::default(), session::ArchivedBy::Person)
        .await
        .unwrap();
    world.sessions.prewarm(new).await.unwrap();
    settle().await;
    assert_eq!(world.fake.starts.lock().len(), 4);
}

#[tokio::test(start_paused = true)]
async fn opening_an_old_conversation_starts_nothing() {
    let world = World::new().await;
    let (id, agent) = used(&world).await;
    world.fake.save(&agent.native_id, &tail_of(&world, id).await);
    world
        .store
        .write(|db| Ok(db.execute("UPDATE session SET completed_at = 1000", [])?))
        .await
        .unwrap();
    pass(world.limits.idle).await;
    assert!(!agent.is_alive());
    world.sessions.prewarm(id).await.unwrap();
    settle().await;
    assert_eq!(world.fake.starts.lock().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn an_idle_engine_has_nothing_that_could_wake() {
    let world = World::new().await;
    settle().await;
    let quiet = tokio::runtime::Handle::current().metrics().num_alive_tasks();
    let (id, agent) = used(&world).await;
    world.fake.save(&agent.native_id, &tail_of(&world, id).await);
    pass(world.limits.idle).await;
    settle().await;
    let alive = tokio::runtime::Handle::current().metrics().num_alive_tasks();
    assert_eq!(alive, quiet, "no actor, timer or watcher is left");
    let (revision, mut feed) = (world.bus.revision(), world.bus.subscribe());
    pass(Duration::from_secs(24 * 3600)).await;
    assert_eq!(world.bus.revision(), revision);
    assert!(tokio::time::timeout(Duration::ZERO, feed.next()).await.is_err());
    assert_eq!(world.fake.starts.lock().len(), 1);
}

async fn tail_of(world: &World, id: SessionId) -> Vec<Arc<Item>> {
    let live = world.sessions.watch(id).await.unwrap();
    match live.read(None).0 {
        Read::Tail(entries) => entries.into_iter().map(|entry| entry.item).collect(),
        Read::Changes(_) => unreachable!(),
    }
}

#[tokio::test(start_paused = true)]
async fn what_the_agent_never_saved_stays_readable() {
    let world = World::new().await;
    let (id, mut agent) = used(&world).await;
    let notice = Notice {
        kind: NoticeKind::Retry,
        tone: Tone::Warning,
        title: "Retried after an overload".into(),
        detail: String::new(),
        inbound: None,
    };
    let notice = agent.item(Body::Notice(notice)).await;
    settle().await;
    let items = tail_of(&world, id).await;
    world.fake.save(&agent.native_id, &items[..items.len() - 1]);
    let reads = world.fake.reads.load(std::sync::atomic::Ordering::SeqCst);
    pass(world.limits.idle).await;
    world.until(id, |now| now.agent == AgentState::Off).await;
    settle().await;
    let left = tail_of(&world, id).await;
    assert_eq!(left.iter().map(|item| &item.id).collect::<Vec<_>>(), [&notice]);
    assert_eq!(world.fake.reads.load(std::sync::atomic::Ordering::SeqCst), reads + 1);
}

#[tokio::test(start_paused = true)]
async fn a_long_unwatched_turn_hands_over_what_is_saved() {
    let world = World::with(Limits { tail: 100_000, ..Limits::default() }, None).await;
    let id = world.session().await;
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    let prompt = agent.takes().await;
    agent.starts(&prompt).await;
    for n in 0..30 {
        let result = harness::ToolResult {
            call_id: format!("c{n}").into(),
            text: "x".repeat(10_000),
            failed: false,
            images: vec![],
            execution: None,
            detail: None,
        };
        let id = agent.item(Body::Result(result.clone())).await;
        let item = Item { id, at: Millis(0), body: Body::Result(result) };
        world.fake.save(&agent.native_id, &[Arc::new(item)]);
        pass(world.limits.publish).await;
    }
    let left = tail_of(&world, id).await.len();
    assert!(left < 25, "{left} of 31 are still held");
}

#[tokio::test(start_paused = true)]
async fn closing_a_task_ends_its_agents_and_refuses_work() {
    let world = World::new().await;
    let (idle, idle_agent) = used(&world).await;
    let busy = world.session().await;
    world.send(busy, "Go").await;
    let mut busy_agent = world.fake.next().await;
    let prompt = busy_agent.takes().await;
    busy_agent.starts(&prompt).await;
    let queued = Draft { mode: Mode::Queue, ..Draft::text("later") };
    world.sessions.send(busy, queued).await.unwrap();
    let elsewhere =
        New { task: OTHER_TASK, name: None, harness: None, selection: None, parent: None };
    let elsewhere = world.create(elsewhere).await.id;
    world.send(elsewhere, "Go").await;
    let other_agent = world.fake.next().await;
    settle().await;
    assert_eq!(world.sessions.running(TASK), 1, "idle agents are not counted");

    world.sessions.stop(TASK).await.unwrap();
    assert!(!idle_agent.is_alive() && !busy_agent.is_alive() && other_agent.is_alive());
    assert_eq!(world.sessions.running(TASK), 0);
    let refused = world.sessions.send(idle, Draft::text("x")).await.unwrap_err();
    assert!(refused.has_code("task-closing"));
    let now = world.sessions.snapshot(busy).await.unwrap();
    assert_eq!(now.completion.unwrap().kind, CompletionKind::Interrupted);
    assert!(now.paused && now.queue.len() == 1);

    world.sessions.resume(busy).await.unwrap_err();
    TaskResource::resume(&world.sessions, TASK);
    world.sessions.resume(busy).await.unwrap();
    assert_eq!(world.fake.next().await.turn("ok").await.text, "later");
}

#[tokio::test(start_paused = true)]
async fn shutting_down_lets_agents_save_and_ends_the_rest() {
    let world = World::new().await;
    let (_, mut good) = used(&world).await;
    world.fake.stubborn.store(true, std::sync::atomic::Ordering::SeqCst);
    let id = world.session().await;
    world.send(id, "Go").await;
    let mut bad = world.fake.next().await;
    let prompt = bad.takes().await;
    bad.starts(&prompt).await;
    world.until(id, |now| now.turn.item.is_some()).await;
    let (closed, ()) = tokio::join!(world.sessions.close(Duration::from_secs(20)), async {
        settle().await;
        assert!(good.closed.try_recv().is_ok());
        pass(world.limits.close).await;
        pass(Duration::from_secs(2)).await;
    });
    assert!(closed && !good.is_alive() && !bad.is_alive());
    assert!(world.sessions.send(id, Draft::text("x")).await.is_err());
    let state = world
        .sql("SELECT completed_kind FROM session WHERE running_since IS NULL AND id = 2")
        .await;
    assert_eq!(state, "interrupted");
}

#[tokio::test(start_paused = true)]
async fn editing_a_prompt_rewrites_history_and_starts_over_from_there() {
    let world = World::new().await;
    let (id, agent) = used(&world).await;
    world.fake.save(&agent.native_id, &tail_of(&world, id).await);
    let mut live = world.sessions.watch(id).await.unwrap();
    let (_, before) = live.read(None);
    let mut feed = world.bus.subscribe();
    let first = tail_of(&world, id).await[0].id.clone();
    let gone = world.sessions.edit(id, "nothing".into(), Draft::text("Go again")).await;
    assert_eq!(gone.unwrap_err().kind(), base::Kind::NotFound);
    let draft = Draft::text("Go more carefully");
    let receipt = world.sessions.edit(id, first.clone(), draft.clone()).await.unwrap();
    assert_eq!(world.sessions.edit(id, first, draft).await.unwrap().id, receipt.id);
    assert!(feed.wait(|topic| topic == Topic::History(id)).await.is_some());
    assert!(matches!(live.read(Some(before)).0, Read::Tail(_)));
    let mut next = world.fake.next().await;
    let native = next.launch.saved.clone().unwrap().native_id;
    assert_ne!(native, agent.native_id);
    assert!(world.fake.files.lock()[&native].is_empty(), "cut before the first prompt");
    assert_eq!(next.turn("ok").await.text, "Go more carefully");
    crate::world::until(&mut live, |now| now.completion.is_some()).await;
}

#[tokio::test(start_paused = true)]
async fn tokens_belong_to_one_running_agent() {
    let world = World::new().await;
    let (id, agent) = used(&world).await;
    let token = agent.launch.mcp.clone().unwrap().token;
    assert_eq!(world.sessions.authenticate(&token).await.unwrap(), Some(id));
    assert_eq!(world.sessions.authenticate("guess").await.unwrap(), None);
    world.sessions.archive(id, Default::default(), session::ArchivedBy::Person).await.unwrap();
    assert_eq!(world.sessions.authenticate(&token).await.unwrap(), None);
}

#[tokio::test(start_paused = true)]
async fn abandoning_a_start_revokes_its_token_and_its_timeout() {
    let world = World::new().await;
    let id = world.session().await;
    world.fake.refuse.lock().push_back(None);
    world.sessions.prewarm(id).await.unwrap();
    settle().await;
    let token = world.fake.starts.lock()[0].mcp.clone().unwrap().token;
    assert_eq!(world.sessions.authenticate(&token).await.unwrap(), Some(id));
    world.sessions.choose_harness(id, "other", None).await.unwrap();
    assert_eq!(world.sessions.authenticate(&token).await.unwrap(), None);
    world.send(id, "Go").await;
    let mut next = world.other.next().await;
    next.turn("Ready").await;
    world.idle(id).await;
    pass(world.limits.start).await;
    assert!(next.is_alive());
    assert_eq!(world.sessions.snapshot(id).await.unwrap().agent, AgentState::Ready);
}

#[tokio::test(start_paused = true)]
async fn archiving_races_a_prompt_without_losing_either() {
    let world = World::new().await;
    let (id, mut agent) = used(&world).await;
    let (sent, archived) = tokio::join!(
        world.sessions.send(id, Draft::text("one more")),
        world.sessions.archive(id, Default::default(), session::ArchivedBy::Person)
    );
    match (sent, archived) {
        // The prompt came first, so archiving needs consent.
        (Ok(receipt), Err(refused)) => {
            assert!(refused.has_code("confirm-stop"));
            assert_eq!(agent.turn("ok").await.id, receipt.id);
        }
        // Archiving came first, so the prompt was refused.
        (Err(refused), Ok(())) => {
            assert!(refused.has_code("session-closing") || refused.has_code("archived"));
        }
        both => panic!("{both:?}"),
    }
}

#[tokio::test(start_paused = true)]
async fn archiving_a_running_conversation_needs_consent_and_keeps_its_queue() {
    let world = World::new().await;
    let id = world.session().await;
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    let prompt = agent.takes().await;
    agent.starts(&prompt).await;
    let later = Draft { mode: Mode::Queue, ..Draft::text("later") };
    let later = world.sessions.send(id, later).await.unwrap();
    let person = session::ArchivedBy::Person;
    let refused = world.sessions.archive(id, Default::default(), person).await.unwrap_err();
    assert!(refused.has_code("confirm-stop"));
    assert!(agent.is_alive());
    let consent = session::Consent { stop: true, ..Default::default() };
    world.sessions.archive(id, consent.clone(), person).await.unwrap();
    assert!(!agent.is_alive());
    world.sessions.archive(id, consent, person).await.unwrap();
    assert_eq!(world.sessions.row(id).await.unwrap().status, Status::Archived);
    let refused = world.sessions.send(id, Draft::text("x")).await.unwrap_err();
    assert!(refused.has_code("archived"));

    world.sessions.restore(id).await.unwrap();
    let row = world.sessions.row(id).await.unwrap();
    assert_eq!(row.status, Status::Queued);
    assert_eq!(
        world.sessions.receipt(&later.id).await.unwrap().unwrap().state,
        PromptState::Queued
    );
    world.sessions.resume(id).await.unwrap();
    assert_eq!(world.fake.next().await.turn("ok").await.text, "later");
}

#[tokio::test(start_paused = true)]
async fn an_outdated_agent_finishes_its_turn_and_the_next_prompt_is_for_a_new_one() {
    let world = World::new().await;
    let (id, mut agent) = used(&world).await;
    world.send(id, "Look").await;
    let look = agent.takes().await;
    agent.starts(&look).await;
    let gone = tokio::spawn(world.sessions.renew(id).await.unwrap());
    // Twice is the same as once.
    drop(world.sessions.renew(id).await.unwrap());
    let later = Draft { mode: Mode::Queue, ..Draft::text("And then") };
    let later = world.sessions.send(id, later).await.unwrap();
    settle().await;
    assert!(agent.is_alive() && !gone.is_finished(), "nothing is cut off");

    agent.ends().await;
    let mut next = world.fake.next().await;
    assert!(agent.closed.try_recv().is_ok(), "it was asked to save, not killed");
    gone.await.unwrap();
    assert_eq!(next.launch.saved.as_ref().unwrap().native_id, agent.native_id);
    assert_eq!(next.turn("ok").await.id, later.id);
    let now = world.idle(id).await;
    assert!(!now.paused && now.undelivered.is_empty() && now.queue.is_empty());
    // It is done with that, and stays.
    world.send(id, "More").await;
    next.turn("ok").await;
    assert_eq!(world.fake.starts.lock().len(), 2);
}

#[tokio::test(start_paused = true)]
async fn what_is_sent_while_an_agent_starts_again_waits_for_the_new_one() {
    let world = World::new().await;
    world.fake.stubborn.store(true, std::sync::atomic::Ordering::SeqCst);
    let (id, agent) = used(&world).await;
    world.fake.stubborn.store(false, std::sync::atomic::Ordering::SeqCst);
    let gone = tokio::spawn(world.sessions.renew(id).await.unwrap());
    let first = world.send(id, "One").await;
    settle().await;
    assert_eq!(world.sessions.snapshot(id).await.unwrap().agent, AgentState::Closing);
    let second = Draft { mode: Mode::Queue, ..Draft::text("Two") };
    let second = world.sessions.send(id, second).await.unwrap();
    assert_eq!((world.state(&first).await, world.state(&second).await), ("queued", "queued"));
    assert_eq!(world.fake.starts.lock().len(), 1);
    pass(world.limits.close).await;
    gone.await.unwrap();
    assert!(!agent.is_alive());
    let mut next = world.fake.next().await;
    assert_eq!(next.turn("ok").await.id, first.id);
    assert_eq!(next.turn("ok").await.id, second.id);
    assert_eq!(world.fake.starts.lock().len(), 2);
}

#[tokio::test(start_paused = true)]
async fn background_work_ends_before_an_agent_starts_again() {
    let world = World::new().await;
    let (id, agent) = used(&world).await;
    agent.emit(Event::Work(vec![work(WorkKind::Task)])).await;
    settle().await;
    let gone = tokio::spawn(world.sessions.renew(id).await.unwrap());
    settle().await;
    assert!(agent.is_alive() && !gone.is_finished());
    agent.emit(Event::Work(vec![])).await;
    gone.await.unwrap();
    assert!(!agent.is_alive());
    // Nobody asked for anything, so nothing starts.
    assert_eq!(world.fake.starts.lock().len(), 1);

    // There is nothing to wait for without an agent, or with one that only just starts.
    world.sessions.renew(id).await.unwrap().await;
    world.fake.refuse.lock().push_back(None);
    world.sessions.prewarm(id).await.unwrap();
    settle().await;
    world.sessions.renew(id).await.unwrap().await;
    assert_eq!(world.sessions.snapshot(id).await.unwrap().agent, AgentState::Off);
    world.send(id, "More").await;
    world.fake.next().await.turn("ok").await;
    assert_eq!(world.fake.starts.lock().len(), 3);
}

#[tokio::test(start_paused = true)]
async fn putting_a_conversation_away_ends_the_wait_for_a_new_agent() {
    let world = World::new().await;
    let (id, mut agent) = used(&world).await;
    world.send(id, "Look").await;
    let look = agent.takes().await;
    agent.starts(&look).await;
    let gone = world.sessions.renew(id).await.unwrap();
    let consent = session::Consent { stop: true, ..session::Consent::default() };
    world.sessions.archive(id, consent, session::ArchivedBy::Person).await.unwrap();
    gone.await;
    assert_eq!(world.fake.starts.lock().len(), 1);
}
