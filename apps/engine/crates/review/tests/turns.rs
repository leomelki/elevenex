#![allow(clippy::unwrap_used, clippy::expect_used)]
mod support;

use base::SessionId;
use review::{ChangesRead, FileStatus};
use session::TurnObserver;
use std::time::Duration;
use support::{World, ended, lines, page, seen};

#[tokio::test]
async fn shows_the_net_change_from_a_dirty_start() {
    let world = World::new().await;
    let turns = world.turns().await;
    world.write("a.txt", "one\ntwo\nthree\nfour\nfive\nbefore\n");
    world.write("staged.txt", "staged\n");
    world.run(&["add", "staged.txt"]);
    world.write("new.txt", "new\n");
    let long: String = (0..40).map(|n| format!("line {n}\n")).collect();
    world.write("moves.txt", &long);

    let seen = world
        .during(&turns, "t1", || {
            world.write("a.txt", "one\n2\nthree\nfour\nfive\nbefore\n");
            world.write("new.txt", "new\nand more\n");
            world.write("undone.txt", "x\n");
            world.remove("undone.txt");
            world.remove("staged.txt");
            world.remove("moves.txt");
            world.write("moved.txt", long.replace("line 7\n", "line seven\n"));
            world.write("image", b"\0\x01");
            // A file becomes a folder.
            world.remove("dir/b.txt");
            world.write("dir/b.txt/inside", "x\n");
        })
        .await;
    assert_eq!(
        seen.files,
        [
            "M a.txt +1 -1",
            "D dir/b.txt +0 -1",
            "A dir/b.txt/inside +1 -0",
            "A image +0 -0",
            "D moves.txt +0 -0",
            "A moved.txt +1 -1",
            "M new.txt +1 -0",
            "D staged.txt +0 -1",
        ]
    );
    assert_eq!((seen.notice.as_str(), seen.shared), ("", false));
    assert_eq!(
        lines(&turns, "t1", "a.txt").await,
        [" one", "-two", "+2", " three", " four", " five"]
    );
    assert_eq!(lines(&turns, "t1", "moves.txt").await, ["Renamed to moved.txt."]);
    assert_eq!(lines(&turns, "t1", "image").await, ["Binary file, 2 bytes."]);
    // Neither the index nor any ref was touched.
    assert_eq!(world.run(&["for-each-ref", "--format=%(refname)"]), "refs/heads/main");
    assert_eq!(world.run(&["diff", "--cached", "--name-only"]), "staged.txt");
}

#[tokio::test]
async fn a_turn_that_changed_nothing_says_so() {
    let world = World::new().await;
    let turns = world.turns().await;
    world.write("a.txt", "dirty\n");
    let quiet = world.during(&turns, "t1", || {}).await;
    assert!(quiet.files.is_empty() && quiet.notice.is_empty());
    // Committing what was there before changes no file.
    let committed = world
        .during(&turns, "t2", || {
            world.commit("all");
        })
        .await;
    assert!(committed.files.is_empty() && committed.notice.is_empty());
    let page = page(&turns, "t1", ChangesRead::default()).await;
    assert_eq!((page.summary.total, page.next_offset), (0, None));
}

#[tokio::test]
async fn is_kept_when_git_forgets_everything() {
    let world = World::new().await;
    let turns = world.turns().await;
    world.write("a.txt", "draft\n");
    let turn = world.turn(1, "t1");
    turns.before(turn.clone()).await;
    let forget = || {
        world.run(&["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"]);
        world.run(&["gc", "--quiet", "--prune=now"]);
    };
    forget();
    world.write("a.txt", "draft\nfinal\n");
    turns.after(turn, ended("t1")).await;
    forget();
    let _ = std::fs::remove_dir_all(world.path(".git/elevenex"));
    assert_eq!(seen(&turns, 1, "t1").await.files, ["M a.txt +1 -0"]);
    assert_eq!(lines(&turns, "t1", "a.txt").await, [" draft", "+final"]);
}

