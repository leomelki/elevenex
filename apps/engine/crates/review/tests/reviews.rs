#![allow(clippy::unwrap_used, clippy::expect_used)]
mod support;

use base::Error;
use review::{FilePage, FilesPage, FilesRead, Place, Reviews};
use serde_json::{Value, json};
use std::time::Duration;
use support::{TASK, World, contract, short};

/// The exact list, however slow this machine is just now.
async fn files(reviews: &Reviews, place: &Place, mut extra: Value) -> Result<FilesPage, Error> {
    extra["exact"] = true.into();
    quick_files(reviews, place, extra).await
}

/// Ask as the server would, and check the reply as the desktop does.
async fn quick_files(reviews: &Reviews, place: &Place, extra: Value) -> Result<FilesPage, Error> {
    let mut read = json!({ "taskId": 1, "comparison": "uncommitted", "offset": 0 });
    read.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    let page = reviews.files(place, &serde_json::from_value(read.clone()).unwrap()).await?;
    contract::files_page(&read, &serde_json::to_value(&page).unwrap());
    Ok(page)
}

async fn file(
    reviews: &Reviews,
    place: &Place,
    page: &FilesPage,
    path: &str,
    extra: Value,
) -> Result<FilePage, Error> {
    let mut read = json!({
        "taskId": 1, "comparison": page.comparison, "revision": page.revision, "path": path, "offset": 0,
    });
    read.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    let found = reviews.file(place, &serde_json::from_value(read.clone()).unwrap()).await?;
    contract::file_page(&read, &serde_json::to_value(&found).unwrap());
    Ok(found)
}

/// `M path +1 -2`, with what else is special about it.
fn names(page: &FilesPage) -> Vec<String> {
    let name = |file: &review::ReviewFile| {
        let status = serde_json::to_value(file.status).unwrap();
        let from = file.old_path.as_ref().map(|from| format!(" from {from}")).unwrap_or_default();
        let marks =
            [(file.binary, " binary"), (file.large, " large"), (file.conflicted, " conflict")];
        let marks: String = marks.iter().filter(|(is, _)| *is).map(|(_, mark)| *mark).collect();
        let status = status.as_str().unwrap();
        format!("{status} {} +{} -{}{from}{marks}", file.path, file.add, file.del)
    };
    page.files.iter().map(name).collect()
}

fn text(page: &FilePage) -> Vec<String> {
    page.lines.iter().map(short).collect()
}

fn numbered(count: usize) -> String {
    (1..=count).map(|n| format!("line {n}\n")).collect()
}

/// A future the server can hold on to.
fn sendable<T: Send>(value: T) -> T {
    value
}

/// Compiles only if a request can run on any thread.
#[allow(dead_code)]
fn every_request_can_move(reviews: &Reviews, turns: &review::Turns, place: &Place) {
    let session = base::SessionId::from_row(1);
    let (file, commit) = (serde_json::from_value(json!({})), serde_json::from_value(json!({})));
    let (selection, reported) = Default::default();
    let read = Default::default();
    drop(sendable(reviews.file(place, &file.unwrap())));
    drop(sendable(reviews.commit_preview(place, &commit.unwrap())));
    drop(sendable(reviews.commit_input(place, &selection, None, String::new())));
    let ask = |_| async { Ok(String::new()) };
    drop(sendable(reviews.commit_message(place, &selection, None, Duration::ZERO, ask)));
    drop(sendable(turns.captured(session, vec![])));
    drop(sendable(turns.page(session, "", vec![], &reported, &read)));
}

