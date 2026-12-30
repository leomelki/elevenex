//! Lists, nesting, and what a row says.

use crate::world::{OTHER_TASK, TASK, World, settle};
use base::{Millis, SessionId, Topic};
use session::{ArchivedBy, Consent, Draft, ListQuery, NamedBy, New, Page, Status, View};
use std::time::Duration;

fn nested(parent: SessionId) -> New {
    New { task: TASK, name: None, harness: None, selection: None, parent: Some(parent) }
}
async fn list(world: &World, view: View, limit: usize, cursor: Option<String>) -> Page {
    world.sessions.list(ListQuery { task: TASK, view, cursor, limit }).await.unwrap()
}
fn ids(page: &Page) -> Vec<i64> {
    page.rows.iter().map(|row| row.id.get()).collect()
}

#[tokio::test(start_paused = true)]
async fn pages_are_complete_and_stable() {
    let world = World::new().await;
    let mut roots = Vec::new();
    for _ in 0..7 {
        roots.push(world.session().await);
    }
    world.create(New { task: OTHER_TASK, ..nested_nowhere() }).await;
    let mut seen = Vec::new();
    let mut cursor = None;
    loop {
        let page = list(&world, View::Roots, 3, cursor).await;
        assert!(page.rows.len() <= 3);
        seen.extend(ids(&page));
        // One arriving in between does not shift the pages.
        world.session().await;
        cursor = page.next;
        if cursor.is_none() {
            break;
        }
    }
    let expected: Vec<_> = roots.iter().rev().map(|id| id.get()).collect();
    assert_eq!(seen, expected);
    let query = ListQuery { task: TASK, view: View::Roots, cursor: Some("x".into()), limit: 3 };
    assert!(world.sessions.list(query).await.is_err());
}

fn nested_nowhere() -> New {
    New { task: TASK, name: None, harness: None, selection: None, parent: None }
}

#[tokio::test(start_paused = true)]
async fn children_keep_the_order_a_person_gives_them() {
    let world = World::new().await;
    let root = world.session().await;
    let mut children = Vec::new();
    for _ in 0..3 {
        children.push(world.create(nested(root)).await.id);
    }
    let [a, b, c] = children[..] else { panic!() };
    // Nesting under a nested conversation puts it beside that one.
    let d = world.create(nested(a)).await;
    assert_eq!(d.parent, Some(root));
    let order = || async {
        let mut ids = ids(&list(&world, View::Children(root), 10, None).await);
        ids.reverse();
        ids
    };
    let get = |ids: &[SessionId]| ids.iter().map(|id| id.get()).collect::<Vec<_>>();
    assert_eq!(order().await, get(&[a, b, c, d.id]));
    world.sessions.nest(c, Some(root), Some(a)).await.unwrap();
    assert_eq!(order().await, get(&[c, a, b, d.id]));
    let revision = world.bus.revision();
    world.sessions.nest(c, Some(root), None).await.unwrap();
    assert_eq!(world.bus.revision(), revision, "a repeated request changes nothing");
    let page = list(&world, View::Children(root), 3, None).await;
    let rest = list(&world, View::Children(root), 3, page.next).await;
    assert_eq!(ids(&rest), get(&[c]));

    let deep = world.sessions.nest(root, Some(world.session().await), None).await.unwrap_err();
    assert!(deep.has_code("cannot-nest"));
    assert!(world.sessions.nest(a, Some(b), None).await.unwrap_err().has_code("cannot-nest"));
    assert!(world.sessions.nest(a, Some(a), None).await.is_err());
    world.sessions.nest(a, None, None).await.unwrap();
    assert_eq!(world.sessions.row(a).await.unwrap().parent, None);
}

/// Everybody whose row looks different is named, so that nobody has to read a
/// whole list to find out.
#[tokio::test(start_paused = true)]
async fn a_change_names_the_rows_it_touches() {
    let world = World::new().await;
    let (root, other) = (world.session().await, world.session().await);
    let [a, b] = [world.create(nested(root)).await.id, world.create(nested(root)).await.id];
    let changed = |known| {
        let mut rows: Vec<_> = world.bus.since(known).1.unwrap().into_iter().collect();
        rows.sort_by_key(|topic| match topic {
            Topic::Session(TASK, id) => id.get(),
            other => panic!("{other:?}"),
        });
        rows
    };
    let rows =
        |ids: &[SessionId]| ids.iter().map(|id| Topic::Session(TASK, *id)).collect::<Vec<_>>();

    let known = world.bus.revision();
    world.sessions.nest(b, Some(root), Some(a)).await.unwrap();
    assert_eq!(changed(known), rows(&[root, a, b]), "the one it went in front of moved as well");
    let known = world.bus.revision();
    world.sessions.nest(a, Some(other), None).await.unwrap();
    assert_eq!(changed(known), rows(&[root, a]));
    let consent = Consent::default();
    let known = world.bus.revision();
    world.sessions.archive(root, consent, ArchivedBy::Person).await.unwrap();
    assert_eq!(changed(known), rows(&[root, b]), "its child is at the top level now");
    let known = world.bus.revision();
    world.sessions.delete(a).await.unwrap();
    assert_eq!(changed(known), rows(&[other, a]));

    let found = world.sessions.rows(vec![a, b, root]).await.unwrap();
    assert_eq!(found.iter().map(|row| row.id).collect::<Vec<_>>(), [root, b]);
    let c = world.create(nested(b)).await.id;
    let found = world.sessions.rows(vec![c]).await.unwrap();
    assert_eq!(found.iter().map(|row| row.id).collect::<Vec<_>>(), [b, c]);
    assert_eq!(found[0].children.total, 1);
}

