//! Turns: stopping, decisions, failure, and what readers see meanwhile.

use crate::{
    fake::{Call, Fake, Talk},
    world::{World, pass, settle, until},
};
use base::{Error, Millis, SessionId, Topic};
use harness::{
    Ask, AskKind, Body, Decision, Event, Later, Outcome, Question, SendError, UNRESTRICTED, Work,
    WorkKind, WorkStatus,
};
use parking_lot::Mutex;
use session::{
    AgentState, By, Change, CompletionKind, Draft, Limits, Mode, Phase, PromptState, Read,
    SettingsChange, TurnEnd, TurnObserver, TurnRef,
};
use std::{sync::Arc, time::Duration};

fn queued(text: &str) -> Draft {
    Draft { mode: Mode::Queue, ..Draft::text(text) }
}

fn permission(id: &str) -> Ask {
    Ask {
        id: id.into(),
        at: Millis::now(),
        kind: AskKind::Permission {
            title: "Run a command".into(),
            description: "rm -r build".into(),
            input: harness::Json::default(),
            can_always: false,
        },
        call_id: None,
        agent_id: None,
    }
}

/// A conversation with a turn running.
async fn running(world: &World) -> (SessionId, Talk) {
    let id = world.session().await;
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    let prompt = agent.takes().await;
    agent.starts(&prompt).await;
    world.until(id, |now| now.turn.phase == Phase::Running).await;
    (id, agent)
}

#[tokio::test(start_paused = true)]
async fn a_stop_holds_the_queue_but_not_what_is_sent_next() {
    let world = World::new().await;
    let (id, mut agent) = running(&world).await;
    world.sessions.send(id, queued("later")).await.unwrap();
    let stop = world.sessions.interrupt(id, By::Person);
    let agent = async {
        let Call::Interrupt(reply) = agent.next().await else { panic!() };
        reply.send(Ok(())).unwrap();
        settle().await;
        let now = world.sessions.snapshot(id).await.unwrap();
        assert!(now.turn.stopping && now.turn.phase == Phase::Running, "asked is not done");
        agent.emit(Event::TurnEnded { outcome: Outcome::Interrupted }).await;
        agent
    };
    let (stopped, mut agent) = tokio::join!(stop, agent);
    stopped.unwrap();
    let now = world.idle(id).await;
    assert!(now.paused && now.queue.len() == 1);
    let completion = now.completion.unwrap();
    assert!(completion.seen && completion.kind == CompletionKind::Interrupted);

    // A person who goes on typing is not held up by what they put on hold.
    world.send(id, "do this instead").await;
    assert_eq!(agent.turn("ok").await.text, "do this instead");
    let now = world.idle(id).await;
    assert!(now.paused && now.queue.len() == 1);
    world.sessions.resume(id).await.unwrap();
    assert_eq!(agent.turn("ok").await.text, "later");
}