#[tokio::test]
async fn tells_the_three_comparisons_apart() {
    let world = World::new().await;
    let reviews = world.reviews();
    world.run(&["checkout", "--quiet", "-b", "task"]);
    world.write("committed.txt", "1\n");
    let head = world.commit("on the branch");
    world.write("dir/b.txt", "changed\n");
    let place = world.place();
    let read = FilesRead {
        task_id: TASK,
        comparison: review::Comparison::Uncommitted,
        offset: 0,
        revision: None,
        query: None,
        // On a busy computer the quick list comes without counts.
        exact: true,
    };
    let page = sendable(reviews.files(&place, &read)).await.unwrap();
    assert_eq!(names(&page), ["M dir/b.txt +1 -1"]);
    assert_eq!((page.branch.as_str(), page.head, page.base), ("task", Some(head), None));

    let last = files(&reviews, &place, json!({ "comparison": "last-commit" })).await.unwrap();
    assert_eq!(names(&last), ["A committed.txt +1 -0"]);
    let branch = files(&reviews, &place, json!({ "comparison": "branch" })).await.unwrap();
    assert_eq!(names(&branch), ["A committed.txt +1 -0", "M dir/b.txt +1 -1"]);
    assert_eq!((branch.base.as_deref(), branch.line_totals.add), (Some("main"), 2));

    // `main` moves on. That is not this branch's work.
    world.run(&["stash", "--quiet"]);
    world.run(&["checkout", "--quiet", "main"]);
    world.write("upstream.txt", "x\n");
    world.commit("upstream");
    world.run(&["checkout", "--quiet", "task"]);
    world.run(&["stash", "pop", "--quiet"]);
    let again = files(&reviews, &place, json!({ "comparison": "branch" })).await.unwrap();
    assert_eq!(names(&again), names(&branch));

    // Without the base branch, from where the task began.
    let start = Some(world.run(&["rev-parse", "main~1"]).parse().unwrap());
    let from_start = Place { base: Some("refs/heads/gone".into()), start, ..place.clone() };
    let page = files(&reviews, &from_start, json!({ "comparison": "branch" })).await.unwrap();
    assert_eq!((page.base, page.total), (start.map(|id: git::Oid| id.to_string()), 2));
    let nothing = Place { base: Some("nonsense".into()), start: None, ..place.clone() };
    let refused = files(&reviews, &nothing, json!({ "comparison": "branch" })).await;
    assert!(refused.unwrap_err().has_code("no-base"));

    // Detached, and before the first commit.
    world.run(&["checkout", "--quiet", "--detach"]);
    assert_eq!(files(&reviews, &place, json!({})).await.unwrap().branch, "");
    world.run(&["checkout", "--quiet", "--orphan", "fresh"]);
    let fresh = files(&reviews, &place, json!({})).await.unwrap();
    assert_eq!((fresh.head, fresh.total), (None, 3));
    let last = files(&reviews, &place, json!({ "comparison": "last-commit" })).await.unwrap();
    assert_eq!((last.head, last.total), (None, 0));
}

#[tokio::test]
async fn compares_again_only_when_the_checkout_has_another_state() {
    let world = World::new().await;
    let reviews = world.reviews();
    world.run(&["checkout", "--quiet", "-b", "task"]);
    world.write("a.txt", "first\n");
    let at = |state: &str| Place { state: Some(state.into()), ..world.place() };
    let branch = || json!({ "comparison": "branch" });
    let list = async |place: &Place, read: Value| files(&reviews, place, read).await.unwrap();
    let (seen, all) = (list(&at("1"), json!({})).await, list(&at("1"), branch()).await);
    assert_eq!((names(&seen), names(&all)), (vec!["M a.txt +1 -5".into()], names(&seen)));

    // Whoever watches has not reported this yet.
    world.write("b.txt", "second\n");
    assert_eq!(list(&at("1"), json!({})).await.revision, seen.revision);
    assert_eq!(list(&at("1"), branch()).await.revision, all.revision);
    assert_eq!(list(&world.place(), json!({})).await.total, 2, "nobody watches");
    // What is compared with matters as well, and only some bases are watched.
    let head = Place { base: Some("refs/heads/task".into()), ..at("1") };
    assert_eq!(list(&head, branch()).await.base.as_deref(), Some("task"));
    let unwatched = Place { base: Some("main".into()), ..at("1") };
    assert_eq!(list(&unwatched, branch()).await.total, 2);
    world.write("c.txt", "third\n");
    assert_eq!(list(&unwatched, branch()).await.total, 3);

    assert_eq!(list(&at("2"), json!({})).await.total, 3);
    assert_eq!(list(&at("2"), branch()).await.total, 3);
}