#[tokio::test(start_paused = true)]
async fn an_outline_has_what_a_sidebar_needs() {
    let world = World::new().await;
    let old = world.session().await;
    let quiet = world.create(nested(old)).await.id;
    let busy = world.create(nested(old)).await.id;
    world.send(busy, "Go").await;
    let mut agent = world.fake.next().await;
    let prompt = agent.takes().await;
    agent.starts(&prompt).await;
    settle().await;
    let latest = [world.session().await, world.session().await, world.session().await];
    let read = async |limit, include| {
        let tasks = vec![TASK, OTHER_TASK];
        let mut all = world.sessions.outline(tasks, limit, include).await.unwrap();
        assert!(all[1].rows.is_empty() && !all[1].archived && all[1].next.is_none());
        all.swap_remove(0)
    };
    let ids =
        |outline: &session::Outline| outline.rows.iter().map(|row| row.id).collect::<Vec<_>>();
    let outline = read(2, None).await;
    assert_eq!(ids(&outline), [old, busy, latest[1], latest[2]], "busy ones and their parents");
    assert!(outline.next.is_some());
    let outline = read(2, Some(quiet)).await;
    assert_eq!(ids(&outline), [old, quiet, busy, latest[1], latest[2]]);
    let query = ListQuery { task: TASK, view: View::Roots, cursor: outline.next, limit: 9 };
    let rest = world.sessions.list(query).await.unwrap();
    assert_eq!(rest.rows.iter().map(|row| row.id).collect::<Vec<_>>(), [latest[0], old]);
    world.sessions.archive(latest[0], Consent::default(), ArchivedBy::Person).await.unwrap();
    assert!(read(2, None).await.archived);
}

#[tokio::test(start_paused = true)]
async fn a_row_says_what_a_person_should_look_at() {
    let world = World::new().await;
    let root = world.session().await;
    let child = world.create(nested(root)).await.id;
    let row = world.sessions.row(child).await.unwrap();
    assert!(row.status == Status::New && row.can_delete);
    world.send(child, "Go").await;
    let mut agent = world.fake.next().await;
    let prompt = agent.takes().await;
    agent.starts(&prompt).await;
    world.until(child, |now| now.turn.item.is_some()).await;
    settle().await;
    let page = list(&world, View::Priority, 10, None).await;
    assert_eq!(ids(&page), [child.get()]);
    assert_eq!((page.rows[0].status, page.parents[0].id), (Status::Running, root));
    assert_eq!(page.parents[0].children.live, [child]);
    assert_eq!(page.parents[0].children.running, 1);
    assert_eq!(world.sessions.active(), [(child, TASK, Status::Running)]);

    agent.says("Reading the code now").await;
    agent.ends().await;
    let done = world.idle(child).await.completion.unwrap();
    settle().await;
    let page = list(&world, View::Priority, 10, None).await;
    assert_eq!(page.rows[0].status, Status::Unseen);
    assert_eq!((page.parents[0].children.unseen, page.parents[0].children.total), (1, 1));
    assert!(!page.rows[0].can_delete);
    let stale = Millis(done.at.0 - 1);
    world.sessions.mark_seen(child, stale).await.unwrap();
    assert_eq!(world.sessions.row(child).await.unwrap().status, Status::Unseen);
    world.sessions.mark_seen(child, done.at).await.unwrap();
    assert_eq!(world.sessions.row(child).await.unwrap().status, Status::Done);
    assert!(world.sessions.snapshot(child).await.unwrap().completion.unwrap().seen);
    assert!(list(&world, View::Priority, 10, None).await.rows.is_empty());

    world.send(child, "Again").await;
    let prompt = agent.takes().await;
    agent.starts(&prompt).await;
    agent.fails("Out of credit").await;
    world.idle(child).await;
    settle().await;
    assert_eq!(world.sessions.row(child).await.unwrap().status, Status::Failed);
}

