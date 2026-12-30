#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod support;

use base::Life;
use files::{Changes, Depth, Expected, Root, Watches, Watching};
use std::{
    collections::BTreeSet,
    fs,
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};
use support::{Git, Place, at, commit_all, repository};

struct Setup {
    place: Place,
    git: Arc<Git>,
    life: Life,
    watches: Watches,
}

async fn setup() -> Setup {
    let place = Place::new().await;
    repository(&place);
    place.put(".gitignore", "/node_modules/\n*.log\n/dist/\n");
    place.put("src/main.rs", "fn main() {}");
    place.put("node_modules/pkg/index.js", "x");
    place.put("dist/app.js", "x");
    commit_all(&place);
    let (git, life) = (Arc::new(Git::default()), Life::new());
    let watches = Watches::new(&life, git.clone());
    Setup { place, git, life, watches }
}

/// Collect until everything in `wanted` was reported. Returns all that was.
async fn until(watching: &mut Watching, wanted: &[&str]) -> BTreeSet<String> {
    let mut seen = BTreeSet::new();
    let all = async {
        while !wanted.iter().all(|path| seen.contains(*path)) {
            match watching.next().await.expect("still watched") {
                Changes::Paths(paths) => {
                    seen.extend(paths.into_iter().map(|touched| touched.path.to_string()));
                }
                Changes::Everything => panic!("lost track"),
            }
        }
    };
    let reported = tokio::time::timeout(Duration::from_secs(10), all).await;
    assert!(reported.is_ok(), "wanted {wanted:?}, saw {seen:?}");
    seen
}

async fn is_silent(watching: &mut Watching) -> bool {
    let next = tokio::time::timeout(Duration::from_millis(400), watching.next()).await;
    if let Ok(changes) = &next {
        println!("unexpected {changes:?}");
    }
    next.is_err()
}