#[tokio::test]
async fn commits_and_branches_made_by_the_turn() {
    let world = World::new().await;
    let turns = world.turns().await;
    let seen = world
        .during(&turns, "t1", || {
            world.write("a.txt", "committed\n");
            world.commit("work");
            world.run(&["checkout", "--quiet", "-b", "other"]);
            world.write("later.txt", "x\n");
            world.commit("more work");
            world.run(&["commit", "--quiet", "--amend", "-m", "reworded"]);
        })
        .await;
    assert_eq!(seen.files, ["M a.txt +1 -5", "A later.txt +1 -0"]);
    assert_eq!(seen.notice, "");

    // Files of another branch are not the agent's work, its edits there are.
    world.run(&["checkout", "--quiet", "main"]);
    let seen = world
        .during(&turns, "t2", || {
            world.run(&["checkout", "--quiet", "other"]);
            world.write("later.txt", "x\ny\n");
        })
        .await;
    assert_eq!(seen.files, ["M later.txt +1 -0"]);

    // There and back again, with work committed before leaving.
    world.commit("later");
    let seen = world
        .during(&turns, "t3", || {
            world.write("back.txt", "x\n");
            world.commit("before leaving");
            world.run(&["checkout", "--quiet", "main"]);
            world.run(&["checkout", "--quiet", "other"]);
        })
        .await;
    assert_eq!(seen.files, ["A back.txt +1 -0"]);
}

/// `main` with an upstream commit that changes `a.txt` and adds `theirs.txt`,
/// and `task` with a commit of its own.
fn diverge(world: &World) {
    let numbered: String = (1..=30).map(|n| format!("{n}\n")).collect();
    world.write("a.txt", &numbered);
    world.commit("numbers");
    world.run(&["checkout", "--quiet", "-b", "task"]);
    world.write("a.txt", numbered.replace("\n15\n", "\ntask\n"));
    world.write("task.txt", "task\n");
    world.commit("task work");
    world.run(&["checkout", "--quiet", "main"]);
    world.write("a.txt", numbered.replace("\n2\n", "\nupstream\n"));
    world.write("theirs.txt", "theirs\n");
    world.write("dir/b.txt", "upstream b\n");
    world.commit("upstream work");
    world.run(&["checkout", "--quiet", "task"]);
}

fn edit(world: &World, from: &str, to: &str) {
    let text = std::fs::read_to_string(world.path("a.txt")).unwrap();
    assert!(text.contains(from));
    world.write("a.txt", text.replace(from, to));
}

#[tokio::test]
async fn a_rebase_does_not_make_upstream_work_the_agents() {
    let mut world = World::new().await;
    diverge(&world);
    world.move_to_worktree("task");
    let turns = world.turns().await;
    let seen = world
        .during(&turns, "t1", || {
            // The same file as upstream and the branch before changed.
            edit(&world, "\n28\n", "\nagent\n");
            world.write("mine.txt", "mine\n");
            world.commit("agent work");
            world.run(&["rebase", "--quiet", "main"]);
            edit(&world, "\n29\n", "\nagent too\n");
            world.write("theirs.txt", "theirs\nand mine\n");
        })
        .await;
    assert_eq!(seen.files, ["M a.txt +2 -2", "A mine.txt +1 -0", "M theirs.txt +1 -0"]);
    assert_eq!(seen.notice, "");
    let shown = lines(&turns, "t1", "a.txt").await;
    assert!(!shown.iter().any(|line| line.contains("upstream") || line.contains("task")));

    // Up to date already, and nothing else done.
    let idle = world
        .during(&turns, "t2", || drop(world.run(&["rebase", "--quiet", "--autostash", "main"])));
    assert!(idle.await.files.is_empty());
}

/// `git pull --rebase` after the branch was squashed into upstream.
#[tokio::test]
async fn a_pull_that_drops_and_squashes_commits() {
    let world = World::new().await;
    diverge(&world);
    let turns = world.turns().await;
    world.run(&["checkout", "--quiet", "main"]);
    world.run(&["merge", "--quiet", "--squash", "task"]);
    world.run(&["commit", "--quiet", "-m", "task work, squashed"]);
    world.run(&["checkout", "--quiet", "task"]);
    let seen = world
        .during(&turns, "t1", || {
            world.write("mine.txt", "mine\n");
            world.commit("agent work");
            world.run(&["branch", "--quiet", "--set-upstream-to=main"]);
            world.run(&["pull", "--quiet", "--rebase"]);
        })
        .await;
    assert_eq!(seen.files, ["A mine.txt +1 -0"], "{seen:?}");
}