#[tokio::test(start_paused = true)]
async fn a_stop_that_races_completion_still_stops_what_comes_next() {
    let world = World::new().await;
    let (id, mut agent) = running(&world).await;
    world.sessions.send(id, queued("later")).await.unwrap();
    let (stopped, ()) = tokio::join!(world.sessions.interrupt(id, By::Person), async {
        let Call::Interrupt(reply) = agent.next().await else { panic!() };
        agent.ends().await;
        settle().await;
        reply.send(Err(Error::conflict("Nothing is running."))).ok();
    });
    stopped.unwrap();
    let now = world.idle(id).await;
    assert_eq!(now.completion.unwrap().kind, CompletionKind::Done);
    assert!(now.paused && now.queue.len() == 1);
    world.sessions.interrupt(id, By::Person).await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_late_interrupt_refusal_cannot_cancel_the_next_stop() {
    let world = World::new().await;
    let (id, mut agent) = running(&world).await;
    let (first, late) = tokio::join!(world.sessions.interrupt(id, By::Person), async {
        let Call::Interrupt(reply) = agent.next().await else { panic!() };
        agent.ends().await;
        reply
    });
    first.unwrap();
    world.send(id, "Again").await;
    let prompt = agent.takes().await;
    agent.starts(&prompt).await;
    world.until(id, |now| now.turn.phase == Phase::Running).await;
    let (second, ()) = tokio::join!(world.sessions.interrupt(id, By::Person), async {
        let Call::Interrupt(reply) = agent.next().await else { panic!() };
        let _ = late.send(Err(Error::conflict("Previous turn already ended.")));
        settle().await;
        reply.send(Ok(())).unwrap();
        agent.emit(Event::TurnEnded { outcome: Outcome::Interrupted }).await;
    });
    second.unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_stop_before_the_agent_is_up_takes_the_prompt_back() {
    let world = World::new().await;
    let id = world.session().await;
    world.fake.refuse.lock().push_back(None);
    let receipt = world.send(id, "Oops").await;
    world.until(id, |now| now.agent == AgentState::Starting).await;
    world.sessions.interrupt(id, By::Person).await.unwrap();
    let now = world.sessions.snapshot(id).await.unwrap();
    assert_eq!((now.turn.phase, now.queue.len(), now.paused), (Phase::Idle, 1, true));
    world.sessions.discard(id, &receipt.id).await.unwrap();
    assert_eq!(world.state(&receipt).await, "cancelled");
}

#[tokio::test(start_paused = true)]
async fn an_agent_that_ignores_a_stop_can_be_ended() {
    let world = World::new().await;
    let (id, mut agent) = running(&world).await;
    let (late, ()) = tokio::join!(world.sessions.interrupt(id, By::Person), async {
        let Call::Interrupt(reply) = agent.next().await else { panic!() };
        reply.send(Ok(())).unwrap();
        pass(world.limits.interrupt).await;
    });
    assert!(late.unwrap_err().has_code("still-stopping"));
    let now = world.sessions.snapshot(id).await.unwrap();
    assert!(now.turn.phase == Phase::Running && now.turn.stopping, "it says what is true");
    world.sessions.interrupt(id, By::Person).await.unwrap();
    assert!(!agent.is_alive());
    let now = world.idle(id).await;
    assert_eq!(now.completion.unwrap().kind, CompletionKind::Interrupted);
    // The conversation goes on with a new process.
    world.send(id, "again").await;
    let mut next = world.fake.next().await;
    assert_eq!(next.launch.saved.as_ref().unwrap().native_id, agent.native_id);
    next.turn("ok").await;
}

#[tokio::test(start_paused = true)]
async fn whoever_comes_later_learns_why_a_turn_failed() {
    let world = World::new().await;
    let (id, agent) = running(&world).await;
    let message = "The limit of this plan is reached.";
    agent.fails(message).await;
    world.idle(id).await;
    let world = world.crash().await;
    let mut chat = world.sessions.watch(id).await.unwrap();
    let now = until(&mut chat, |now| now.completion.is_some()).await;
    assert_eq!(now.error.as_deref(), Some(message));
    world.send(id, "Again").await;
    until(&mut chat, |now| now.error.is_none()).await;
}

#[tokio::test(start_paused = true)]
async fn an_agent_that_dies_fails_the_turn_and_keeps_the_queue() {
    let world = World::new().await;
    let (id, mut agent) = running(&world).await;
    world.sessions.send(id, queued("later")).await.unwrap();
    let steer = world.send(id, "note").await;
    let Call::Steer(_, _never_answered) = agent.next().await else { panic!() };
    agent.emit(Event::Asked(permission("p1"))).await;
    agent.dies("Fake ran out of memory.").await;
    drop(agent);
    pass(Duration::from_secs(1)).await;
    let now = world.idle(id).await;
    assert_eq!(now.error.as_deref(), Some("Fake ran out of memory."));
    assert_eq!(now.completion.unwrap().kind, CompletionKind::Failed);
    assert_eq!((now.agent, now.asks.len()), (AgentState::Off, 0));
    assert!(now.paused && now.queue.len() == 1);
    assert_eq!(world.state(&steer).await, "unconfirmed");
    world.sessions.resume(id).await.unwrap();
    let mut next = world.fake.next().await;
    assert_eq!(next.turn("ok").await.text, "later");
}

#[tokio::test(start_paused = true)]
async fn an_agent_that_keeps_dying_before_the_prompt_is_not_started_forever() {
    let watcher = Arc::new(Watcher { slow: true, ..Watcher::default() });
    let world = World::with(Limits::default(), Some(watcher)).await;
    let id = world.session().await;
    let receipt = world.send(id, "Go").await;
    for _ in 0..2 {
        // Before the observer is done, so before the prompt was handed over.
        world.fake.next().await.dies("Fake cannot read its settings.").await;
    }
    let now = world.until(id, |now| !now.undelivered.is_empty()).await;
    assert_eq!(now.undelivered[0].state, PromptState::Failed);
    assert_eq!(&*now.undelivered[0].reason, "Fake cannot read its settings.");
    assert_eq!(world.fake.starts.lock().len(), 2);
    assert_eq!(world.state(&receipt).await, "failed");
}

#[tokio::test(start_paused = true)]
async fn clean_exits_before_handover_also_have_a_restart_limit() {
    let watcher = Arc::new(Watcher { slow: true, ..Watcher::default() });
    let world = World::with(Limits::default(), Some(watcher)).await;
    let id = world.session().await;
    let receipt = world.send(id, "Go").await;
    for _ in 0..2 {
        world.fake.next().await.emit(Event::Closed(Ok(()))).await;
    }
    settle().await;
    assert_eq!(world.state(&receipt).await, "failed");
    assert_eq!(world.fake.starts.lock().len(), 2);
}

#[tokio::test(start_paused = true)]
async fn full_auto_covers_pending_and_new_tool_requests_only_after_the_switch_succeeds() {
    for harness in ["codex", "claude"] {
        let world = World::with_harness(harness, Limits::default(), None).await;
        let (id, mut agent) = running(&world).await;
        assert_eq!(agent.launch.permission_mode.as_deref(), Some("auto"));
        let change = |mode: &str| SettingsChange {
            permission_mode: Some(mode.into()),
            ..Default::default()
        };
        agent.emit(Event::Settings(change("ask"))).await;
        agent.emit(Event::Asked(permission("pending"))).await;
        world.until(id, |now| now.asks.len() == 1).await;
        for accepted in [false, true] {
            let set = world.sessions.configure(id, change(UNRESTRICTED), None);
            let (changed, ()) = tokio::join!(set, async {
                let Call::Mode(mode, reply) = agent.next().await else { panic!() };
                assert_eq!(mode, UNRESTRICTED);
                let now = world.sessions.snapshot(id).await.unwrap();
                assert_eq!(now.reported.permission_mode.as_deref(), Some("ask"));
                assert!(agent.calls.try_recv().is_err());
                if accepted {
                    reply.send(Ok(())).unwrap();
                } else {
                    reply.send(Err(Error::unavailable("Refused"))).unwrap();
                }
            });
            assert_eq!(changed.is_ok(), accepted);
            let now = world.sessions.snapshot(id).await.unwrap();
            let shown =
                now.reported.permission_mode.as_ref().or(now.settings.permission_mode.as_ref());
            assert_eq!(shown.unwrap(), if accepted { UNRESTRICTED } else { "ask" });
            assert_eq!(now.asks.is_empty(), accepted);
        }

        for request in ["pending", "new"] {
            if request == "new" {
                agent.emit(Event::Asked(permission(request))).await;
            }
            let Call::Decide(ask, decision, reply) = agent.next().await else { panic!() };
            assert_eq!(&*ask, request);
            assert_eq!(decision, Decision::Approve { always: false });
            assert!(world.sessions.snapshot(id).await.unwrap().asks.is_empty());
            reply.send(Ok(())).unwrap();
        }

        for (name, kind) in [
            ("plan", AskKind::Plan { text: "Proceed?".into() }),
            (
                "form",
                AskKind::Confirm {
                    title: "OK?".into(),
                    source: "tool".into(),
                    description: String::new(),
                },
            ),
            (
                "question",
                AskKind::Questions { message: "Which?".into(), questions: vec![], blocking: true },
            ),
            ("link", AskKind::Link { message: "Open?".into(), url: "https://example.com".into() }),
        ] {
            agent.emit(Event::Asked(Ask { kind, ..permission(name) })).await;
        }
        world.until(id, |now| now.asks.len() == 4).await;
        agent
            .emit(Event::Settings(SettingsChange { plan: Some(true), ..Default::default() }))
            .await;
        agent.emit(Event::Asked(permission("planning"))).await;
        world.until(id, |now| now.asks.len() == 5).await;
        assert!(agent.calls.try_recv().is_err());
    }
}

#[tokio::test(start_paused = true)]
async fn a_queued_revocation_prevents_an_approval_during_a_mode_switch() {
    let world = World::with_harness("codex", Limits::default(), None).await;
    let (id, mut agent) = running(&world).await;
    agent.emit(Event::Asked(permission("pending"))).await;
    world.until(id, |now| now.asks.len() == 1).await;
    let mode = |value: &str| {
        let change = SettingsChange { permission_mode: Some(value.into()), ..Default::default() };
        world.sessions.configure(id, change, None)
    };
    let (grant, ()) = tokio::join!(mode(UNRESTRICTED), async {
        let Call::Mode(_, reply) = agent.next().await else { panic!() };
        let (again, revoked, ()) = tokio::join!(biased; mode(UNRESTRICTED), mode("auto"), async {
            settle().await;
            reply.send(Ok(())).unwrap();
            let Call::Mode(mode, reply) = agent.next().await else { panic!() };
            assert_eq!(mode, "auto");
            reply.send(Ok(())).unwrap();
        });
        again.unwrap();
        revoked.unwrap();
    });
    grant.unwrap();
    let now = world.sessions.snapshot(id).await.unwrap();
    assert_eq!(now.settings.permission_mode.as_deref(), Some("auto"));
    assert_eq!(now.asks.len(), 1);
    assert!(agent.calls.try_recv().is_err());
}

#[tokio::test(start_paused = true)]
async fn a_failed_automatic_approval_is_left_for_the_person_unless_withdrawn() {
    let world = World::with_harness("codex", Limits::default(), None).await;
    let id = world.session().await;
    let full = SettingsChange { permission_mode: Some(UNRESTRICTED.into()), ..Default::default() };
    world.sessions.configure(id, full, None).await.unwrap();
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    assert_eq!(agent.launch.permission_mode.as_deref(), Some(UNRESTRICTED));
    let prompt = agent.takes().await;
    agent.starts(&prompt).await;
    for name in ["withdrawn", "open"] {
        agent.emit(Event::Asked(permission(name))).await;
        let Call::Decide(ask, _, reply) = agent.next().await else { panic!() };
        assert_eq!(&*ask, name);
        agent.emit(Event::Asked(permission(name))).await;
        if name == "withdrawn" {
            agent.emit(Event::Withdrawn { id: ask }).await;
        }
        settle().await;
        assert!(agent.calls.try_recv().is_err());
        reply.send(Err(Error::unavailable("Cannot answer"))).unwrap();
    }
    let now = world.until(id, |now| !now.asks.is_empty()).await;
    assert_eq!(now.asks.len(), 1);
    assert_eq!(&*now.asks[0].id, "open");
    let (answer, ()) = tokio::join!(world.sessions.decide(id, "open", Decision::Decline), async {
        let Call::Decide(_, Decision::Decline, reply) = agent.next().await else { panic!() };
        reply.send(Ok(())).unwrap();
    });
    answer.unwrap();
}

#[tokio::test(start_paused = true)]
async fn decisions_are_answered_once_and_can_be_withdrawn_meanwhile() {
    let world = World::new().await;
    let (id, mut agent) = running(&world).await;
    let approve = Decision::Approve { always: false };
    for ask in ["p1", "p2"] {
        agent.emit(Event::Asked(permission(ask))).await;
    }
    world.until(id, |now| now.asks.len() == 2).await;
    let always = world.sessions.decide(id, "p1", Decision::Approve { always: true }).await;
    assert_eq!(always.unwrap_err().kind(), base::Kind::Invalid, "it was not offered");

    let (first, second, ()) = tokio::join!(
        world.sessions.decide(id, "p1", approve.clone()),
        async {
            settle().await;
            world.sessions.decide(id, "p1", approve.clone()).await
        },
        async {
            let Call::Decide(ask, _, reply) = agent.next().await else { panic!() };
            assert_eq!(&*ask, "p1");
            settle().await;
            settle().await;
            reply.send(Ok(())).unwrap();
        }
    );
    first.unwrap();
    assert!(second.unwrap_err().has_code("already-answering"));
    assert_eq!(world.sessions.snapshot(id).await.unwrap().asks.len(), 1);

    let (gone, ()) = tokio::join!(world.sessions.decide(id, "p2", approve.clone()), async {
        let Call::Decide(_, _, reply) = agent.next().await else { panic!() };
        agent.emit(Event::Withdrawn { id: "p2".into() }).await;
        settle().await;
        reply.send(Err(Error::conflict("Unknown request."))).unwrap();
    });
    assert!(gone.unwrap_err().has_code("decision-gone"));
    let now = world.sessions.snapshot(id).await.unwrap();
    assert!(now.asks.is_empty() && now.turn.phase == Phase::Running);
    assert!(world.sessions.decide(id, "p2", approve).await.unwrap_err().has_code("decision-gone"));
}

#[tokio::test(start_paused = true)]
async fn an_unanswered_decision_that_failed_can_be_tried_again() {
    let world = World::new().await;
    let (id, mut agent) = running(&world).await;
    let kind = AskKind::Questions {
        message: "Which one?".into(),
        questions: vec![Question {
            id: "q".into(),
            text: "Which?".into(),
            multiple: false,
            choices: vec![],
        }],
        blocking: true,
    };
    agent.emit(Event::Asked(Ask { kind, ..permission("q1") })).await;
    world.until(id, |now| !now.asks.is_empty()).await;
    let answer = |question: &str| {
        Decision::Answers(vec![harness::Answer {
            question: question.into(),
            values: vec!["a".into()],
        }])
    };
    assert!(world.sessions.decide(id, "q1", answer("other")).await.is_err());
    let (failed, ()) = tokio::join!(world.sessions.decide(id, "q1", answer("q")), async {
        let Call::Decide(_, _, reply) = agent.next().await else { panic!() };
        reply.send(Err(Error::unavailable("Busy."))).unwrap();
    });
    assert_eq!(failed.unwrap_err().message(), "Busy.");
    let (done, ()) = tokio::join!(world.sessions.decide(id, "q1", answer("q")), async {
        let Call::Decide(_, decision, reply) = agent.next().await else { panic!() };
        assert_eq!(decision, answer("q"));
        reply.send(Ok(())).unwrap();
    });
    done.unwrap();
}

#[tokio::test(start_paused = true)]
async fn streaming_is_announced_at_once_and_then_in_steps() {
    let world = World::new().await;
    let (id, mut agent) = running(&world).await;
    let mut live = world.sessions.watch(id).await.unwrap();
    let mut feed = world.bus.subscribe();
    pass(Duration::from_secs(1)).await;
    let (_, mut cursor) = live.read(None);
    live.snapshot().unwrap();
    while tokio::time::timeout(Duration::ZERO, feed.next()).await.is_ok() {}

    let item = agent.says("").await;
    settle().await;
    let first = live.snapshot().unwrap();
    let (Read::Changes(changes), next) = live.read(Some(cursor)) else { panic!() };
    assert_eq!(changes.len(), 1, "the first change does not wait");
    cursor = next;
    for word in ["a", "b", "c"] {
        agent.emit(Event::Append { id: item.clone(), text: word.into() }).await;
        settle().await;
    }
    assert_eq!(live.snapshot().unwrap().tail, first.tail, "the next ones do, for a moment");
    pass(world.limits.publish).await;
    assert_ne!(live.snapshot().unwrap().tail, first.tail);
    let (Read::Changes(changes), _) = live.read(Some(cursor)) else { panic!() };
    assert_eq!(changes, [Change::Append { id: item, text: "abc".into() }]);
    let mut topics = Vec::new();
    while let Ok(change) = tokio::time::timeout(Duration::ZERO, feed.next()).await {
        topics.push(change.unwrap().topic);
    }
    assert_eq!(topics, [Topic::Chat(id); 2], "and no list has to look again");
}

#[tokio::test(start_paused = true)]
async fn ten_thousand_changes_do_not_wait_for_a_slow_reader() {
    let world = World::new().await;
    let (id, mut agent) = running(&world).await;
    let live = world.sessions.watch(id).await.unwrap();
    let (_, start) = live.read(None);
    for n in 0..10_000 {
        agent.says(&format!("line {n}")).await;
    }
    settle().await;
    let (read, now) = live.read(Some(start));
    let Read::Tail(entries) = read else { panic!("it fell behind and has to know") };
    assert_eq!(entries.len(), 10_001);
    let Body::Assistant { text, .. } = &entries[10_000].item.body else { panic!() };
    assert_eq!(text, "line 9999");
    agent.says("one more").await;
    settle().await;
    let (Read::Changes(changes), _) = live.read(Some(now)) else { panic!() };
    assert_eq!(changes.len(), 1);
    // It never held up the conversation itself.
    agent.ends().await;
    world.idle(id).await;
}

#[derive(Default)]
struct Watcher {
    seen: Mutex<Vec<String>>,
    slow: bool,
}
impl TurnObserver for Watcher {
    fn before(&self, turn: TurnRef) -> Later<'_, ()> {
        Box::pin(async move {
            self.seen.lock().push(format!("before {}", turn.id));
            if self.slow {
                std::future::pending::<()>().await;
            }
        })
    }
    fn after(&self, turn: TurnRef, end: TurnEnd) -> Later<'_, ()> {
        Box::pin(async move {
            assert_eq!(turn.cwd, std::path::Path::new("/checkout"));
            self.seen.lock().push(format!("after {} {}", turn.id, end.item.as_deref().unwrap()));
            assert!(!self.slow, "expected by the test");
        })
    }
}

