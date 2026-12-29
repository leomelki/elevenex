use super::world::{World, write};
use crate::{BranchSearch, Moved, Phase, StartWith, Watched};
use base::{Topic, WorktreeId};
use git::Combine;
use std::time::Duration;

#[tokio::test]
async fn a_followed_checkout_is_scanned_only_after_a_change() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let task = world.task(repo, "Watch").await;
    let folder = world.root(task.id).await;
    let follow = world.work.follow(task.id).await;
    let (watched, changed) = world.play.watched.lock()[0].clone();
    let Watched::Checkout { root, git_dir, common_dir } = watched else { panic!() };
    assert_eq!(root, folder);
    assert!(git_dir.join("index").exists() && common_dir.join("config").exists());

    let summary = async || world.work.git_summary(task.id).await.unwrap();
    let clean = summary().await;
    assert_eq!((clean.files, clean.branch.as_str()), (0, "watch"));
    write(&folder, "a.txt", "one\nchanged\nthree\n");
    // Nobody has reported the edit yet, so nobody looked.
    assert_eq!(summary().await, clean);
    let mut feed = world.bus.subscribe();
    changed(Moved::Checkout);
    assert_eq!(feed.next().await.unwrap().topic, Topic::Git(task.id));
    let edited = summary().await;
    assert_eq!((edited.files, edited.additions, edited.deletions), (1, 2, 1));
    assert_ne!(edited.changes_revision, clean.changes_revision);
    // HEAD and index are checked every time.
    world.git(&folder, &["commit", "--quiet", "-am", "edit"]);
    assert_eq!((summary().await.files, summary().await.ahead), (0, 1));

    // Same names and counts, other contents.
    write(&folder, "a.txt", "one\nagain\nthree\n");
    changed(Moved::Checkout);
    let first = summary().await.changes_revision;
    write(&folder, "a.txt", "one\nother words\nthree\n");
    changed(Moved::Checkout);
    assert_ne!(summary().await.changes_revision, first);

    // Closing lets go of the folder, and reopening watches the new one.
    world.git(&folder, &["checkout", "--quiet", "a.txt"]);
    world.finish(task.id).await;
    assert!(world.play.watched.lock().is_empty());
    world.work.reopen_task(task.id).await.unwrap();
    world.ready(task.id).await;
    assert_eq!(world.play.watched.lock().len(), 1);
    drop(follow);
    assert!(world.play.watched.lock().is_empty());
}

/// In a large checkout it takes seconds until every folder is watched.
#[tokio::test]
async fn a_checkout_is_shown_before_it_is_watched() {
    let limits = crate::Limits { watch: Duration::from_millis(10), ..World::limits() };
    let world = World::with(limits).await;
    let (repo, _) = world.repo().await;
    let task = world.task(repo, "Watch").await;
    let folder = world.root(task.id).await;
    let slow = world.play.watching.lock().await;
    let _follow = world.work.follow(task.id).await;
    let mut feed = world.bus.subscribe();
    assert_eq!(world.work.git_summary(task.id).await.unwrap().files, 0);
    // Nobody can report this one, so it is found by looking again.
    write(&folder, "a.txt", "changed\n");
    drop(slow);
    assert!(feed.wait(|topic| topic == Topic::Git(task.id)).await.is_some());
    assert_eq!(world.work.git_summary(task.id).await.unwrap().files, 1);
    write(&folder, "b.txt", "unreported\n");
    assert_eq!(world.work.git_summary(task.id).await.unwrap().files, 1, "it is watched");
}

/// Comparisons are kept under this name, so it may never stand for two states.
#[tokio::test]
async fn a_followed_checkout_has_a_name_for_its_state() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let task = world.task(repo, "Watch").await;
    let folder = world.root(task.id).await;
    let state = async || world.work.checkout_state(task.id, &["refs/heads/main"]).await.unwrap();
    assert_eq!(state().await, None, "nobody watches");

    let follow = world.work.follow(task.id).await;
    let changed = world.play.watched.lock()[0].1.clone();
    let mut names = vec![state().await.unwrap()];
    assert_eq!(state().await.as_ref(), names.last());
    let mut other = async |why: &str| {
        let name = state().await.unwrap();
        assert!(!names.contains(&name), "{why}");
        names.push(name);
    };
    write(&folder, "a.txt", "changed\n");
    changed(Moved::Checkout);
    other("a file has changed").await;
    world.git(&folder, &["commit", "--quiet", "-am", "edit"]);
    other("a commit, before anything reports it").await;
    let checkout = world.place(task.id).await;
    let local = world.work.state_of(&checkout, &[]).await.unwrap();
    world.git(&folder, &["update-ref", "refs/heads/main", "HEAD"]);
    other("the base has moved").await;
    assert_eq!(world.work.state_of(&checkout, &[]).await.unwrap(), local);

    // What happens between two watches is seen by neither.
    drop(follow);
    assert_eq!(state().await, None);
    write(&folder, "a.txt", "changed again\n");
    let _follow = world.work.follow(task.id).await;
    let name = state().await.unwrap();
    assert!(!names.contains(&name), "another watch");
}

