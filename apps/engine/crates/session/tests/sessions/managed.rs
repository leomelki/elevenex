//! The same outbox, actor, permission checks and receipts that the desktop uses.

use crate::{
    fake::{Call, Talk},
    world::{OTHER_TASK, TASK, World, settle},
};
use base::{Error, Millis, SessionId};
use harness::{Ask, AskKind, Body, Cut, Decision, Event, ManagedAccess, SendError, UNRESTRICTED};
use serde_json::{Value, json};
use session::{AgentState, Draft, Limits, New, Phase, SettingsChange};
use std::time::Duration;

async fn next_agent(world: &World) -> Talk {
    tokio::time::timeout(Duration::from_secs(8), world.fake.next()).await.expect("agent start")
}

async fn request(world: &World, mut command: Value) -> Value {
    command["requestId"] = base::uuid().into();
    world.sessions.inbox_command(serde_json::from_value(command).unwrap()).await.unwrap()
}

async fn owner(world: &World) -> SessionId {
    let result =
        request(world, json!({"kind":"new","projectId":1,"text":"Build the checkout"})).await;
    let outcome = result["outcomeId"].as_i64().unwrap();
    world
        .store
        .read(move |db| {
            Ok(db.query_row("SELECT owner_id FROM inbox_outcome WHERE id=?1", [outcome], |r| {
                Ok(SessionId::from_row(r.get(0)?))
            })?)
        })
        .await
        .unwrap()
}

#[tokio::test(start_paused = true)]
async fn no_direct_prompts_alternate_writers_or_inherited_approvals() {
    let world = World::with_harness("codex", Limits::default(), None).await;
    let ordinary = world
        .create(New {
            task: TASK,
            name: Some("Ordinary".into()),
            harness: None,
            selection: None,
            parent: None,
        })
        .await
        .id;
    let full =
        || SettingsChange { permission_mode: Some(UNRESTRICTED.into()), ..Default::default() };
    world.sessions.configure(ordinary, full(), None).await.unwrap();
    world.send(ordinary, "Remember my choice for ordinary work").await;
    next_agent(&world).await.turn("Ready").await;
    world.idle(ordinary).await;
    settle().await;
    assert_eq!(
        world.sql("SELECT json_extract(value,'$.settings.codex.permission_mode') FROM setting WHERE key='session.used'").await,
        UNRESTRICTED
    );
    let id = owner(&world).await;
    let mut talk = next_agent(&world).await;
    let prompt = talk.takes().await;
    assert_eq!(&*world.fake.managed.lock(), &[ManagedAccess::Workspace]);
    assert_eq!(talk.launch.permission_mode.as_deref(), Some("acceptEdits"));
    assert!(talk.launch.extra_dirs.is_empty());
    let token = talk.launch.mcp.as_ref().unwrap().token.clone();
    assert_eq!(world.sessions.authenticate(&token).await.unwrap(), Some(id));
    assert_eq!(world.sql("SELECT state FROM inbox_delivery").await, "sending");
    talk.starts(&prompt).await;
    world.until(id, |now| now.turn.phase == Phase::Running).await;
    assert_eq!(world.sql("SELECT state FROM inbox_delivery").await, "accepted");

    let forged = Draft { id: prompt.id.clone(), ..Draft::text("Change the brief") };
    assert!(world.sessions.send(id, forged).await.unwrap_err().has_code("managed-session"));
    assert!(
        world
            .sessions
            .send(ordinary, Draft::text("Write as well"))
            .await
            .unwrap_err()
            .has_code("inbox-writer")
    );
    assert!(world.sessions.configure(id, full(), None).await.is_err());
    assert!(world.sessions.choose_harness(id, "other", None).await.is_err());
    assert!(world.sessions.fork(id, Cut::End, None).await.is_err());
    assert!(world.sessions.edit(id, "x".into(), Draft::text("change")).await.is_err());
    assert!(world.sessions.resume(id).await.is_err());
    assert!(world.sessions.retry(id, &prompt.id, true).await.is_err());
    assert!(world.sessions.promote(id, &prompt.id).await.is_err());
    assert!(world.sessions.discard(id, &prompt.id).await.is_err());
    talk.emit(Event::Settings(full())).await;
    talk.emit(Event::Asked(Ask {
        id: "p".into(),
        at: Millis::now(),
        call_id: None,
        agent_id: None,
        kind: AskKind::Permission {
            title: "Publish".into(),
            description: "Release".into(),
            input: Default::default(),
            can_always: true,
        },
    }))
    .await;
    let now = world.until(id, |now| !now.asks.is_empty()).await;
    assert_eq!(now.settings.permission_mode.as_deref(), Some("acceptEdits"));
    assert!(world.sessions.decide(id, "p", Decision::Approve { always: false }).await.is_err());
    assert!(talk.calls.try_recv().is_err(), "no automatic permission answer");
    talk.emit(Event::Withdrawn { id: "p".into() }).await;
    talk.item(Body::Assistant {
        text: "Not the answer".into(),
        phase: Some(harness::Phase::Commentary),
        plan: false,
    })
    .await;
    talk.says("Preview ready").await;
    talk.ends().await;
    world.until(id, |now| now.agent == AgentState::Off).await;
    assert_eq!(world.sql("SELECT state FROM inbox_delivery").await, "done");
    assert_eq!(
        world.sql("SELECT text FROM inbox_event WHERE kind IN ('reply','result')").await,
        "Preview ready"
    );
    assert_eq!(world.sessions.authenticate(&token).await.unwrap(), None);
    assert!(world.fake.asked_for_title.lock().is_empty());
}