#[tokio::test(start_paused = true)]
async fn observers_see_the_checkout_before_and_after() {
    let watcher = Arc::new(Watcher::default());
    let world = World::with(Limits::default(), Some(watcher.clone())).await;
    let id = world.session().await;
    let receipt = world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    let prompt = agent.takes().await;
    assert_eq!(*watcher.seen.lock(), [format!("before {}", receipt.id)]);
    let item = agent.starts(&prompt).await;
    agent.ends().await;
    let first = world.idle(id).await.completion;
    settle().await;
    assert_eq!(watcher.seen.lock()[1], format!("after {} {item}", receipt.id));
    // A turn of its own is observed too, under a name of its own.
    agent.emit(Event::TurnStarted { prompt: None }).await;
    agent.says("The tests passed.").await;
    agent.ends().await;
    world.until(id, |now| now.completion != first).await;
    settle().await;
    let seen = watcher.seen.lock();
    assert_eq!(seen.len(), 4);
    assert_eq!(seen[2].split(' ').nth(1), seen[3].split(' ').nth(1));
}

#[tokio::test(start_paused = true)]
async fn a_slow_and_failing_observer_costs_a_moment_and_no_prompt() {
    let watcher = Arc::new(Watcher { slow: true, ..Watcher::default() });
    let world = World::with(Limits::default(), Some(watcher)).await;
    let id = world.session().await;
    world.send(id, "one").await;
    let mut agent = world.fake.next().await;
    settle().await;
    assert!(agent.calls.try_recv().is_err());
    // Someone who stops now gets the prompt back.
    pass(world.limits.observe).await;
    agent.turn("ok").await;
    world.idle(id).await;
    world.send(id, "two").await;
    pass(world.limits.observe).await;
    assert_eq!(agent.turn("ok").await.text, "two");
}

