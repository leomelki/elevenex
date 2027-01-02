//! What is true after the engine stopped existing at the worst moment.

use crate::{
    fake::Call,
    world::{World, settle},
};
use harness::{Item, UserMessage};
use session::{
    CompletionKind, Cursor, Draft, Mode, NewChild, Outcome, Phase, PromptState, Status, View,
};
use std::sync::Arc;

#[tokio::test(start_paused = true)]
async fn a_crash_during_a_handover_reads_as_unconfirmed_and_resends_nothing() {
    let world = World::new().await;
    let id = world.session().await;
    let receipt = world.send(id, "Delete the old data").await;
    let mut agent = world.fake.next().await;
    let Call::Send(_, _reply) = agent.next().await else { panic!() };
    let waiting = Draft { mode: Mode::Queue, ..Draft::text("Then report") };
    world.sessions.send(id, waiting.clone()).await.unwrap();

    let world = world.crash().await;
    settle().await;
    assert!(world.fake.starts.lock().is_empty(), "nothing starts by itself");
    let now = world.sessions.snapshot(id).await.unwrap();
    assert_eq!(now.undelivered[0].prompt.id, receipt.id);
    assert_eq!(now.undelivered[0].state, PromptState::Unconfirmed);
    assert_eq!(&*now.undelivered[0].prompt.text, "Delete the old data");
    assert!(now.paused && now.started);
    assert_eq!(now.queue[0].id, waiting.id);
    assert_eq!(now.completion.unwrap().kind, CompletionKind::Interrupted);
    // The client that never got an answer asks again.
    let again = Draft { id: receipt.id.clone(), ..Draft::text("Delete the old data") };
    let again = world.sessions.send(id, again).await.unwrap();
    assert_eq!(again.state, PromptState::Unconfirmed);

    // The agent never saved this conversation and cannot find it. It starts
    // over rather than leaving a conversation nobody can use.
    let unknown = base::Error::not_found("No conversation found with that id.");
    world.fake.refuse.lock().push_back(Some(unknown));
    world.sessions.resume(id).await.unwrap();
    let mut agent = world.fake.next().await;
    let saved: Vec<_> = world.fake.starts.lock().iter().map(|l| l.saved.is_some()).collect();
    assert_eq!(saved, [true, false]);
    let prompt = agent.takes().await;
    assert_eq!(prompt.text, "Then report");
    agent.starts(&prompt).await;
    // One it accepted a moment before the crash is not in doubt.
    world.until(id, |now| now.turn.item.is_some()).await;
    let world = world.crash().await;
    let row = world.sessions.row(id).await.unwrap();
    assert_eq!((row.status, row.can_delete), (Status::Failed, false));
    let receipt = world.sessions.receipt(&prompt.id).await.unwrap().unwrap();
    assert_eq!(receipt.state, PromptState::Accepted);
}

#[tokio::test(start_paused = true)]
async fn a_crash_while_the_agent_starts_leaves_the_prompt_ours() {
    let world = World::new().await;
    let id = world.session().await;
    world.fake.refuse.lock().push_back(None);
    let receipt = world.send(id, "Go").await;
    world.until(id, |now| now.turn.phase == Phase::Starting).await;
    settle().await;
    let world = world.crash().await;
    assert_eq!(world.state(&receipt).await, "queued");
    let now = world.sessions.snapshot(id).await.unwrap();
    assert!(now.paused && now.undelivered.is_empty());
    assert_eq!(world.sessions.row(id).await.unwrap().status, Status::Queued);
    world.sessions.resume(id).await.unwrap();
    assert_eq!(world.fake.next().await.turn("ok").await.id, receipt.id);
}

