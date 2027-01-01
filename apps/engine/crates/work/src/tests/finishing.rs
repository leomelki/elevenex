use super::world::{SOON, World, new_task, write};
use crate::{Consent, NewTask, Phase, StartWith, State};
use base::SessionId;

const STOP: Consent = Consent { stop: true, apps: None };

#[tokio::test]
async fn a_clean_checkout_goes_back_and_a_dirty_one_stays() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let clean = world.task(repo, "Clean").await;
    let dirty = world.task(repo, "Dirty").await;
    let (a, b) = (world.root(clean.id).await, world.root(dirty.id).await);
    let last = world.commit(&a, "done.txt");
    write(&b, "a.txt", "not committed");
    write(&b, "new.txt", "neither");

    let preview = world.work.close_preview(clean.id).await.unwrap();
    assert_eq!((preview.sessions, preview.unpushed, preview.uncommitted), (1, 1, 0));
    let preview = world.work.close_preview(dirty.id).await.unwrap();
    assert_eq!((preview.unpushed, preview.uncommitted), (0, 2));

    let closed = world.finish(clean.id).await;
    assert!(closed.archived_at.is_some() && closed.kept_workspace.is_none());
    // The branch keeps the work and is free for everybody.
    assert_eq!(world.git(&root, &["rev-parse", "clean"]), last);
    assert_eq!(world.branch(&a), "");
    assert!(world.work.checkout(clean.id).await.unwrap_err().has_code("task-closed"));

    let kept = world.finish(dirty.id).await.kept_workspace.expect("it says that it was kept");
    assert_eq!(kept.path, b);
    assert!(kept.reason.contains('2'), "{kept:?}");
    // It is not given to anybody else, and comes back as it was.
    let other = world.task(repo, "Other").await;
    assert_eq!(world.root(other.id).await, a);
    let third = world.task(repo, "Third").await;
    assert_ne!(world.root(third.id).await, b);
    world.work.reopen_task(dirty.id).await.unwrap();
    let reopened = world.ready(dirty.id).await;
    assert_eq!((world.root(dirty.id).await, reopened.archived_at), (b.clone(), None));
    assert_eq!(std::fs::read_to_string(b.join("new.txt")).unwrap(), "neither");
    assert_eq!(world.branch(&b), "dirty");
}

#[tokio::test]
async fn closing_and_closing_again_does_it_once() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let task = world.task(repo, "Twice").await;
    let close = || world.work.finish_task(task.id, STOP);
    let (a, b) = tokio::join!(close(), close());
    a.unwrap();
    b.unwrap();
    let closed = world.settled(task.id).await;
    assert_eq!(closed.state, State::Finished);
    let again = world.finish(task.id).await;
    assert_eq!(again.archived_at, closed.archived_at);
}

#[tokio::test]
async fn running_work_needs_consent() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let task = world.task(repo, "Busy").await;
    world.play.run(task.id, 2);
    let refused = world.work.finish_task(task.id, Consent::default()).await.unwrap_err();
    assert!(refused.has_code("running-work"));
    assert_eq!(refused.message(), "2 conversations are still running in this task.");
    assert_eq!(world.ready(task.id).await.state, State::Ready);
    assert!(world.play.stopped.lock().is_empty());

    world.work.finish_task(task.id, STOP).await.unwrap();
    assert_eq!(world.settled(task.id).await.state, State::Finished);
    assert!(world.play.stopped.lock().contains(&task.id), "nothing new can start");
}

#[tokio::test]
async fn work_that_begins_at_the_last_moment_is_not_stopped_by_surprise() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let task = world.task(repo, "Race").await;
    // Nothing ran when the person asked, but something does when it is decided.
    *world.play.begins_after.lock() = Some(1);
    let refused = world.work.finish_task(task.id, Consent::default()).await.unwrap_err();
    assert!(refused.has_code("running-work"), "{refused:?}");
    assert_eq!(world.work.task(task.id).await.unwrap().state, State::Ready);
    assert!(world.play.stopped.lock().is_empty());
    world.place(task.id).await;

    // Once it is decided, nothing gets a place to begin in.
    world.stop_at("stopped");
    world.work.finish_task(task.id, STOP).await.unwrap();
    world.reached().await;
    assert!(world.work.checkout(task.id).await.unwrap_err().has_code("task-closing"));
    assert!(world.work.push(task.id).await.unwrap_err().has_code("task-busy"));
}