#[tokio::test(start_paused = true)]
async fn a_turn_ends_at_the_limit_a_person_set() {
    let world = World::new().await;
    let limit = session::Preferences { turn_limit_hours: 2.0 };
    world.sessions.save_preferences(limit, 0).await.unwrap();
    let (id, mut agent) = running(&world).await;
    pass(Duration::from_secs(2 * 3600 - 1)).await;
    agent.says("still at it").await;
    settle().await;
    assert!(agent.calls.try_recv().is_err());
    pass(Duration::from_secs(1)).await;
    let Call::Interrupt(reply) = agent.next().await else { panic!() };
    reply.send(Ok(())).unwrap();
    agent.emit(Event::TurnEnded { outcome: Outcome::Interrupted }).await;
    let now = world.idle(id).await;
    assert_eq!(now.completion.unwrap().kind, CompletionKind::Failed);
    assert!(now.error.as_deref().unwrap().contains("time limit"));
}

#[tokio::test(start_paused = true)]
async fn the_turn_limit_holds_even_if_the_agent_ignores_or_refuses_the_stop() {
    for refuses in [false, true] {
        let world = World::new().await;
        let limit = session::Preferences { turn_limit_hours: 1.0 };
        world.sessions.save_preferences(limit, 0).await.unwrap();
        let (id, mut agent) = running(&world).await;
        world.sessions.send(id, queued("later")).await.unwrap();
        pass(Duration::from_secs(3600)).await;
        let Call::Interrupt(reply) = agent.next().await else { panic!() };
        if refuses {
            reply.send(Err(Error::conflict("Cannot stop."))).unwrap();
        }
        pass(world.limits.interrupt).await;
        assert!(!agent.is_alive());
        let now = world.idle(id).await;
        assert_eq!(now.completion.unwrap().kind, CompletionKind::Failed);
        assert!(now.error.as_deref().unwrap().contains("time limit"));
        assert!(now.paused && now.queue.len() == 1);
    }
}

