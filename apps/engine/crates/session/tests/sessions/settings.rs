//! Settings, presets and the choice of agent.

use crate::{
    fake::Call,
    world::{World, settle},
};
use base::Error;
use harness::{Event, Selection};
use session::{AgentState, Draft, NamedBy, Preset, Presets, SettingsChange};
use std::collections::BTreeMap;

fn model(name: &str) -> SettingsChange {
    SettingsChange { model: Some(Some(name.into())), ..SettingsChange::default() }
}
fn effort(name: &str) -> SettingsChange {
    SettingsChange { effort: Some(Some(name.into())), ..SettingsChange::default() }
}

#[tokio::test(start_paused = true)]
async fn missing_modes_use_native_auto_but_saved_choices_win() {
    let world = World::with_harness("claude", Default::default(), None).await;
    let id = world.session().await;
    // Older and imported rows lack a mode. Read one without writing a migration.
    world
        .store
        .write(move |db| {
            db.execute("UPDATE session SET permission_mode = NULL WHERE id = ?1", [id.get()])?;
            Ok(())
        })
        .await
        .unwrap();
    let session = world.sessions.snapshot(id).await.unwrap();
    assert_eq!(session.settings.permission_mode.as_deref(), Some("auto"));
    let explicit = SettingsChange { permission_mode: Some("ask".into()), ..Default::default() };
    world.sessions.configure(id, explicit, None).await.unwrap();
    world.send(id, "Go").await;
    let mut talk = world.fake.next().await;
    assert_eq!(talk.launch.permission_mode.as_deref(), Some("ask"));
    talk.turn("ok").await;
    world.idle(id).await;
    settle().await;
    let next = world.sessions.snapshot(world.session().await).await.unwrap();
    assert_eq!(next.settings.permission_mode.as_deref(), Some("ask"));
    let other = world.sessions.choose_harness(next.session, "other", None).await.unwrap();
    assert!(other.permission_mode.is_none());
}

#[tokio::test(start_paused = true)]
async fn settings_wait_for_the_agent_or_reach_it_directly() {
    let world = World::new().await;
    let id = world.session().await;
    let first = world.sessions.configure(id, effort("high"), Some(0)).await.unwrap();
    assert_eq!(first.revision, 1);
    let stale = world.sessions.configure(id, effort("low"), Some(0)).await.unwrap_err();
    assert!(stale.has_code("stale-settings"));
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    assert_eq!(agent.launch.selection.effort.as_deref(), Some("high"));
    agent.turn("ok").await;
    world.idle(id).await;

    // This model has no efforts, so the old one is dropped with the change.
    let (changed, ()) = tokio::join!(world.sessions.configure(id, model("small"), None), async {
        let Call::Select(selection, reply) = agent.next().await else { panic!() };
        assert_eq!((selection.model.as_deref(), selection.effort), (Some("small"), None));
        // A prompt sent now waits until the agent has the new model.
        world.send(id, "with the small one").await;
        settle().await;
        assert!(agent.calls.try_recv().is_err());
        reply.send(Ok(())).unwrap();
        agent.turn("ok").await;
    });
    assert_eq!(changed.unwrap().selection.model.as_deref(), Some("small"));
    let bad = world.sessions.configure(id, effort("high"), None).await.unwrap_err();
    assert!(bad.has_code("unknown-effort"));
    let bad = world.sessions.configure(id, model("imaginary"), None).await.unwrap_err();
    assert!(bad.has_code("unknown-model"));
    let mode = SettingsChange { permission_mode: Some("yolo".into()), ..Default::default() };
    assert!(world.sessions.configure(id, mode, None).await.unwrap_err().has_code("unsupported"));
}