#[tokio::test(flavor = "multi_thread")]
async fn reports_what_matters_and_nothing_else() {
    let Setup { place, git, watches, .. } = setup().await;
    let mut first = watches.watch(&place.root, Depth::Checkout).await.unwrap();
    let mut second = watches.watch(&place.root, Depth::Checkout).await.unwrap();
    assert!(!first.is_partial());

    place.put("src/main.rs", "changed");
    assert_eq!(until(&mut first, &["src/main.rs"]).await.len(), 1);
    until(&mut second, &["src/main.rs"]).await;

    // A folder made at once with something deep inside, then used again later.
    place.put("src/new/deep/er/file.rs", "x");
    let mut seen = BTreeSet::new();
    while !seen.iter().any(|path: &String| "src/new/deep/er/file.rs".starts_with(path.as_str())) {
        match first.next().await.unwrap() {
            Changes::Paths(paths) => seen.extend(paths.into_iter().map(|t| t.path.to_string())),
            Changes::Everything => panic!(),
        }
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    first.take().unwrap();
    place.put("src/new/deep/er/later.rs", "x");
    until(&mut first, &["src/new/deep/er/later.rs"]).await;

    // Moved folders are known by their new name only.
    fs::rename(place.task().join("src/new"), place.task().join("src/moved")).unwrap();
    until(&mut first, &["src/new", "src/moved"]).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    first.take().unwrap();
    place.put("src/moved/deep/er/again.rs", "x");
    let seen = until(&mut first, &["src/moved/deep/er/again.rs"]).await;
    assert!(!seen.iter().any(|path| path.starts_with("src/new")), "{seen:?}");

    // Ignored folders, ignored files, Git's own files and unfinished saves.
    assert!(is_silent(&mut first).await);
    for n in 0..300 {
        place.put(&format!("node_modules/pkg/{n}.js"), "x");
    }
    place.put("debug.log", "x");
    place.put("dist/app.js", "y");
    place.put(".git/whatever", "x");
    place.put(".elevenex-save-1", "x");
    assert!(is_silent(&mut first).await);
    let questions = git.questions.load(Ordering::Relaxed);
    place.put("node_modules/pkg/more.js", "x");
    place.put("dist/more.js", "x");
    assert!(is_silent(&mut first).await);
    assert_eq!(git.questions.load(Ordering::Relaxed), questions, "Git was asked already");

    // Unless someone looks at the folder.
    first.show(&at("dist"));
    tokio::time::sleep(Duration::from_millis(300)).await;
    first.take().unwrap();
    place.put("dist/seen.js", "x");
    until(&mut first, &["dist/seen.js"]).await;

    // New rules may bring anything into view.
    place.put(".gitignore", "*.log\n");
    assert_eq!(first.next().await, Some(Changes::Everything));
    tokio::time::sleep(Duration::from_millis(300)).await;
    first.take().unwrap();
    place.put("node_modules/pkg/visible.js", "x");
    until(&mut first, &["node_modules/pkg/visible.js"]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_save_is_reported_as_the_file_that_was_saved() {
    let Setup { place, watches, .. } = setup().await;
    let mut watching = watches.watch(&place.root, Depth::Checkout).await.unwrap();
    let first = place.root.read(&at("src/main.rs")).await.unwrap();
    let bytes = bytes::Bytes::from_static(b"saved");
    place.root.write(&at("src/main.rs"), bytes, Expected::Digest(first.digest)).await.unwrap();
    let seen = until(&mut watching, &["src/main.rs"]).await;
    assert_eq!(seen.len(), 1, "{seen:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn ten_thousand_changes_are_never_lost_silently() {
    let Setup { place, watches, .. } = setup().await;
    let mut watching = watches.watch(&place.root, Depth::Checkout).await.unwrap();
    let task = place.task();
    let started = Instant::now();
    let burst = std::thread::spawn(move || {
        fs::create_dir(task.join("burst")).unwrap();
        for n in 0..10_000 {
            fs::write(task.join("burst").join(format!("{n}.txt")), "x").unwrap();
        }
    });
    let mut seen = BTreeSet::new();
    let (mut everything, mut batches) = (false, 0);
    // Reported in full, or honestly as too much to list.
    while !everything && seen.len() < 10_000 {
        batches += 1;
        match tokio::time::timeout(Duration::from_secs(20), watching.next()).await.unwrap().unwrap()
        {
            Changes::Everything => everything = true,
            Changes::Paths(paths) => {
                everything =
                    paths.iter().any(|t| t.entry && t.path.as_str() == "burst") && !cfg!(windows);
                seen.extend(paths.into_iter().map(|touched| touched.path.to_string()));
            }
        }
    }
    burst.join().unwrap();
    println!(
        "everything={everything} after {} paths in {batches} batches, {:?}",
        seen.len(),
        started.elapsed()
    );
    // And it still works afterwards.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    watching.take().unwrap();
    place.put("src/after.rs", "x");
    until(&mut watching, &["src/after.rs"]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn ends_when_the_folder_is_deleted_or_released() {
    let Setup { place, watches, life, .. } = setup().await;
    let mut watching = watches.watch(&place.root, Depth::Checkout).await.unwrap();
    let mut folder = watches.watch(&place.root, Depth::Folder).await.unwrap();
    watches.release(&place.root).await;
    assert_eq!((watching.next().await, folder.next().await), (None, None));
    // Nothing holds the folder any more: it can be moved, together with its parent.
    fs::rename(place.task(), place.dir.path().join("moved")).unwrap();
    fs::rename(place.dir.path().join("moved"), place.task()).unwrap();
    // The path can be watched again, while old readers still exist.
    let mut again = watches.watch(&place.root, Depth::Checkout).await.unwrap();
    place.put("src/main.rs", "again");
    until(&mut again, &["src/main.rs"]).await;
    // An antivirus may still be reading what was just written.
    for _ in 0..100 {
        if fs::remove_dir_all(place.task()).is_ok() || !place.task().exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let ended = async { while again.next().await.is_some() {} };
    tokio::time::timeout(Duration::from_secs(10), ended)
        .await
        .expect("told that the folder is gone");
    drop((watching, folder, again));
    assert!(life.close(Duration::from_secs(5)).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn watches_a_git_directory_by_name() {
    let Setup { place, watches, .. } = setup().await;
    let root = Root::open(place.task().join(".git")).await.unwrap();
    let mut watching = watches.watch(&root, Depth::Folder).await.unwrap();
    support::git(&place.task(), &["checkout", "-q", "-b", "other"]);
    until(&mut watching, &["HEAD"]).await;
}