#[tokio::test(start_paused = true)]
async fn an_adapter_that_panics_fails_one_call() {
    let world = World::new().await;
    let (id, mut agent) = running(&world).await;
    let mut live = world.sessions.watch(id).await.unwrap();
    agent.ends().await;
    world.idle(id).await;
    // The answer never comes: the sender is dropped with the call.
    let receipt = world.send(id, "next").await;
    let Call::Send(_, reply) = agent.next().await else { panic!() };
    drop(reply);
    let now = until(&mut live, |now| !now.undelivered.is_empty()).await;
    assert_eq!(now.undelivered[0].state, PromptState::Unconfirmed);
    assert_eq!(now.undelivered[0].prompt.id, receipt.id);
    let _ = SendError::Refused(Error::invalid("unused"));
    let _: Option<Fake> = None;
}

#[tokio::test(start_paused = true)]
async fn background_work_can_be_stopped_while_it_runs() {
    let world = World::new().await;
    let (id, mut agent) = running(&world).await;
    let work = Work {
        id: "w".into(),
        kind: WorkKind::Task,
        title: "dev server".into(),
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
    agent.emit(Event::Work(vec![work])).await;
    let now = world.until(id, |now| !now.work.is_empty()).await;
    assert_eq!(now.commands(), 1);
    let (late, ()) = tokio::join!(world.sessions.stop_work(id, "w"), async {
        let Call::StopWork(_, reply) = agent.next().await else { panic!() };
        pass(world.limits.send).await;
        let _ = reply.send(Ok(()));
    });
    assert!(late.unwrap_err().has_code("agent-timeout"));
    assert_eq!(world.sessions.snapshot(id).await.unwrap().commands(), 1);
    let (stopped, ()) = tokio::join!(world.sessions.stop_work(id, "w"), async {
        let Call::StopWork(work, reply) = agent.next().await else { panic!() };
        assert_eq!(&*work, "w");
        reply.send(Ok(())).unwrap();
    });
    stopped.unwrap();
    agent.emit(Event::Work(vec![])).await;
    world.until(id, |now| now.work.is_empty()).await;
    assert!(world.sessions.stop_work(id, "w").await.unwrap_err().has_code("work-over"));
}