#[tokio::test(start_paused = true)]
async fn main_uses_no_checkout_no_token_and_no_project_instructions() {
    let world = World::with_harness("codex", Limits::default(), None).await;
    let ordinary = world
        .create(New { task: OTHER_TASK, name: None, harness: None, selection: None, parent: None })
        .await
        .id;
    request(&world, json!({"kind":"main","text":"Which project needs help?"})).await;
    let mut talk = next_agent(&world).await;
    assert_eq!(&*world.fake.managed.lock(), &[ManagedAccess::Synthesis]);
    assert!(talk.launch.cwd.starts_with(world.dir.path()));
    assert!(talk.launch.instructions.is_none() && talk.launch.mcp.is_none());
    assert!(talk.launch.saved.is_none() && talk.launch.extra_dirs.is_empty());
    let id = talk.launch.session;
    assert_eq!(world.sessions.row(id).await.unwrap().task, OTHER_TASK);
    let prompt = talk.takes().await;
    talk.starts(&prompt).await;
    talk.item(Body::Assistant {
        text: "Private progress".into(),
        phase: Some(harness::Phase::Commentary),
        plan: false,
    })
    .await;
    talk.item(Body::Assistant { text: "A plan".into(), phase: None, plan: true }).await;
    talk.ends().await;
    world.until(id, |now| now.agent == AgentState::Off && now.completion.is_some()).await;
    assert_eq!(
        world.sql("SELECT CAST(count(*) AS TEXT) FROM inbox_event WHERE kind='reply'").await,
        "0"
    );
    world.sessions.prewarm(id).await.unwrap();
    settle().await;
    assert_eq!(world.fake.starts.lock().len(), 1);
    world.send(ordinary, "Ordinary work").await;
    let mut other = next_agent(&world).await;
    assert_eq!(other.launch.session, ordinary);
    other.turn("Still available").await;
}

#[tokio::test(start_paused = true)]
async fn a_revocation_during_provider_startup_is_checked_again_at_handover() {
    let world = World::with_harness("codex", Limits::default(), None).await;
    let (release, wait) = tokio::sync::oneshot::channel();
    *world.fake.hold_managed.lock() = Some(wait);
    let id = owner(&world).await;
    let mut talk = next_agent(&world).await;
    world
        .store
        .write(|db| {
            db.execute("UPDATE inbox_outcome SET generation=generation+1", [])?;
            Ok(())
        })
        .await
        .unwrap();
    release.send(()).unwrap();
    world.until(id, |now| now.agent == AgentState::Off && now.error.is_some()).await;
    assert!(talk.calls.try_recv().is_err());
    assert_eq!(world.sql("SELECT state FROM prompt").await, "failed");
    assert_eq!(world.sql("SELECT state FROM inbox_delivery").await, "failed");
    assert_eq!(
        world.sql("SELECT CAST(stale AS TEXT) FROM inbox_event WHERE kind='activity'").await,
        "1"
    );
}

#[tokio::test(start_paused = true)]
async fn pause_during_startup_retires_the_prompt_and_only_a_new_delivery_can_resume() {
    let world = World::with_harness("codex", Limits::default(), None).await;
    let (release, wait) = tokio::sync::oneshot::channel();
    *world.fake.hold_managed.lock() = Some(wait);
    let id = owner(&world).await;
    let mut first = next_agent(&world).await;
    world.until(id, |now| now.agent == AgentState::Starting).await;
    let paused =
        request(&world, json!({"kind":"pause","outcomeId":1,"revision":1,"generation":1})).await;
    world.until(id, |now| now.agent == AgentState::Off && now.paused).await;
    assert!(world.sessions.resume(id).await.is_err());
    assert!(release.send(()).is_err());
    assert!(first.calls.try_recv().is_err());
    assert_eq!(world.sql("SELECT state FROM prompt").await, "cancelled");
    request(
        &world,
        json!({"kind":"resume","outcomeId":1,"revision":paused["revision"],"generation":1}),
    )
    .await;
    let mut next = next_agent(&world).await;
    let resumed = next.turn("Back at the checkpoint").await;
    assert!(resumed.text.contains("Reconcile"));
    world.until(id, |now| now.agent == AgentState::Off && now.completion.is_some()).await;
    assert_eq!(world.sql("SELECT state FROM inbox_delivery WHERE purpose='resume'").await, "done");
}