#[tokio::test]
async fn a_merge_or_pull_is_not_the_agents_work_either() {
    let world = World::new().await;
    diverge(&world);
    let turns = world.turns().await;
    let merged = world
        .during(&turns, "t1", || {
            world.write("mine.txt", "mine\n");
            world.commit("agent work");
            world.run(&["merge", "--quiet", "--no-edit", "main"]);
        })
        .await;
    assert_eq!(merged.files, ["A mine.txt +1 -0"]);
    assert_eq!(merged.notice, "");

    world.run(&["checkout", "--quiet", "main"]);
    let forwarded = world
        .during(&turns, "t2", || {
            world.run(&["merge", "--quiet", "--ff-only", "task"]);
            world.write("task.txt", "task\nmine\n");
        })
        .await;
    assert_eq!(forwarded.files, ["M task.txt +1 -0"]);
    world.commit("mine");

    // Taking over a branch as it is somewhere else.
    world.run(&["checkout", "--quiet", "-b", "stale", "main~3"]);
    let reset =
        world.during(&turns, "t3", || drop(world.run(&["reset", "--quiet", "--hard", "main"])));
    assert!(reset.await.files.is_empty());
    // Throwing away a commit is something the agent did.
    world.write("extra.txt", "x\n");
    world.commit("extra");
    let undone =
        world.during(&turns, "t4", || drop(world.run(&["reset", "--quiet", "--hard", "HEAD~1"])));
    assert_eq!(undone.await.files, ["D extra.txt +0 -1"]);
}

#[tokio::test]
async fn an_unfinished_rebase_or_merge_shows_only_the_conflict() {
    let mut world = World::new().await;
    diverge(&world);
    world.move_to_worktree("task");
    edit(&world, "\n2\n", "\ntask two\n");
    world.commit("conflicting");
    world.write("waiting.txt", "x\n");
    world.commit("not replayed yet");
    let turns = world.turns().await;
    let rebase = world.during(&turns, "t1", || world.fails(&["rebase", "main"])).await;
    assert_eq!(rebase.files.len(), 1, "{rebase:?}");
    assert!(rebase.files[0].starts_with("M a.txt"));
    assert!(rebase.notice.contains("A rebase is still in progress."));
    // Going on brings back what waited, which nobody wrote just now.
    let resumed = world
        .during(&turns, "t1b", || {
            world.write("a.txt", "resolved\n");
            world.run(&["add", "a.txt"]);
            world.run(&["rebase", "--continue"]);
        })
        .await;
    assert_eq!(resumed.files.len(), 1, "{resumed:?}");
    assert!(resumed.files[0].starts_with("M a.txt") && resumed.notice.is_empty());
    world.run(&["reset", "--quiet", "--hard", "ORIG_HEAD"]);
    let merge = world.during(&turns, "t2", || world.fails(&["merge", "main"])).await;
    assert_eq!(merge.files.len(), 1, "{merge:?}");
    assert!(merge.notice.contains("A merge is still in progress."));
    // The next turn resolves it.
    let resolved = world
        .during(&turns, "t3", || {
            world.write("a.txt", "resolved\n");
            world.commit("merged");
        })
        .await;
    assert_eq!(resolved.files.len(), 1, "{resolved:?}");
    assert_eq!(resolved.notice, "");
}

#[tokio::test]
async fn overlapping_turns_are_marked_as_shared() {
    let world = World::new().await;
    let turns = world.turns().await;
    let (first, second) = (world.turn(1, "first"), world.turn(2, "second"));
    turns.before(first.clone()).await;
    world.write("first.txt", "1\n");
    turns.before(second.clone()).await;
    world.write("second.txt", "2\n");
    turns.after(first, ended("first")).await;
    turns.after(second, ended("second")).await;
    let (first, second) = (seen(&turns, 1, "first").await, seen(&turns, 2, "second").await);
    assert_eq!(first.files, ["A first.txt +1 -0", "A second.txt +1 -0"]);
    assert_eq!(second.files, ["A second.txt +1 -0"], "its own beginning");
    assert!(first.shared && second.shared);

    // One after the other share nothing.
    let alone = world.during(&turns, "alone", || world.write("x.txt", "x\n")).await;
    assert!(!alone.shared);
}

#[tokio::test]
async fn a_late_beginning_is_said_not_guessed() {
    let world = World::new().await;
    let turns = world.turns().await;
    world.write("already.txt", "x\n");
    // The conversation did not wait long enough: not at all, and not until Git
    // had looked at the files.
    for (id, waited) in [("t0", Duration::ZERO), ("t1", Duration::from_millis(5))] {
        let turn = world.turn(1, id);
        let _ = tokio::time::timeout(waited, turns.before(turn.clone())).await;
        world.write("during.txt", id);
        turns.after(turn, ended(id)).await;
        let seen = seen(&turns, 1, id).await;
        if seen.files.is_empty() {
            assert!(seen.notice.contains("not saved in time"), "{seen:?}");
        } else {
            // On a fast disk Git needs less than that, and then the answer is right.
            assert!(!waited.is_zero(), "{seen:?}");
            assert_eq!(seen.files, ["M during.txt +1 -1"]);
        }
    }
    // What it learned while nobody waited does not harm the next one.
    let next = world.during(&turns, "t2", || world.write("next.txt", "x\n")).await;
    assert_eq!(next.files, ["A next.txt +1 -0"]);
}