#[tokio::test]
async fn lists_every_kind_of_change() {
    let world = World::new().await;
    let reviews = world.reviews();
    world.write("old name.txt", numbered(40));
    world.write("gone.txt", "1\n2\n");
    world.write("image.png", b"\0\x01");
    world.write("pointer", "version https://git-lfs.github.com/spec/v1\noid sha256:ab\nsize 10\n");
    let other = world.commit("more").to_string();
    world.run(&["update-index", "--add", "--cacheinfo", &format!("160000,{other},module")]);
    world.run(&["commit", "--quiet", "-m", "module"]);
    std::fs::create_dir(world.path("module")).unwrap();

    std::fs::rename(world.path("old name.txt"), world.path("new name.txt")).unwrap();
    world.write("new name.txt", numbered(40).replace("line 7\n", "line seven\n"));
    world.remove("gone.txt");
    world.write("image.png", b"\0\x01\x02");
    world
        .write("pointer", "version https://git-lfs.github.com/spec/v1\noid sha256:cd\nsize 9999\n");
    world.write("large.txt", "0123456789abcde\n".repeat(200_000));
    let head = world.run(&["rev-parse", "HEAD"]);
    world.run(&["update-index", "--cacheinfo", &format!("160000,{head},module")]);
    let place = world.place();
    let page = files(&reviews, &place, json!({})).await.unwrap();
    let expected = [
        "D gone.txt +0 -2",
        "M image.png +0 -0 binary",
        "A large.txt +0 -0 large",
        "M module +0 -0",
        "R new name.txt +1 -1 from old name.txt",
        "M pointer +0 -0",
    ];
    assert_eq!(names(&page), expected);

    let notice = async |path: &str, extra: Value| {
        file(&reviews, &place, &page, path, extra).await.unwrap().notice.unwrap_or_default()
    };
    assert_eq!(notice("image.png", json!({})).await, "Binary file, 2 bytes → 3 bytes.");
    assert_eq!(notice("pointer", json!({})).await, "Stored with Git LFS, 10 bytes → 9.8 KB.");
    assert!(notice("module", json!({})).await.starts_with("Submodule moved from "));
    assert_eq!(
        notice("large.txt", json!({})).await,
        "This file is large (3.1 MB). Load it to see its changes."
    );
    let forced = file(&reviews, &place, &page, "large.txt", json!({ "forceFileLoad": true }));
    assert_eq!(forced.await.unwrap().next_offset, Some(200));
    let renamed = file(&reviews, &place, &page, "new name.txt", json!({})).await.unwrap();
    assert_eq!((renamed.lines.len(), renamed.gaps.len()), (8, 2));
    assert!(file(&reviews, &place, &page, "nothing.txt", json!({})).await.is_err());

    let found = files(&reviews, &place, json!({ "query": "OLD name" })).await.unwrap();
    assert_eq!((found.total, found.line_totals.add), (1, 1));
}

#[tokio::test]
async fn unfolds_unchanged_lines_and_keeps_to_one_version_of_a_file() {
    let world = World::new().await;
    let reviews = world.reviews();
    world.write("code.rs", format!("fn main() {{\n{}}}\n", numbered(500)));
    world.commit("code");
    let text_now = std::fs::read_to_string(world.path("code.rs")).unwrap();
    world.write("code.rs", text_now.replace("line 250\n", "changed\n"));
    let place = world.place();
    let page = files(&reviews, &place, json!({})).await.unwrap();
    let shown = file(&reviews, &place, &page, "code.rs", json!({})).await.unwrap();
    assert_eq!(shown.lines[0].evidence.as_deref(), Some("@@ -248,7 +248,7 @@ line 246"));
    let gap = shown.gaps[1];
    let context = json!({ "edge": "end", "skip": 20, "count": 20 });
    let extra =
        json!({ "offset": gap.row, "context": context, "fileRevision": shown.file_revision });
    let more = file(&reviews, &place, &page, "code.rs", extra).await.unwrap();
    assert_eq!((more.lines.len(), more.lines[19].new_number), (20, Some(482)));
    let wrong = json!({ "fileRevision": "0".repeat(64) });
    let refused = file(&reviews, &place, &page, "code.rs", wrong).await;
    assert!(refused.unwrap_err().has_code("changes-moved"));
}