#[tokio::test(start_paused = true)]
async fn a_change_the_agent_refuses_is_not_shown_as_made() {
    let world = World::new().await;
    let id = world.session().await;
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    let prompt = agent.takes().await;
    agent.starts(&prompt).await;
    let both = SettingsChange { permission_mode: Some("auto".into()), ..model("small") };
    let (refused, ()) = tokio::join!(world.sessions.configure(id, both.clone(), None), async {
        let Call::Select(_, reply) = agent.next().await else { panic!() };
        reply.send(Ok(())).unwrap();
        let Call::Mode(mode, reply) = agent.next().await else { panic!() };
        assert_eq!(mode, "auto");
        reply.send(Err(Error::unavailable("Not during a turn."))).unwrap();
    });
    assert_eq!(refused.unwrap_err().message(), "Not during a turn.");
    let now = world.sessions.snapshot(id).await.unwrap();
    assert_eq!(now.settings.permission_mode, None);
    assert_eq!(now.settings.selection.model.as_deref(), Some("small"), "this part it took");

    // With nothing running it is simply started again with them.
    agent.ends().await;
    world.idle(id).await;
    let plan = SettingsChange { plan: Some(true), ..Default::default() };
    let (planned, ()) = tokio::join!(world.sessions.configure(id, plan, None), async {
        let Call::Plan(true, reply) = agent.next().await else { panic!() };
        reply.send(Ok(())).unwrap();
    });
    assert!(planned.unwrap().plan);
    let mode = SettingsChange { permission_mode: Some("auto".into()), ..Default::default() };
    let (accepted, ()) = tokio::join!(world.sessions.configure(id, mode, None), async {
        let Call::Mode(_, reply) = agent.next().await else { panic!() };
        reply.send(Err(Error::unavailable("Not supported live."))).unwrap();
    });
    accepted.unwrap();
    world.until(id, |now| now.agent == AgentState::Off).await;
    world.send(id, "More").await;
    let next = world.fake.next().await;
    assert_eq!(next.launch.permission_mode.as_deref(), Some("auto"));
    assert!(next.launch.plan);
}

#[tokio::test(start_paused = true)]
async fn what_the_agent_reports_is_shown_and_its_modes_are_kept() {
    let world = World::new().await;
    let id = world.session().await;
    let plan = SettingsChange { plan: Some(true), ..Default::default() };
    world.sessions.configure(id, plan, None).await.unwrap();
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    assert!(agent.launch.plan);
    let prompt = agent.takes().await;
    agent.starts(&prompt).await;
    // The plan was approved, and a fallback model stepped in.
    let news = SettingsChange { plan: Some(false), ..model("small") };
    agent.emit(Event::Settings(news)).await;
    let now = world.until(id, |now| now.reported.model.is_some()).await;
    assert!(!now.settings.plan);
    assert_eq!(now.settings.selection.model, None, "the choice is still the agent's");
}

#[tokio::test(start_paused = true)]
async fn the_agent_can_be_chosen_until_the_first_prompt() {
    let world = World::new().await;
    let id = world.session().await;
    world.sessions.prewarm(id).await.unwrap();
    let agent = world.fake.next().await;
    world.until(id, |now| now.agent == AgentState::Ready).await;
    let small = Selection { model: Some("small".into()), ..Selection::default() };
    world.sessions.choose_harness(id, "other", Some(small)).await.unwrap();
    settle().await;
    assert!(!agent.is_alive());
    assert_eq!(world.sessions.row(id).await.unwrap().harness, "other");
    world.send(id, "Go").await;
    let mut agent = world.other.next().await;
    assert_eq!(agent.launch.selection.model.as_deref(), Some("small"));
    let late = world.sessions.choose_harness(id, "fake", None).await.unwrap_err();
    assert!(late.has_code("session-busy"));
    agent.turn("ok").await;
    world.idle(id).await;
    let late = world.sessions.choose_harness(id, "fake", None).await.unwrap_err();
    assert!(late.has_code("harness-locked"));
    assert!(
        world.sessions.choose_harness(id, "none", None).await.unwrap_err().has_code("no-harness")
    );

    // A new conversation starts with what was used last.
    settle().await;
    let next = world.session().await;
    let row = world.sessions.row(next).await.unwrap();
    assert_eq!((row.harness.as_str(), row.selection.model.as_deref()), ("other", Some("small")));
}