#[tokio::test(start_paused = true)]
async fn completing_while_a_correction_interrupts_cannot_cancel_the_new_delivery() {
    let world = World::with_harness("codex", Limits::default(), None).await;
    let id = owner(&world).await;
    let mut previous = next_agent(&world).await;
    let original = previous.takes().await;
    previous.starts(&original).await;
    world.until(id, |now| now.turn.phase == Phase::Running).await;
    request(
        &world,
        json!({"kind":"steer","outcomeId":1,"revision":1,"generation":1,
            "text":"Make checkout optional."}),
    )
    .await;
    let Call::Interrupt(late) = previous.next().await else { panic!() };
    previous.says("Old result").await;
    previous.ends().await;
    // Let the grace period for the previous provider's outstanding calls elapse.
    world.until(id, |now| now.completion.is_some() && now.agent == AgentState::Ready).await;
    let mut next = next_agent(&world).await;
    let corrected = next.takes().await;
    assert_ne!(original.id, corrected.id);
    assert!(corrected.text.contains("Make checkout optional."));
    next.starts(&corrected).await;
    world.until(id, |now| now.turn.phase == Phase::Running).await;
    let _ = late.send(Err(Error::conflict("That turn already ended.")));
    settle().await;
    let token = &next.launch.mcp.as_ref().unwrap().token;
    assert_eq!(world.sessions.authenticate(token).await.unwrap(), Some(id));
    assert!(next.calls.try_recv().is_err());
    next.says("New result").await;
    next.ends().await;
    world.until(id, |now| now.agent == AgentState::Off).await;
    assert_eq!(
        world.sql("SELECT text FROM inbox_event WHERE stale=1 AND kind='activity'").await,
        "Old result"
    );
    assert_eq!(world.sql("SELECT text FROM inbox_event WHERE kind='reply'").await, "New result");
}

#[tokio::test(start_paused = true)]
async fn a_lost_handover_enters_recovery_and_never_uses_the_ordinary_retry_path() {
    let world = World::with_harness("codex", Limits::default(), None).await;
    let id = owner(&world).await;
    let mut talk = next_agent(&world).await;
    let Call::Send(prompt, response) = talk.next().await else { panic!() };
    response.send(Err(SendError::Unknown(Error::timeout("Lost reply")))).unwrap();
    world.until(id, |now| now.agent == AgentState::Off && now.error.is_some()).await;
    assert_eq!(world.sql("SELECT state FROM inbox_delivery").await, "uncertain");
    assert_eq!(world.sql("SELECT state FROM inbox_outcome").await, "recovery");
    assert!(world.sessions.retry(id, &prompt.id, true).await.is_err());
    assert_eq!(world.fake.starts.lock().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn stop_keeps_the_checkout_reserved_until_a_refusing_provider_exits() {
    let world = World::with_harness("codex", Limits::default(), None).await;
    let ordinary = world.session().await;
    let id = owner(&world).await;
    let mut talk = next_agent(&world).await;
    let prompt = talk.takes().await;
    talk.starts(&prompt).await;
    world.until(id, |now| now.turn.phase == Phase::Running).await;
    request(&world, json!({"kind":"stop","outcomeId":1,"revision":1,"generation":1})).await;
    let Call::Interrupt(response) = talk.next().await else { panic!() };
    assert!(
        world
            .sessions
            .authenticate(&talk.launch.mcp.as_ref().unwrap().token)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        world
            .sessions
            .send(ordinary, Draft::text("Too early"))
            .await
            .unwrap_err()
            .has_code("inbox-writer")
    );
    response.send(Err(Error::conflict("Unable to interrupt"))).unwrap();
    world.until(id, |now| now.agent == AgentState::Off).await;
    assert!(world.sessions.send(id, Draft::text("Revive the old grant")).await.is_err());
    world.send(ordinary, "Continue this checkout in an ordinary session").await;
    let mut other = next_agent(&world).await;
    assert_eq!(other.launch.session, ordinary);
    other.turn("Finished").await;
}