#[tokio::test]
async fn what_does_not_stop_keeps_its_checkout() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let task = world.task(repo, "Stuck").await;
    let folder = world.root(task.id).await;
    world.play.run(task.id, 1);
    *world.play.stuck.lock() = true;
    world.work.finish_task(task.id, STOP).await.unwrap();
    let issue = world.failed(task.id).await;
    assert!(issue.close_failed && issue.message.contains("does not stop"), "{issue:?}");
    assert_eq!(world.branch(&folder), "stuck");
    // Closing can be tried again, or given up.
    *world.play.stuck.lock() = false;
    world.work.retry_task(task.id, crate::Retry::default()).await.unwrap();
    world.ready(task.id).await;
    world.work.finish_task(task.id, STOP).await.unwrap();
    assert_eq!(world.settled(task.id).await.state, State::Finished);
}

#[tokio::test]
async fn edits_made_while_it_stops_are_kept() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let task = world.task(repo, "Late").await;
    let folder = world.root(task.id).await;
    let late = folder.clone();
    let edit = move || write(&late, "late.txt", "saved on the way out");
    *world.play.while_stopping.lock() = Some(Box::new(edit));
    let kept = world.finish(task.id).await.kept_workspace;
    assert_eq!(kept.map(|kept| kept.path), Some(folder));
}

#[tokio::test]
async fn setup_can_be_called_off() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    // The first one makes a checkout, the others find that one free.
    for point in ["built", "planned", "reserved", "switched", "arrived"] {
        world.stop_at(point);
        let task = world.work.create_task(new_task(repo, point)).await.unwrap();
        world.reached().await;
        world.work.finish_task(task.id, Consent::default()).await.unwrap();
        let closed = world.settled(task.id).await;
        assert_eq!((closed.state, closed.kept_workspace), (State::Finished, None), "{point}");
        // Nothing half-made is left behind.
        assert_eq!(world.count("SELECT count(*) FROM worktree WHERE building = 1").await, 0);
        let rows = world.count("SELECT count(*) FROM worktree").await;
        assert_eq!(i64::try_from(world.worktrees(&root)).unwrap(), rows, "{point}");

        world.stop_at("");
        world.work.reopen_task(task.id).await.unwrap();
        world.ready(task.id).await;
        assert_eq!(world.branch(&world.root(task.id).await), point);
        world.finish(task.id).await;
    }
}

#[tokio::test]
async fn a_paused_rebase_keeps_the_checkout_and_the_branch() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let task = world.task(repo, "Rebase").await;
    let folder = world.root(task.id).await;
    write(&folder, "a.txt", "mine\n");
    world.git(&folder, &["commit", "--quiet", "-am", "mine"]);
    world.git(&folder, &["-c", "sequence.editor=sed -i 1ibreak", "rebase", "-i", "main"]);
    let summary = world.work.git_summary(task.id).await.unwrap();
    assert_eq!(summary.branch, "");
    assert_eq!(world.work.task(task.id).await.unwrap().branch_name, "rebase");
    let kept = world.finish(task.id).await.kept_workspace.unwrap();
    assert!(kept.reason.contains("rebase"), "{kept:?}");
    let holds = world.git(&root, &["worktree", "list"]);
    assert!(holds.contains("detached") || holds.contains("rebase"), "{holds}");
}

#[tokio::test]
async fn reopening_finds_the_branch_wherever_it_is_now() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let task = world.task(repo, "Moved").await;
    world.finish(task.id).await;
    // Somebody went on with it.
    world.git(&root, &["checkout", "--quiet", "moved"]);
    let tip = world.commit(&root, "more.txt");
    world.work.reopen_task(task.id).await.unwrap();
    let issue = world.failed(task.id).await;
    assert_eq!(issue.workspace_path.as_deref(), root.to_str(), "{issue:?}");
    world.git(&root, &["checkout", "--quiet", "main"]);
    world.work.retry_task(task.id, crate::Retry::default()).await.unwrap();
    world.ready(task.id).await;
    let folder = world.root(task.id).await;
    assert_eq!(world.git(&folder, &["rev-parse", "moved"]), tip);
    world.finish(task.id).await;

    // Another task has it.
    let other = world.on(repo, "Other", StartWith::Branch("moved".into())).await;
    assert_eq!(other.state, State::Ready);
    world.work.reopen_task(task.id).await.unwrap();
    let issue = world.failed(task.id).await;
    assert!(issue.can_use_snapshot && issue.message.contains("Other"), "{issue:?}");
}