/// Agents push from a shell, which changes nothing in the checkout itself.
#[tokio::test]
async fn a_push_from_elsewhere_is_noticed() {
    let world = World::new().await;
    let (repo, _, _) = world.cloned().await;
    let task = world.task(repo, "Ship").await;
    let folder = world.root(task.id).await;
    let _follow = world.work.follow(task.id).await;
    let summary = async || world.work.git_summary(task.id).await.unwrap();
    let checkout = world.play.watched.lock()[0].1.clone();
    write(&folder, "b.txt", "new\n");
    world.git(&folder, &["add", "."]);
    world.git(&folder, &["commit", "--quiet", "-m", "one"]);
    checkout(Moved::Checkout);
    assert_eq!((summary().await.ahead, summary().await.upstream), (1, None));

    // The first push names the upstream in the configuration.
    world.git(&folder, &["push", "--quiet", "-u", "origin", "ship"]);
    checkout(Moved::Checkout);
    let pushed = summary().await;
    assert_eq!((pushed.ahead, pushed.upstream.as_deref()), (0, Some("origin/ship")));
    let (place, refs) = world.play.watched.lock()[1].clone();
    let Watched::Refs(refs_folder) = place else { panic!() };
    assert!(refs_folder.join("ship").is_file());

    // Nothing locally was reported yet. A ref-only refresh must not scan
    // these files, even on the first update after discovering the upstream.
    write(&folder, "b.txt", "pending\n");
    world.git(&folder, &["update-ref", "refs/remotes/origin/ship", "HEAD~1"]);
    refs(Moved::Refs);
    let rewound = summary().await;
    assert_eq!((rewound.files, rewound.ahead, rewound.behind), (0, 1, 0));
    assert_eq!(rewound.changes_revision, pushed.changes_revision);
    world.git(&folder, &["update-ref", "-d", "refs/remotes/origin/ship"]);
    assert_eq!(summary().await.ahead, 1, "falls back to the task start");
    world.git(&folder, &["update-ref", "refs/remotes/origin/ship", "HEAD"]);
    assert_eq!(summary().await, pushed, "the upstream was recreated");
    checkout(Moved::Checkout);
    let edited = summary().await;
    assert_eq!(edited.files, 1);
    assert_ne!(edited.changes_revision, pushed.changes_revision);

    write(&folder, "b.txt", "newer\n");
    world.git(&folder, &["commit", "--quiet", "-am", "two"]);
    checkout(Moved::Checkout);
    assert_eq!(summary().await.ahead, 1);
    world.git(&folder, &["push", "--quiet"]);
    let mut feed = world.bus.subscribe();
    refs(Moved::Refs);
    assert_eq!(feed.next().await.unwrap().topic, Topic::Git(task.id));
    assert_eq!(summary().await.ahead, 0);

    // Git packs refs and removes the folder. The next one is watched again.
    refs(Moved::Gone);
    checkout(Moved::Checkout);
    summary().await;
    assert_eq!(world.play.watched.lock().len(), 2);
}

#[tokio::test]
#[cfg(windows)]
async fn a_commit_that_could_not_publish_its_index_says_what_was_saved() {
    use std::os::windows::fs::OpenOptionsExt;
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let task = world.task(repo, "Locked").await;
    let folder = world.root(task.id).await;
    let index = world.git(&folder, &["rev-parse", "--git-path", "index"]);
    let _held = std::fs::File::options().read(true).share_mode(1).open(folder.join(index)).unwrap();
    write(&folder, "a.txt", "saved\n");
    let error = world.work.commit_all(task.id, "Save once".into(), false).await.unwrap_err();
    assert!(error.has_code("commit-saved-index-failed"), "{error:?}");
    assert_eq!(world.git(&folder, &["show", "HEAD:a.txt"]), "saved");
    assert_eq!(world.git(&folder, &["show", ":a.txt"]), "one\ntwo");
}