#[tokio::test(start_paused = true)]
async fn presets_are_one_document_with_a_revision() {
    let world = World::new().await;
    let preset = |id: &str, harness: &str, model: &str| Preset {
        id: id.into(),
        name: id.into(),
        harness: harness.into(),
        selection: Selection { model: Some(model.into()), ..Selection::default() },
    };
    let presets = Presets {
        presets: vec![preset("quick", "other", "small"), preset("deep", "fake", "big")],
        harness: Some("other".into()),
        defaults: BTreeMap::from([("other".into(), "quick".into())]),
    };
    let saved = world.sessions.save_presets(presets.clone(), 0).await.unwrap();
    assert_eq!(saved.revision, 1);
    let stale = world.sessions.save_presets(Presets::default(), 0).await.unwrap_err();
    assert!(stale.has_code("stale-settings"));
    let mut bad = presets;
    bad.presets.push(preset("bad", "fake", "imaginary"));
    assert!(world.sessions.save_presets(bad, 1).await.unwrap_err().has_code("unknown-model"));

    let id = world.session().await;
    assert_eq!(world.sessions.row(id).await.unwrap().harness, "other");
    world.sessions.apply_preset(id, "deep").await.unwrap();
    let row = world.sessions.row(id).await.unwrap();
    assert_eq!((row.harness.as_str(), row.selection.model.as_deref()), ("fake", Some("big")));
    let missing = world.sessions.apply_preset(id, "gone").await.unwrap_err();
    assert!(missing.has_code("no-preset"));
}

#[tokio::test(start_paused = true)]
async fn a_title_comes_from_the_first_prompt_and_never_replaces_a_persons() {
    let world = World::new().await;
    *world.fake.title.lock() = Some("\"Fix Login Redirect.\"".into());
    let id = world.session().await;
    world.send(id, "Please fix the redirect after login, it goes to the wrong page").await;
    let mut agent = world.fake.next().await;
    agent.turn("ok").await;
    world.idle(id).await;
    settle().await;
    let name = || async { world.sessions.row(id).await.unwrap().name };
    assert_eq!(name().await.as_deref(), Some("Fix Login Redirect"));
    world.send(id, "Something else").await;
    agent.turn("ok").await;
    settle().await;
    assert_eq!(world.fake.asked_for_title.lock().len(), 1);

    // Without an answer the first line stays, and the turn never waited.
    *world.fake.title.lock() = None;
    let other = world.session().await;
    world.sessions.send(other, Draft::text("Look into the flaky test\n\ndetails")).await.unwrap();
    let mut agent = world.fake.next().await;
    agent.turn("ok").await;
    world.idle(other).await;
    settle().await;
    let row = world.sessions.row(other).await.unwrap();
    assert_eq!(
        (row.name.as_deref(), row.named_by),
        (Some("Look into the flaky test"), NamedBy::Auto)
    );

    let mine = Some("Mine".to_owned());
    world.sessions.rename(id, mine, NamedBy::Person).await.unwrap();
    let theirs = world.sessions.rename(id, Some("Theirs".into()), NamedBy::Agent).await;
    assert!(theirs.unwrap_err().has_code("named-by-person"));
    world.sessions.rename(id, Some("Auto".into()), NamedBy::Auto).await.unwrap();
    assert_eq!(name().await.as_deref(), Some("Mine"));
    world.sessions.rename(id, None, NamedBy::Person).await.unwrap();
    world.sessions.rename(id, Some("Auto".into()), NamedBy::Auto).await.unwrap();
    assert_eq!(name().await.as_deref(), Some("Auto"));
}