#[tokio::test]
async fn a_detached_commit_survives_closing() {
    let world = World::new().await;
    let (repo, root) = world.repo().await;
    let task = world.on(repo, "Detached", StartWith::Snapshot("main".into())).await;
    let last = world.commit(&world.root(task.id).await, "only-here.txt");
    world.finish(task.id).await;
    world.task(repo, "Next").await;
    world.git(&root, &["reflog", "expire", "--expire=now", "--all"]);
    world.git(&root, &["gc", "--quiet", "--prune=now"]);
    world.work.reopen_task(task.id).await.unwrap();
    world.ready(task.id).await;
    assert_eq!(world.git(&world.root(task.id).await, &["rev-parse", "HEAD"]), last);
}

#[tokio::test]
async fn a_conversation_can_have_its_task_closed_after_it() {
    let mut world = World::new().await;
    let (repo, _) = world.repo().await;
    let task = world.task(repo, "Own").await;
    let session = world.conversation(task.id).await;
    world.play.busy.lock().insert(session);
    world.play.run(task.id, 1);

    let stranger = SessionId::from_row(99);
    let refused = world.work.finish_after(task.id, stranger, true).await.unwrap_err();
    assert!(refused.has_code("other-task"));
    world.work.finish_after(task.id, session, false).await.unwrap();
    let facts = world.work.task_facts(task.id).await.unwrap();
    assert_eq!(facts.finish_requested_by, Some(session));
    // Taken back before anything happened.
    assert!(world.work.cancel_finish(task.id, session).await.unwrap());
    assert!(!world.work.cancel_finish(task.id, session).await.unwrap());

    world.work.finish_after(task.id, session, false).await.unwrap();
    // A signal that is already out of date: it is working again.
    world.work.conversation_idle(session);
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert_eq!(world.work.task(task.id).await.unwrap().state, State::Ready);

    // The request outlives the engine, and the conversation does not.
    world.restart().await;
    let mut feed = world.bus.subscribe();
    while world.work.task(task.id).await.unwrap().state != State::Finished {
        tokio::time::timeout(SOON, feed.next()).await.unwrap();
    }
    assert!(
        world.work.cancel_finish(task.id, session).await.unwrap_err().has_code("finish-started")
    );
    // Reopening does not bring the request back.
    world.work.reopen_task(task.id).await.unwrap();
    world.ready(task.id).await;
    assert_eq!(world.work.task_facts(task.id).await.unwrap().finish_requested_by, None);
}

#[tokio::test]
async fn other_work_stops_a_scheduled_close() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let task = world.task(repo, "Shared").await;
    let session = world.conversation(task.id).await;
    world.work.finish_after(task.id, session, false).await.unwrap();
    // Somebody begins something in the task before the conversation is done.
    world.play.run(task.id, 1);
    let mut feed = world.bus.subscribe();
    world.work.conversation_idle(session);
    feed.wait(|topic| topic == base::Topic::Task(task.id)).await;
    let facts = world.work.task_facts(task.id).await.unwrap();
    assert_eq!((facts.task.state, facts.finish_requested_by), (State::Ready, None));
    assert!(facts.note.unwrap().contains("1 conversation is still running"));
    // Agreed to, it is stopped.
    world.work.finish_after(task.id, session, true).await.unwrap();
    world.work.conversation_idle(session);
    let mut feed = world.bus.subscribe();
    while world.work.task(task.id).await.unwrap().state != State::Finished {
        tokio::time::timeout(SOON, feed.next()).await.unwrap();
    }
}