#[tokio::test]
async fn a_turn_the_engine_did_not_survive() {
    let world = World::new().await;
    let turns = world.turns().await;
    turns.before(world.turn(1, "lost")).await;
    world.write("half.txt", "x\n");
    drop(turns);
    // The prompt had become this item.
    world
        .store
        .write(|db| {
            db.execute(
                "INSERT INTO prompt (id, session_id, position, state, digest, origin, item_id, created_at)
                 VALUES ('lost', 1, 0, 'accepted', '', 'person', 'lost-item', 0)",
                [],
            )?;
            Ok(())
        })
        .await
        .unwrap();
    let mut feed = world.bus.subscribe();
    let turns = world.turns().await;
    let told = feed.wait(|topic| topic == base::Topic::Changes(SessionId::from_row(1)));
    tokio::time::timeout(Duration::from_secs(20), told).await.unwrap();
    let seen = seen(&turns, 1, "lost").await;
    assert_eq!(seen.files, ["A half.txt +1 -0"]);
    assert!(seen.notice.contains("Elevenex stopped during this turn"));
}

#[tokio::test]
async fn reads_pages_searches_and_refuses_an_old_revision() {
    let world = World::new().await;
    let turns = world.turns().await;
    let many = world
        .during(&turns, "t1", || {
            for n in 0..250 {
                world.write(&format!("many/{n:03}.txt"), "x\n");
            }
            world.write("long.txt", "line\n".repeat(1000));
        })
        .await;
    assert_eq!(many.files.len(), 100);
    let first = page(&turns, "t1", ChangesRead::default()).await;
    assert_eq!((first.summary.total, first.next_offset), (251, Some(100)));
    assert_eq!(first.summary.line_totals.unwrap().add, 1250);
    let read = ChangesRead {
        path: Some("many/220.txt".into()),
        revision: Some(first.revision.clone()),
        ..Default::default()
    };
    let there = page(&turns, "t1", read).await;
    assert_eq!((there.offset, there.next_offset), (200, None));
    assert!(there.summary.files.iter().any(|file| file.path == "many/220.txt"));
    let read = ChangesRead { query: Some("22".into()), ..Default::default() };
    let found = page(&turns, "t1", read).await;
    assert_eq!((found.summary.total, found.summary.line_totals), (12, None));
    assert!(found.summary.files.iter().all(|file| file.status == FileStatus::Added));

    let (mut offset, mut count) = (Some(0), 0);
    while let Some(line_offset) = offset {
        let read = ChangesRead { path: Some("long.txt".into()), line_offset, ..Default::default() };
        let content = page(&turns, "t1", read).await.content.unwrap();
        count += content.lines.len();
        offset = content.next_offset;
    }
    assert_eq!(count, 1000);

    let session = SessionId::from_row(1);
    let stale = ChangesRead { revision: Some("0".repeat(64)), ..Default::default() };
    let runs = vec![support::item("t1")];
    let refused = turns.page(session, "t1", runs, &Default::default(), &stale).await;
    assert!(refused.unwrap_err().has_code("changes-moved"));
}

#[tokio::test]
async fn line_endings_and_encodings() {
    let world = World::with("[core]\n\tautocrlf = true\n").await;
    let turns = world.turns().await;
    world.write("latin.txt", b"caf\xe9\nsame\n");
    world.write("raw.bin.txt", "one\r\ntwo\r\n");
    world.write(".gitattributes", "raw.bin.txt -text\n");
    world.commit("encodings");
    let seen = world
        .during(&turns, "t1", || {
            // Git stores this without the carriage returns.
            world.write("a.txt", "one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\n");
            world.write("latin.txt", b"caf\xe8\nsame\n");
            world.write("raw.bin.txt", "one\ntwo\n");
        })
        .await;
    assert_eq!(seen.files, ["M a.txt +1 -0", "M latin.txt +1 -1", "M raw.bin.txt +2 -2"]);
    assert_eq!(lines(&turns, "t1", "latin.txt").await, ["-café", "+cafè", " same"]);
    let read = ChangesRead { path: Some("raw.bin.txt".into()), ..Default::default() };
    let content = page(&turns, "t1", read).await.content.unwrap();
    assert_eq!(content.notice.unwrap(), "Line endings changed from CRLF to LF.");
}