#[tokio::test]
async fn a_reader_stays_on_what_they_opened() {
    let world = World::new().await;
    let reviews = world.reviews();
    for n in 0..150 {
        world.write(&format!("many/{n:03}.txt"), "first\n");
    }
    let place = world.place();
    let first = files(&reviews, &place, json!({})).await.unwrap();
    assert_eq!((first.total, first.next_offset), (150, Some(100)));
    // An agent goes on working underneath.
    world.write("many/000.txt", "second\n");
    world.write("many/120.txt", "second\n");
    world.write("another.txt", "x\n");
    world.run(&["gc", "--quiet", "--prune=now"]);
    let rest = json!({ "offset": 100, "revision": first.revision });
    let second = files(&reviews, &place, rest.clone()).await.unwrap();
    assert_eq!((second.files.len(), second.total), (50, 150));
    let old = file(&reviews, &place, &first, "many/120.txt", json!({})).await.unwrap();
    assert_eq!(text(&old), ["+first"]);
    let now = files(&reviews, &place, json!({})).await.unwrap();
    assert_ne!(now.revision, first.revision);
    assert_eq!(now.total, 151);
    let new = file(&reviews, &place, &now, "many/120.txt", json!({})).await.unwrap();
    assert_eq!(text(&new), ["+second"]);

    // After a restart the old versions are not known any more: never a mix.
    let restarted = world.reviews();
    let refused = files(&restarted, &place, rest).await;
    assert!(refused.unwrap_err().has_code("changes-moved"));
    let still = json!({ "offset": 100, "revision": now.revision });
    assert_eq!(files(&restarted, &place, still).await.unwrap().files.len(), 51);
    // A revision is good only for its own checkout and comparison.
    let wrong = json!({ "comparison": "last-commit", "revision": now.revision });
    assert!(files(&reviews, &place, wrong).await.unwrap_err().has_code("changes-moved"));
}

#[tokio::test]
async fn conflicts_and_files_that_cannot_be_read_are_shown_as_such() {
    let world = World::new().await;
    let reviews = world.reviews();
    world.run(&["checkout", "--quiet", "-b", "task"]);
    world.write("a.txt", "ours\n");
    world.commit("ours");
    world.run(&["checkout", "--quiet", "main"]);
    world.write("a.txt", "theirs\n");
    world.commit("theirs");
    world.run(&["checkout", "--quiet", "task"]);
    world.fails(&["merge", "main"]);
    let place = world.place();
    let page = files(&reviews, &place, json!({})).await.unwrap();
    assert!(names(&page)[0].starts_with("M a.txt") && page.files[0].conflicted);
    let shown = file(&reviews, &place, &page, "a.txt", json!({})).await.unwrap();
    assert_eq!(shown.notice.as_deref(), Some("This file has unresolved conflicts."));
    assert!(text(&shown).contains(&"+=======".to_owned()));

    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        world.write("held.txt", "x\n");
        let mut options = std::fs::File::options();
        let options = options.read(true).write(true).share_mode(0);
        let _held = options.open(world.path("held.txt")).unwrap();
        let page = files(&reviews, &place, json!({ "query": "held" })).await.unwrap();
        assert_eq!(names(&page), ["A held.txt +0 -0 large"]);
        let shown = file(&reviews, &place, &page, "held.txt", json!({})).await.unwrap();
        assert!(shown.notice.unwrap().contains("open in another program"));
    }
}

/// Links are ordinary files where the system cannot make them, and Git knows.
#[tokio::test]
async fn links_modes_and_files_that_become_folders() {
    let world = World::with("[core]\n\tsymlinks = false\n").await;
    // `git init` finds out what the system can do and writes that down.
    world.run(&["config", "core.filemode", "false"]);
    let reviews = world.reviews();
    world.write("link", "a.txt");
    world.write("becomes", "file\n");
    world.write("run.sh", "x\n");
    world.run(&["add", "--all"]);
    let target = world.run(&["hash-object", "link"]);
    world.run(&["update-index", "--cacheinfo", &format!("120000,{target},link")]);
    world.run(&["commit", "--quiet", "-m", "more"]);
    world.write("link", "dir/b.txt");
    world.run(&["update-index", "--chmod=+x", "run.sh"]);
    world.remove("becomes");
    world.write("becomes/inside.txt", "x\n");
    let place = world.place();
    let page = files(&reviews, &place, json!({})).await.unwrap();
    assert_eq!(
        names(&page),
        ["D becomes +0 -1", "A becomes/inside.txt +1 -0", "M link +1 -1", "M run.sh +0 -0"]
    );
    let link = file(&reviews, &place, &page, "link", json!({})).await.unwrap();
    assert_eq!(text(&link), ["-a.txt", "+dir/b.txt"]);
    assert!(link.notice.unwrap().starts_with("This is a symbolic link."));
    let mode = file(&reviews, &place, &page, "run.sh", json!({})).await.unwrap();
    assert_eq!(mode.notice.as_deref(), Some("The file is now executable."));
}