#[tokio::test(start_paused = true)]
async fn lists_are_told_only_when_they_would_look_different() {
    let world = World::new().await;
    let id = world.session().await;
    world.sessions.rename(id, Some("Named".into()), NamedBy::Person).await.unwrap();
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    let prompt = agent.takes().await;
    agent.starts(&prompt).await;
    settle().await;
    let mut feed = world.bus.subscribe();
    let mut navigation = async || {
        settle().await;
        let mut count = 0;
        while let Ok(change) = tokio::time::timeout(Duration::ZERO, feed.next()).await {
            count += usize::from(change.unwrap().topic == Topic::Session(TASK, id));
        }
        count
    };
    agent.says("Working on it").await;
    agent.says("Still working on it").await;
    world.send(id, "note").await;
    let joined = agent.takes_steer().await;
    agent.shows(&joined).await;
    world.sessions.rename(id, Some("Named".into()), NamedBy::Person).await.unwrap();
    assert!(navigation().await <= 1, "only the queue was longer for a moment");
    agent.ends().await;
    assert_eq!(navigation().await, 1);
}

#[tokio::test(start_paused = true)]
async fn archiving_a_group_needs_consent_for_what_runs_in_it() {
    let world = World::new().await;
    let root = world.session().await;
    let quiet = world.create(nested(root)).await.id;
    let busy = world.create(nested(root)).await.id;
    world.send(busy, "Go").await;
    let mut agent = world.fake.next().await;
    let prompt = agent.takes().await;
    agent.starts(&prompt).await;
    world.until(busy, |now| now.turn.item.is_some()).await;
    let person = ArchivedBy::Person;
    let group = Consent { children: true, ..Consent::default() };
    let refused = world.sessions.archive(root, group.clone(), person).await.unwrap_err();
    assert!(refused.has_code("confirm-stop"));
    assert_eq!(ids(&list(&world, View::Roots, 10, None).await), [root.get()], "nothing changed");
    // It still takes prompts after the refusal.
    world.sessions.send(busy, Draft::text("more")).await.unwrap();
    drop(agent.next().await);
    let live = world.sessions.row(root).await.unwrap().children.live;
    let agreed = Consent { stop_children: live, ..group };
    world.sessions.archive(root, agreed, person).await.unwrap();
    assert!(!agent.is_alive());
    let archived = list(&world, View::Archived, 10, None).await;
    assert_eq!(ids(&archived), [busy.get(), quiet.get(), root.get()]);
    let page = list(&world, View::Archived, 2, None).await;
    assert_eq!(ids(&list(&world, View::Archived, 2, page.next).await), [root.get()]);

    // Brought back alone it stands alone; with its parent there, under it.
    world.sessions.restore(quiet).await.unwrap();
    assert_eq!(world.sessions.row(quiet).await.unwrap().parent, None);
    world.sessions.restore(root).await.unwrap();
    world.sessions.restore(busy).await.unwrap();
    assert_eq!(world.sessions.row(busy).await.unwrap().parent, Some(root));
    assert_eq!(list(&world, View::Roots, 10, None).await.rows.len(), 2);
}

#[tokio::test(start_paused = true)]
async fn archiving_only_the_parent_frees_its_children() {
    let world = World::new().await;
    let root = world.session().await;
    let child = world.create(nested(root)).await.id;
    world.sessions.archive(root, Consent::default(), ArchivedBy::Person).await.unwrap();
    assert_eq!(ids(&list(&world, View::Roots, 10, None).await), [child.get()]);
    world.sessions.nest(child, Some(root), None).await.unwrap_err();
}

#[tokio::test(start_paused = true)]
async fn only_what_never_started_is_deleted() {
    let world = World::new().await;
    let id = world.session().await;
    world.sessions.prewarm(id).await.unwrap();
    let agent = world.fake.next().await;
    settle().await;
    world.sessions.delete(id).await.unwrap();
    settle().await;
    assert!(!agent.is_alive());
    assert!(world.sessions.row(id).await.unwrap_err().has_code("session-gone"));
    assert!(world.sessions.snapshot(id).await.is_err());

    let id = world.session().await;
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    agent.turn("ok").await;
    world.idle(id).await;
    let refused = world.sessions.delete(id).await.unwrap_err();
    assert!(refused.has_code("already-started"));
    world.send(id, "It still works").await;
    agent.turn("ok").await;
}

#[tokio::test(start_paused = true)]
async fn a_fork_is_a_new_conversation_with_the_same_beginning() {
    let world = World::new().await;
    let id = world.session().await;
    let nothing = world.sessions.fork(id, harness::Cut::End, None).await.unwrap_err();
    assert!(nothing.has_code("not-started"));
    world.send(id, "Go").await;
    let mut agent = world.fake.next().await;
    agent.turn("ok").await;
    world.idle(id).await;
    let copy = world.sessions.fork(id, harness::Cut::End, Some("Copy".into())).await.unwrap();
    assert_eq!(
        (copy.name.as_deref(), copy.status, copy.can_delete),
        (Some("Copy"), Status::Done, false)
    );
    let (_, saved) = world.sessions.saved(copy.id).await.unwrap();
    assert_ne!(saved.unwrap().native_id, agent.native_id);
}