#[tokio::test]
async fn commits_pushes_and_syncs_from_the_task_bar() {
    let world = World::new().await;
    let (repo, _, seed) = world.cloned().await;
    let task = world.task(repo, "Ship").await;
    let folder = world.root(task.id).await;
    let nothing = world.work.commit_all(task.id, "x".into(), false).await.unwrap_err();
    assert!(nothing.has_code("nothing-to-commit"));

    world.git(&folder, &["mv", "b.txt", "renamed.txt"]);
    write(&folder, "new.txt", "new");
    let mut feed = world.bus.subscribe();
    let committed = world.work.commit_all(task.id, "First".into(), false).await.unwrap();
    assert_eq!((committed.files, committed.ahead, committed.commit_phase), (0, 1, None));
    assert!(feed.wait(|topic| topic == Topic::Git(task.id)).await.is_some());
    assert_eq!(
        world.git(&folder, &["show", "--name-status", "--format=", "HEAD"]),
        "A\tnew.txt\nR100\tb.txt\trenamed.txt"
    );

    let pushed = world.work.push(task.id).await.unwrap();
    assert_eq!((pushed.upstream.as_deref(), pushed.ahead), (Some("origin/ship"), 0));
    // Somebody else goes on with it.
    world.git(&seed, &["fetch", "--quiet"]);
    world.git(&seed, &["checkout", "--quiet", "ship"]);
    world.commit(&seed, "theirs.txt");
    world.git(&seed, &["push", "--quiet"]);
    write(&folder, "mine.txt", "mine");
    let behind = world.work.commit_all(task.id, "Second".into(), true).await.unwrap_err();
    assert!(behind.has_code("commit-saved-push-failed"), "{behind:?}");
    assert_eq!(world.git(&folder, &["log", "-1", "--format=%s"]), "Second");

    let apart = world.work.sync(task.id, Combine::AsConfigured).await.unwrap_err();
    assert!(apart.has_code("diverged"));
    let synced = world.work.sync(task.id, Combine::Rebase).await.unwrap();
    assert_eq!((synced.ahead, synced.behind), (1, 0));
    assert!(folder.join("theirs.txt").exists());
    assert_eq!(world.work.push(task.id).await.unwrap().ahead, 0);

    let writing = world.work.working(task.id, Phase::Writing);
    let shown = world.work.git_summary(task.id).await.unwrap();
    assert_eq!(shown.commit_phase, Some(Phase::Writing));
    drop(writing);
    assert_eq!(world.work.git_summary(task.id).await.unwrap().commit_phase, None);
}

#[tokio::test]
async fn the_task_follows_its_branch() {
    let world = World::new().await;
    let (repo, _) = world.repo().await;
    let task = world.task(repo, "Old name").await;
    let other = world.task(repo, "Other").await;
    let taken = world.work.rename_branch(task.id, "other").await.unwrap_err();
    assert!(taken.has_code("branch-exists") && taken.message().contains("Other"));
    let summary = world.work.rename_branch(task.id, "better").await.unwrap();
    assert_eq!(summary.branch, "better");
    let shown = async |id| world.work.task(id).await.unwrap().branch_name;
    assert_eq!(shown(task.id).await, "better");

    // An agent switches by itself.
    let folder = world.root(other.id).await;
    world.git(&folder, &["checkout", "--quiet", "-b", "by-agent"]);
    let mut feed = world.bus.subscribe();
    world.work.git_summary(other.id).await.unwrap();
    assert_eq!(feed.next().await.unwrap().topic, Topic::Task(other.id));
    assert_eq!(shown(other.id).await, "by-agent");
    // So the name it left is free.
    let next = world.on(repo, "Next", StartWith::Branch("other".into())).await;
    assert_eq!(next.state, crate::State::Ready);
}

#[tokio::test]
async fn the_picker_shows_who_has_a_branch() {
    let world = World::new().await;
    let (repo, root, _) = world.cloned().await;
    for number in 0..30 {
        world.git(&root, &["branch", "--no-track", &format!("local-{number:02}")]);
    }
    world.git(&root, &["push", "--quiet", "origin", "local-01:feature/x"]);
    let task = world.on(repo, "Holder", StartWith::Branch("origin/feature/x".into())).await;
    let search = |text: &str, remote| BranchSearch { text: text.into(), limit: 10, remote };
    let all = world.work.branches(repo, search("", true)).await.unwrap();
    assert_eq!(all.len(), 10);
    assert!(all[0].is_default && all[0].full == "refs/remotes/origin/main");
    assert_eq!(all[0].default_base.as_deref(), Some("refs/remotes/origin/main"));
    // Thirty local ones do not hide the remote ones.
    assert!(all.iter().any(|branch| branch.full.starts_with("refs/heads/")));
    let remote = all.iter().find(|branch| branch.name == "origin/feature/x").unwrap();
    assert_eq!(remote.remote_branch.as_deref(), Some("feature/x"));
    assert_eq!(remote.held_task_name.as_deref(), Some("Holder"));

    let local = world.work.branches(repo, search("feature", false)).await.unwrap();
    assert_eq!(local.len(), 1);
    assert_eq!((local[0].full.as_str(), local[0].current), ("refs/heads/feature/x", false));
    world.finish(task.id).await;
    let free = world.work.branches(repo, search("feature", false)).await.unwrap();
    assert_eq!(free[0].held_task_name, None);

    // The chosen default would fall outside the page in alphabetical order.
    let chosen = world.work.set_default_base(repo, Some("local-27".into())).await.unwrap();
    assert_eq!(chosen.default_base.as_deref(), Some("refs/heads/local-27"));
    let based = world.task(repo, "Based").await;
    assert_eq!(world.place(based.id).await.base_ref, chosen.default_base);
    let first = &world.work.branches(repo, search("", true)).await.unwrap()[0];
    assert_eq!(first.name, "local-27");
    assert!(world.work.set_default_base(repo, Some("nope".into())).await.is_err());
    let unknown = world.work.remove_checkout(repo, WorktreeId::from_row(99)).await;
    assert!(unknown.unwrap_err().has_code("workspace-in-use"));
}