#[tokio::test(start_paused = true)]
async fn queued_images_survive_and_orphans_do_not() {
    let world = World::new().await;
    let id = world.session().await;
    world.fake.refuse.lock().push_back(None);
    let picture = harness::PromptImage { mime: "image/png".into(), data: "aGVsbG8=".into() };
    let draft = Draft { images: vec![picture], ..Draft::text("Look") };
    world.sessions.send(id, draft).await.unwrap();
    let orphan = world.dir.path().join("prompt-images/orphan.123");
    std::fs::create_dir_all(&orphan).unwrap();
    let world = world.crash().await;
    let images = std::fs::read_dir(world.dir.path().join("prompt-images")).unwrap();
    assert_eq!(images.count(), 1);
    world.sessions.resume(id).await.unwrap();
    assert_eq!(world.fake.next().await.takes().await.images.len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_conversation_is_resumed_with_its_history() {
    let world = World::new().await;
    let id = world.session().await;
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    agent.turn("Done").await;
    world.idle(id).await;
    let text = UserMessage { text: "Go".into(), ..UserMessage::default() };
    let item = Item { id: "x".into(), at: base::Millis(0), body: harness::Body::User(text) };
    world.fake.save(&agent.native_id, &[Arc::new(item)]);
    let old = world.sessions.snapshot(id).await.unwrap().tail;
    let token = agent.launch.mcp.as_ref().unwrap().token.clone();
    let world = world.crash().await;
    assert_eq!(world.sessions.authenticate(&token).await.unwrap(), None);
    let (_, now) = world.sessions.watch(id).await.unwrap().read(None);
    assert_ne!(now, old, "a cursor of an earlier run matches nothing");
    assert_eq!(old.to_string().parse::<Cursor>().unwrap(), old);
    world.send(id, "More").await;
    let next = world.fake.next().await;
    assert_eq!(next.launch.saved.unwrap().native_id, agent.native_id);
}

#[tokio::test(start_paused = true)]
async fn delegated_work_that_was_lost_is_reported_once_the_caller_goes_on() {
    let world = World::new().await;
    let parent = world.session().await;
    world.send(parent, "Split this up").await;
    let mut boss = world.fake.next().await;
    let prompt = boss.takes().await;
    boss.starts(&prompt).await;
    let work =
        NewChild { request: "tests".into(), text: "Write tests".into(), ..NewChild::default() };
    let child = world.sessions.delegate(parent, work).await.unwrap().assignment.child;
    let mut worker = world.fake.next().await;
    let prompt = worker.takes().await;
    worker.starts(&prompt).await;
    world.until(child, |now| now.turn.item.is_some()).await;
    boss.ends().await;
    world.idle(parent).await;

    let world = world.crash().await;
    settle().await;
    assert!(world.fake.starts.lock().is_empty());
    let work = world.sessions.assignments(child, Some(parent)).await.unwrap();
    assert_eq!((work[0].outcome, work[0].reported_at), (Some(Outcome::Failed), None));
    world.sessions.resume(parent).await.unwrap();
    let mut boss = world.fake.next().await;
    let news = session::Envelope::decode(&boss.takes().await.text);
    assert_eq!(news.updates[0].session, child);
    assert!(news.updates[0].reply.contains("stopped while this was in progress"));
    let query = session::ListQuery {
        task: crate::world::TASK,
        view: View::Priority,
        cursor: None,
        limit: 10,
    };
    let page = world.sessions.list(query).await.unwrap();
    assert_eq!(page.rows.len(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_message_the_agent_did_not_save_is_shown_and_never_sent_again() {
    let world = World::new().await;
    let id = world.session().await;
    let picture = harness::PromptImage { mime: "image/png".into(), data: "aGVsbG8=".into() };
    let draft = Draft { images: vec![picture], ..Draft::text("Build a shop") };
    let receipt = world.sessions.send(id, draft).await.unwrap();
    let mut agent = world.fake.next().await;
    let prompt = agent.takes().await;
    agent.starts(&prompt).await;
    world.until(id, |now| now.turn.item.is_some()).await;
    assert_eq!(world.state(&receipt).await, "accepted");

    // Its first turn was cut off before the agent wrote anything down.
    let world = world.crash().await;
    settle().await;
    let now = world.sessions.snapshot(id).await.unwrap();
    let [lost] = &now.undelivered[..] else { panic!("{:?}", now.undelivered) };
    assert_eq!((&*lost.prompt.text, lost.state), ("Build a shop", PromptState::Unconfirmed));
    assert!(lost.reason.contains("before it saved this message"), "{}", lost.reason);
    assert!(now.queue.is_empty() && world.fake.starts.lock().is_empty(), "nobody sent it again");
    assert_eq!(world.state(&receipt).await, "unconfirmed");
    // That is for a person to say, and it is still whole.
    world.sessions.retry(id, &receipt.id, true).await.unwrap();
    let mut agent = world.fake.next().await;
    let prompt = agent.takes().await;
    assert_eq!((&*prompt.id, prompt.images.len()), (&*receipt.id, 1));
    agent.starts(&prompt).await;
    agent.says("Here it is.").await;
    agent.ends().await;
    world.idle(id).await;
    let open = "SELECT count(*) || '' FROM prompt WHERE body IS NOT NULL";
    assert_eq!(world.sql(open).await, "0", "a turn that is over needs no copy");
}

#[tokio::test(start_paused = true)]
async fn a_message_in_the_agents_history_is_shown_once() {
    for (at, text, is_there) in [(0, "Go on", true), (1, "Go on", false), (0, "Else", false)] {
        let world = World::new().await;
        let id = world.session().await;
        world.send(id, "Go on").await;
        let mut agent = world.fake.next().await;
        let prompt = agent.takes().await;
        agent.starts(&prompt).await;
        world.until(id, |now| now.turn.item.is_some()).await;
        // The same words from long ago are another message.
        let text = UserMessage { text: text.into(), ..UserMessage::default() };
        let body = harness::Body::User(text);
        world.fake.save(
            &agent.native_id,
            &[Arc::new(Item { id: "x".into(), at: base::Millis(at), body })],
        );
        let world = world.crash().await;
        let now = world.sessions.snapshot(id).await.unwrap();
        assert_eq!(now.undelivered.is_empty(), is_there, "{at}");
        let open = "SELECT count(*) || '' FROM prompt WHERE body IS NOT NULL";
        assert_eq!(world.sql(open).await, if is_there { "0" } else { "1" });
    }
}