#[tokio::test]
async fn a_file_that_became_a_folder_can_be_looked_at_twice() {
    let world = World::new().await;
    let reviews = world.reviews();
    world.remove("a.txt");
    world.write("a.txt/inside", "x\n");
    let place = world.place();
    for _ in 0..3 {
        assert_eq!(files(&reviews, &place, json!({})).await.unwrap().total, 2);
    }
}

#[tokio::test]
async fn cancelled_reads_leave_nothing_behind() {
    let world = World::new().await;
    let reviews = world.reviews();
    world.write("a.txt", "changed\n");
    let place = world.place();
    for wait in [0, 5, 20, 60, 100] {
        let read = files(&reviews, &place, json!({ "comparison": "branch" }));
        let _ = tokio::time::timeout(Duration::from_millis(wait), read).await;
    }
    assert_eq!(files(&reviews, &place, json!({})).await.unwrap().total, 1);
}

#[tokio::test]
async fn thousands_of_new_files_are_listed_before_git_has_read_them() {
    let world = World::new().await;
    let reviews = world.reviews();
    let old = numbered(30);
    world.write("moved.txt", &old);
    world.commit("to be moved");
    world.run(&["checkout", "--quiet", "-b", "task"]);
    world.write("committed.txt", "x\n");
    world.commit("committed");
    world.remove("moved.txt");
    world.write("moved away.txt", &old);
    world.write("a.txt", "one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\n");
    for n in 0..3500 {
        world.write(&format!("many/{n:04}.txt"), "1\n2\n");
    }
    let place = world.place();
    let quick = quick_files(&reviews, &place, json!({ "comparison": "branch" })).await.unwrap();
    if !quick.settling {
        println!("this machine is too fast to see the quick list");
        return;
    }
    // On a busy machine some lines are not counted in time, and are marked.
    let counted = |page: &FilesPage| -> Vec<String> {
        let names = names(page).into_iter().zip(&page.files);
        names.filter(|(_, file)| !file.uncounted).map(|(name, _)| name).collect()
    };
    let listed = |page: &FilesPage, wanted: &[(&str, &str)]| {
        let counted = counted(page);
        for (path, name) in wanted {
            let file = page.files.iter().find(|file| file.path == *path).unwrap();
            assert!(file.uncounted || counted.iter().any(|counted| counted == name), "{name}");
        }
    };
    let expected = [
        ("a.txt", "M a.txt +1 -0"),
        ("committed.txt", "A committed.txt +1 -0"),
        ("many/0000.txt", "A many/0000.txt +2 -0"),
    ];
    listed(&quick, &expected);
    assert_eq!(quick.total, 3504);
    assert_eq!(quick.uncounted, 3504 - counted(&quick).len());
    let last = json!({ "comparison": "branch", "offset": 3500, "revision": quick.revision });
    let last = quick_files(&reviews, &place, last).await.unwrap();
    let expected =
        [("moved away.txt", "A moved away.txt +30 -0"), ("moved.txt", "D moved.txt +0 -30")];
    listed(&last, &expected);
    // The contents wait for the exact versions.
    let one = file(&reviews, &place, &quick, "many/3000.txt", json!({})).await.unwrap();
    assert_eq!(text(&one), ["+1", "+2"]);

    // The quick list leads to the exact one.
    let exact = json!({ "comparison": "branch", "exact": true });
    let read = serde_json::from_value(json!({
        "taskId": 1, "comparison": "branch", "revision": quick.revision, "exact": true,
    }));
    let exact = [
        reviews.files(&place, &read.unwrap()).await.unwrap(),
        quick_files(&reviews, &place, exact).await.unwrap(),
    ];
    assert_eq!(exact[0].revision, exact[1].revision);
    let [_, exact] = exact;
    assert_eq!((exact.settling, exact.uncounted), (false, 0));
    assert_eq!(exact.line_totals.add, 7000 + 1 + 30 + 6);
}