#[tokio::test]
async fn a_temporary_task_belongs_to_its_creator_until_a_person_keeps_it() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let creator = SessionId::from_row(7);
    let create = async |name: &str| {
        let new = NewTask { creator: Some(creator), temporary: true, ..new_task(repo, name) };
        let task = world.work.create_task(new).await.unwrap();
        world.ready(task.id).await
    };
    let task = create("Helper").await;
    assert!(task.temporary);
    let close = |id, session| world.work.finish_temporary(id, session);
    let stranger = close(task.id, SessionId::from_row(8)).await.unwrap_err();
    assert!(stranger.has_code("finish-needs-person"));
    world.play.run(task.id, 1);
    assert!(close(task.id, creator).await.unwrap_err().has_code("running-work"));
    world.play.running.lock().clear();
    world.work.save_draft(task.id, "Still writing").await.unwrap();
    assert!(close(task.id, creator).await.unwrap_err().has_code("running-work"));
    world.work.save_draft(task.id, "").await.unwrap();
    let folder = world.root(task.id).await;
    write(&folder, "result.txt", "look at this");
    assert!(close(task.id, creator).await.unwrap_err().has_code("local-changes"));
    std::fs::remove_file(folder.join("result.txt")).unwrap();
    close(task.id, creator).await.unwrap();
    assert_eq!(world.settled(task.id).await.state, State::Finished);

    let kept = create("Kept").await;
    assert!(!world.work.keep_open(kept.id).await.unwrap().temporary);
    assert!(close(kept.id, creator).await.unwrap_err().has_code("finish-needs-person"));
}

#[tokio::test]
async fn only_the_creator_can_resume_a_released_task_as_temporary() {
    let mut world = World::new().await;
    let (repo, _) = world.repo().await;
    let creator = SessionId::from_row(7);
    let new = NewTask { creator: Some(creator), temporary: true, ..new_task(repo, "Review") };
    let id = world.work.create_task(new).await.unwrap().id;
    world.ready(id).await;
    world.work.finish_temporary(id, creator).await.unwrap();
    assert_eq!(world.settled(id).await.state, State::Finished);
    world.restart().await;
    assert!(world.work.reopen_temporary(id, SessionId::from_row(8)).await.is_err());
    world.work.reopen_temporary(id, creator).await.unwrap();
    assert!(world.ready(id).await.temporary);
    world.finish(id).await;
    assert!(world.work.reopen_temporary(id, creator).await.is_err());
    world.work.reopen_task(id).await.unwrap();
    assert!(!world.ready(id).await.temporary);
}

#[tokio::test]
async fn temporary_cleanup_checks_for_edits_after_the_last_writer_finishes() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let creator = SessionId::from_row(7);
    let new = NewTask { creator: Some(creator), temporary: true, ..new_task(repo, "Helper") };
    let id = world.work.create_task(new).await.unwrap().id;
    world.ready(id).await;
    let folder = world.root(id).await;
    let writing = world.work.hold(id).unwrap();
    let last_save = async {
        while world.work.hold(id).is_ok() {
            tokio::task::yield_now().await;
        }
        write(&folder, "late.txt", "look at this");
        drop(writing);
    };
    let close = world.work.finish_temporary(id, creator);
    let (result, ()) =
        tokio::time::timeout(SOON, async { tokio::join!(close, last_save) }).await.unwrap();
    assert!(result.unwrap_err().has_code("local-changes"));
    assert_eq!(world.ready(id).await.state, State::Ready);
}

#[tokio::test]
async fn a_running_commit_is_not_interrupted() {
    let limits = crate::Limits {
        git_action: std::time::Duration::from_millis(100),
        ..crate::Limits::default()
    };
    let world = World::with(limits).await;
    let (repo, _) = world.repo().await;
    let task = world.task(repo, "Commit").await;
    let action = world.work.0.turn(task.id).share().unwrap();
    let _shown = world.work.working(task.id, Phase::Committing);
    let refused = world.work.finish_task(task.id, STOP).await.unwrap_err();
    assert!(refused.has_code("git-running"));
    assert_eq!(world.work.task(task.id).await.unwrap().state, State::Ready);
    drop(action);
    world.work.finish_task(task.id, STOP).await.unwrap();
}
