#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod support;

use base::Kind;
use bytes::Bytes;
use files::{Digest, Document, Expected, Removal, Root, Staging, TreePath, Version, What};
use futures_util::StreamExt;
use std::{
    fs,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use support::{Place, at, link_file, link_folder};

fn text(value: &str) -> Bytes {
    Bytes::copy_from_slice(value.as_bytes())
}

#[tokio::test]
async fn saves_exact_bytes_and_reports_what_is_there() {
    let place = Place::new().await;
    place.put("src/é #+.ts", "old\r\n");
    let path = at("/src/é #+.ts");
    let first = place.root.read(&path).await.unwrap();
    let saved =
        place.root.write(&path, text("new\r\n☃\n"), Expected::Digest(first.digest)).await.unwrap();
    assert_eq!(place.get("src/é #+.ts"), "new\r\n☃\n");
    let now = place.root.read(&path).await.unwrap();
    assert_eq!((now.digest, &now.version), (saved.digest, &saved.version));
    assert_eq!(place.root.stat(&path).await.unwrap().version, saved.version);
    // A retry whose first attempt succeeded still names the old contents.
    let again = place.root.write(&path, text("new\r\n☃\n"), Expected::Digest(first.digest)).await;
    assert_eq!(again.unwrap(), saved);
    let folder = place.root.list(&at("src"), None, 10).await.unwrap();
    assert_eq!(folder.entries.len(), 1, "nothing unfinished is left behind");
}

#[tokio::test]
async fn a_change_on_disk_is_a_conflict_and_keeps_both_versions() {
    let place = Place::new().await;
    place.put("file", "original");
    let path = at("file");
    let first = place.root.read(&path).await.unwrap();
    place.put("file", "external");
    let mine = || place.root.write(&path, text("mine"), Expected::Digest(first.digest));
    assert!(mine().await.unwrap_err().has_code("file-conflict"));
    let create = place.root.write(&path, text("mine"), Expected::Nothing).await;
    assert!(create.unwrap_err().has_code("target-exists"));
    fs::remove_file(place.task().join("file")).unwrap();
    assert!(mine().await.unwrap_err().has_code("file-conflict"));
    assert!(place.names().is_empty());
}

#[tokio::test]
async fn of_many_saves_that_expect_the_same_state_exactly_one_wins() {
    let place = Place::new().await;
    place.put("file", "0");
    for round in 0..15 {
        let first = place.root.read(&at("file")).await.unwrap();
        let saves: Vec<_> = (0..8)
            .map(|writer| {
                // Separate grants of the same folder, as separate requests have.
                let folder = place.task();
                let expected = Expected::Digest(first.digest);
                tokio::spawn(async move {
                    let root = Root::open(folder).await.unwrap();
                    let content = text(&format!("{round}-{writer}-{}", "x".repeat(writer * 100)));
                    root.write(&at("file"), content, expected).await
                })
            })
            .collect();
        let mut won = Vec::new();
        for save in saves {
            match save.await.unwrap() {
                Ok(saved) => won.push(saved),
                Err(error) => assert!(error.has_code("file-conflict"), "{error:?}"),
            }
        }
        assert_eq!(won.len(), 1, "round {round}");
        assert_eq!(place.root.read(&at("file")).await.unwrap().digest, won[0].digest);
    }
    let created: Vec<_> = (0..8)
        .map(|writer| {
            let root = place.root.clone();
            tokio::spawn(async move {
                root.write(&at("new"), text(&writer.to_string()), Expected::Nothing).await
            })
        })
        .collect();
    let mut won = 0;
    for save in created {
        match save.await.unwrap() {
            Ok(_) => won += 1,
            Err(error) => assert!(error.has_code("target-exists"), "{error:?}"),
        }
    }
    assert_eq!(won, 1);
    assert_eq!(place.names(), ["file", "new"]);
}

#[tokio::test]
async fn readers_never_see_half_a_save() {
    let place = Place::new().await;
    let whole = |letter: u8| Bytes::from(vec![letter; 300_000]);
    place.put("file", whole(b'a'));
    let stop = Arc::new(AtomicBool::new(false));
    let reader = std::thread::spawn({
        let (stop, path) = (stop.clone(), place.task().join("file"));
        move || {
            let mut reads = 0;
            while !stop.load(Ordering::Relaxed) {
                // On Windows the name can be busy for an instant.
                let Ok(bytes) = fs::read(&path) else { continue };
                assert_eq!(bytes.len(), 300_000);
                assert!(bytes.iter().all(|byte| *byte == bytes[0]));
                reads += 1;
            }
            reads
        }
    });
    let mut digest = Digest::of(&whole(b'a'));
    for letter in (b'b'..=b'z').cycle().take(60) {
        let expected = Expected::Digest(digest);
        digest = place.root.write(&at("file"), whole(letter), expected).await.unwrap().digest;
    }
    stop.store(true, Ordering::Relaxed);
    assert!(reader.join().unwrap() > 0);
}

#[tokio::test]
async fn links_that_leave_are_refused_for_every_operation() {
    let place = Place::new().await;
    place.put("inside.txt", "mine");
    link_folder(&place.outside(), &place.task().join("escape"));
    let (root, secret) = (&place.root, at("escape/secret.txt"));
    let mut refused = vec![
        root.read(&secret).await.unwrap_err(),
        root.stat(&secret).await.unwrap_err(),
        root.stat(&at("escape")).await.unwrap_err(),
        root.list(&at("escape"), None, 10).await.unwrap_err(),
        root.reader(&secret).await.unwrap_err(),
        root.write(&secret, text("x"), Expected::Digest(Digest::of(b"secret"))).await.unwrap_err(),
        root.write(&at("escape/new"), text("x"), Expected::Nothing).await.unwrap_err(),
        root.create_folder(&at("escape/new/deeper")).await.unwrap_err(),
        root.rename(&at("inside.txt"), &at("escape/x")).await.unwrap_err(),
        root.rename(&secret, &at("x")).await.unwrap_err(),
        root.copy(&secret, root, &at("x")).await.unwrap_err(),
        root.copy(&at("inside.txt"), root, &at("escape/x")).await.unwrap_err(),
        root.remove(&secret, Removal::File(Expected::Digest(Digest::of(b"secret"))))
            .await
            .unwrap_err(),
    ];
    refused.retain(|error| error.kind() != Kind::Forbidden);
    assert!(refused.is_empty(), "{refused:?}");
    let listed = root.list(&TreePath::root(), None, 10).await.unwrap();
    assert!(listed.entries.iter().any(|e| e.name == "escape" && e.link && e.kind == What::Other));
    // Removing the link leaves what it led to alone.
    root.remove(&at("escape"), Removal::Tree).await.unwrap();
    assert_eq!(fs::read_to_string(place.outside().join("secret.txt")).unwrap(), "secret");
    assert_eq!(fs::read_dir(place.outside()).unwrap().count(), 1);
    assert_eq!(place.names(), ["inside.txt"]);
}

#[tokio::test]
async fn links_that_stay_inside_work_and_survive_a_save() {
    let place = Place::new().await;
    place.put("real/doc.md", "one");
    link_folder(&place.task().join("real"), &place.task().join("alias"));
    let path = at("alias/doc.md");
    let read = place.root.read(&path).await.unwrap();
    place.root.write(&path, text("two"), Expected::Digest(read.digest)).await.unwrap();
    place.root.write(&at("alias/new.md"), text("n"), Expected::Nothing).await.unwrap();
    assert_eq!((place.get("real/doc.md"), place.get("real/new.md")), ("two".into(), "n".into()));
    let alias = place.root.stat(&at("alias")).await.unwrap();
    assert!(alias.link && alias.kind == What::Folder);

    if link_file(&place.task().join("real/doc.md"), &place.task().join("CLAUDE.md")) {
        let read = place.root.read(&at("CLAUDE.md")).await.unwrap();
        let expected = Expected::Digest(read.digest);
        place.root.write(&at("CLAUDE.md"), text("three"), expected).await.unwrap();
        assert_eq!(place.get("real/doc.md"), "three");
        assert!(fs::symlink_metadata(place.task().join("CLAUDE.md")).unwrap().is_symlink());
        fs::remove_file(place.task().join("real/doc.md")).unwrap();
        let broken = place.root.write(&at("CLAUDE.md"), text("x"), Expected::Nothing).await;
        assert!(broken.unwrap_err().has_code("broken-link"));
    }
}

#[tokio::test]
async fn gits_own_files_stay_closed_under_every_alias() {
    let place = Place::new().await;
    place.put(".git/config", "private");
    link_folder(&place.task().join(".git"), &place.task().join("alias"));
    for path in ["alias/config", "alias"] {
        assert!(place.root.stat(&at(path)).await.unwrap_err().has_code("private-path"), "{path}");
    }
    let entries = place.root.list(&TreePath::root(), None, 10).await.unwrap().entries;
    assert_eq!(
        entries.iter().map(|e| (&*e.name, e.kind)).collect::<Vec<_>>(),
        [("alias", What::Other)]
    );
}

#[cfg(windows)]
#[tokio::test]
async fn windows_spellings_resolve_to_the_real_name_or_are_refused() {
    let place = Place::new().await;
    place.put("Long directory name/File.txt", "x");
    // Another case and, where the volume keeps them, short names are the same file.
    let other = place.root.read(&at("LONG DIRECTORY NAME/file.TXT")).await.unwrap();
    if let Ok(short) = place.root.read(&at("LONGDI~1/File.txt")).await {
        assert_eq!(short.digest, other.digest);
    }
    let other_case = at("LONG directory NAME/FILE.txt");
    let create = place.root.write(&other_case, text("y"), Expected::Nothing).await;
    assert!(create.unwrap_err().has_code("target-exists"));
    // Only the letter case changes.
    let folder = at("Long directory name");
    place
        .root
        .rename(&folder.join("File.txt").unwrap(), &folder.join("file.txt").unwrap())
        .await
        .unwrap();
    let names = place.root.list(&folder, None, 5).await.unwrap().entries;
    assert_eq!(names[0].name, "file.txt");
    // Paths beyond the classic limit work.
    let deep = at(&vec!["a-rather-long-folder-name"; 15].join("/"));
    place.root.create_folder(&deep).await.unwrap();
    let file = deep.join("file").unwrap();
    place.root.write(&file, text("deep"), Expected::Nothing).await.unwrap();
    assert_eq!(&place.root.read(&file).await.unwrap().bytes[..], b"deep");
    place.root.remove(&at("a-rather-long-folder-name"), Removal::Tree).await.unwrap();
}

/// A folder on the way is replaced by a link to the outside and back, as fast as
/// possible, while many requests go through it. Nothing may ever get out.
#[tokio::test(flavor = "multi_thread")]
async fn swapping_a_folder_for_a_link_never_lets_a_request_out() {
    let place = Place::new().await;
    place.put("dir/secret.txt", "public");
    let (task, outside) = (place.task(), place.outside());
    link_folder(&outside, &task.join("link"));
    let stop = Arc::new(AtomicBool::new(false));
    let swapper = std::thread::spawn({
        let (stop, task) = (stop.clone(), task.clone());
        move || {
            // Each step fails while a request holds the folder. Try it again.
            let step = |from: &str, to: &str| {
                let until = Instant::now() + Duration::from_secs(8);
                while let Err(error) = fs::rename(task.join(from), task.join(to)) {
                    assert!(Instant::now() < until, "{from} -> {to}: {error}");
                    std::hint::spin_loop();
                }
            };
            let linger = |micros: u64| {
                let until = Instant::now() + Duration::from_micros(micros);
                while Instant::now() < until {
                    std::hint::spin_loop();
                }
            };
            let mut swaps = 0u64;
            while !stop.load(Ordering::Relaxed) {
                // Uneven pauses, so that a swap lands at every point of a request.
                linger(swaps * 37 % 400);
                step("dir", "aside");
                step("link", "dir");
                linger(swaps * 53 % 200);
                step("dir", "link");
                step("aside", "dir");
                swaps += 1;
            }
            swaps
        }
    });
    let until = Instant::now() + Duration::from_secs(3);
    let requests: Vec<_> = (0..3)
        .map(|n| {
            let (root, task) = (place.root.clone(), task.clone());
            tokio::spawn(async move {
                let (mut served, mut refused) = (0, 0);
                while Instant::now() < until {
                    match root.read(&at("dir/secret.txt")).await {
                        Ok(document) => {
                            assert_eq!(&document.bytes[..], b"public");
                            served += 1;
                        }
                        Err(_) => refused += 1,
                    }
                    let name = format!("new-{n}");
                    let new = at("dir").join(&name).unwrap();
                    if n == 0 && root.write(&new, text("x"), Expected::Nothing).await.is_ok() {
                        let _ = fs::remove_file(task.join("dir").join(&name));
                        let _ = fs::remove_file(task.join("aside").join(&name));
                    }
                }
                (served, refused)
            })
        })
        .collect();
    let (mut served, mut refused) = (0, 0);
    for request in requests {
        let (yes, no) = request.await.unwrap();
        (served, refused) = (served + yes, refused + no);
    }
    stop.store(true, Ordering::Relaxed);
    let swaps = swapper.join().unwrap();
    println!("{swaps} swaps, {served} served, {refused} refused");
    assert_eq!(fs::read_dir(&outside).unwrap().count(), 1, "something was created outside");
    assert!(swaps > 0 && served > 0 && refused > 0);
}

#[tokio::test]
async fn a_replaced_root_is_not_the_folder_that_was_granted() {
    let place = Place::new().await;
    place.put("a", "1");
    fs::rename(place.task(), place.dir.path().join("moved")).unwrap();
    assert!(place.root.stat(&at("a")).await.unwrap_err().has_code("root-changed"));
    // Longer than NTFS hands the creation time of a deleted name to a new one.
    fs::create_dir(place.dir.path().join("other")).unwrap();
    fs::rename(place.dir.path().join("other"), place.task()).unwrap();
    place.put("a", "2");
    assert!(place.root.stat(&at("a")).await.unwrap_err().has_code("root-changed"));
}

#[tokio::test]
async fn a_single_file_grant_reaches_only_that_file() {
    let place = Place::new().await;
    let file = Root::file(place.outside().join("secret.txt")).await.unwrap();
    assert_eq!(&file.read(&TreePath::root()).await.unwrap().bytes[..], b"secret");
    assert!(file.read(&at("secret.txt")).await.is_err());
    assert!(file.write(&at("new"), text("x"), Expected::Nothing).await.is_err());
    assert!(Root::file(place.outside()).await.is_err());
}

#[tokio::test]
async fn pages_through_a_large_folder_without_gaps() {
    let place = Place::new().await;
    for n in 0..525 {
        place.put(&format!("file-{n:04}"), "");
    }
    place.put(".elevenex-save-1", "");
    let (mut names, mut after) = (Vec::new(), None);
    loop {
        let page = place.root.list(&TreePath::root(), after, 100).await.unwrap();
        assert!(page.entries.len() <= 100);
        names.extend(page.entries.into_iter().map(|entry| entry.name));
        after = page.next;
        if after.is_none() {
            break;
        }
    }
    assert_eq!(names, (0..525).map(|n| format!("file-{n:04}")).collect::<Vec<_>>());
}

#[tokio::test]
async fn moves_and_removes_without_replacing_or_losing_anything() {
    let place = Place::new().await;
    place.put("a/file", "1");
    place.put("b", "2");
    let root = &place.root;
    assert!(root.rename(&at("a/file"), &at("b")).await.unwrap_err().has_code("target-exists"));
    assert!(root.rename(&at("a"), &at("a/b")).await.is_err());
    root.rename(&at("a/file"), &at("a/moved")).await.unwrap();
    root.rename(&at("a"), &at("c")).await.unwrap();
    assert_eq!(place.get("c/moved"), "1");
    let empty = root.remove(&at("c"), Removal::EmptyFolder).await.unwrap_err();
    assert!(empty.has_code("folder-not-empty"));
    let stale = Expected::Digest(Digest::of(b"other"));
    assert!(
        root.remove(&at("b"), Removal::File(stale)).await.unwrap_err().has_code("file-conflict")
    );
    let version = root.stat(&at("b")).await.unwrap().version;
    root.remove(&at("b"), Removal::File(Expected::Version(version))).await.unwrap();
    place.put("nested/.git/HEAD", "x");
    let nested = root.remove(&at("nested"), Removal::Tree).await.unwrap_err();
    assert!(nested.has_code("contains-repository"));
    root.remove(&at("c"), Removal::Tree).await.unwrap();
    assert!(
        root.remove(&TreePath::root(), Removal::Tree).await.unwrap_err().has_code("folder-itself")
    );
    assert_eq!(place.names(), ["nested"]);
}

#[tokio::test]
#[cfg(windows)]
async fn a_rename_waiting_for_a_lock_cannot_replace_a_new_destination() {
    use std::os::windows::fs::OpenOptionsExt;
    let place = Place::new().await;
    place.put("from", "before");
    let path = place.task();
    let held = fs::OpenOptions::new().read(true).share_mode(1).open(path.join("from")).unwrap();
    let edit = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(120));
        fs::write(path.join("to"), "mine").unwrap();
        drop(held);
    });
    let result = place.root.rename(&at("from"), &at("to")).await;
    edit.join().unwrap();
    assert!(result.unwrap_err().has_code("target-exists"));
    assert_eq!(place.get("from"), "before");
    assert_eq!(place.get("to"), "mine");
}

#[tokio::test]
#[cfg(windows)]
async fn deleting_a_locked_file_does_not_delete_an_edit_made_while_waiting() {
    use std::os::windows::fs::OpenOptionsExt;
    let place = Place::new().await;
    place.put("file", "before");
    let path = place.task().join("file");
    let held = fs::OpenOptions::new().read(true).share_mode(3).open(&path).unwrap();
    let edit = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(120));
        fs::write(path, "changed while locked").unwrap();
        drop(held);
    });
    let expected = Expected::Digest(Digest::of(b"before"));
    let result = place.root.remove(&at("file"), Removal::File(expected)).await;
    edit.join().unwrap();
    assert!(result.unwrap_err().has_code("file-conflict"));
    assert_eq!(place.get("file"), "changed while locked");
}

#[tokio::test]
async fn a_read_only_file_is_reported_and_kept() {
    let place = Place::new().await;
    place.put("file", "original");
    let path = place.task().join("file");
    let writable = fs::metadata(&path).unwrap().permissions();
    let mut locked = writable.clone();
    locked.set_readonly(true);
    fs::set_permissions(&path, locked).unwrap();
    assert!(place.root.stat(&at("file")).await.unwrap().readonly);
    let expected = Expected::Digest(Digest::of(b"original"));
    let denied = place.root.write(&at("file"), text("changed"), expected).await.unwrap_err();
    assert!(denied.has_code("read-only"), "{denied:?}");
    assert_eq!(place.get("file"), "original");
    fs::set_permissions(&path, writable).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn permissions_survive_a_save_and_a_copy() {
    use std::os::unix::fs::PermissionsExt;
    let place = Place::new().await;
    place.put("script", "old");
    fs::set_permissions(place.task().join("script"), fs::Permissions::from_mode(0o775)).unwrap();
    let expected = Expected::Digest(Digest::of(b"old"));
    place.root.write(&at("script"), text("new"), expected).await.unwrap();
    place.root.copy(&at("script"), &place.root, &at("copy")).await.unwrap();
    for name in ["script", "copy"] {
        let mode = fs::metadata(place.task().join(name)).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o775, "{name}");
    }
}

/// Another program has the file open without letting others replace it.
#[cfg(windows)]
#[tokio::test]
async fn a_briefly_locked_file_is_waited_for_and_a_held_one_is_reported() {
    use std::os::windows::fs::OpenOptionsExt;
    let place = Place::new().await;
    place.put("file", "old");
    let lock =
        || fs::OpenOptions::new().read(true).share_mode(1).open(place.task().join("file")).unwrap();
    let held = lock();
    let release = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(120));
        drop(held);
    });
    let expected = Expected::Digest(Digest::of(b"old"));
    place.root.write(&at("file"), text("new"), expected).await.unwrap();
    release.join().unwrap();
    let held = lock();
    let expected = Expected::Digest(Digest::of(b"new"));
    let busy = place.root.write(&at("file"), text("third"), expected).await.unwrap_err();
    assert_eq!(busy.kind(), Kind::Unavailable, "{busy:?}");
    drop(held);
    assert_eq!((place.get("file"), place.names()), ("new".into(), vec!["file".to_owned()]));
}

#[tokio::test]
async fn large_files_stream_in_ranges_and_never_mix_versions() {
    let place = Place::new().await;
    let bytes: Vec<u8> = (0..9_000_007u32).map(|n| (n % 251) as u8).collect();
    place.put("big.bin", &bytes);
    let path = at("big.bin");
    assert!(bytes.len() as u64 > Document::LIMIT);
    assert!(place.root.read(&path).await.unwrap_err().has_code("file-too-large"));
    let collect = async |range: std::ops::Range<u64>| {
        let mut pieces = place.root.reader(&path).await.unwrap().stream(range);
        let mut all = Vec::new();
        while let Some(piece) = pieces.next().await {
            let piece = piece?;
            assert!(piece.len() <= 256 * 1024);
            all.extend_from_slice(&piece);
        }
        Ok::<_, base::Error>(all)
    };
    assert_eq!(collect(0..u64::MAX).await.unwrap(), bytes);
    assert_eq!(collect(5_000_000..5_300_000).await.unwrap(), bytes[5_000_000..5_300_000]);
    assert!(collect(9_000_007..9_100_000).await.unwrap().is_empty());
    let mut pieces = place.root.reader(&path).await.unwrap().stream(0..u64::MAX);
    pieces.next().await.unwrap().unwrap();
    use std::io::Write;
    fs::OpenOptions::new()
        .append(true)
        .open(place.task().join("big.bin"))
        .unwrap()
        .write_all(b"x")
        .unwrap();
    let mut last = None;
    while let Some(piece) = pieces.next().await {
        last = Some(piece);
    }
    assert!(last.unwrap().unwrap_err().has_code("file-changing"));
}

#[tokio::test]
async fn uploads_appear_complete_or_not_at_all() {
    let place = Place::new().await;
    let staging = Staging::new(place.dir.path().join("uploads"));
    let pieces = |parts: Vec<Result<&'static [u8], std::io::Error>>| {
        futures_util::stream::iter(parts.into_iter().map(|part| part.map(Bytes::from_static)))
    };
    let staged = staging.receive(pieces(vec![Ok(b"abc"), Ok(b"def")]), Some(6), 100).await.unwrap();
    assert_eq!((staged.size, staged.digest), (6, Digest::of(b"abcdef")));
    let version = place.root.put(&at("up.bin"), staged, Expected::Nothing).await.unwrap();
    assert_eq!(place.get("up.bin"), "abcdef");
    // Replacing needs the version the person agreed to replace.
    let next = async || staging.receive(pieces(vec![Ok(b"next")]), None, 100).await.unwrap();
    let stale = Version::parse("0-0-0").unwrap();
    let conflict = place.root.put(&at("up.bin"), next().await, Expected::Version(stale)).await;
    assert!(conflict.unwrap_err().has_code("file-conflict"));
    place.root.put(&at("up.bin"), next().await, Expected::Version(version)).await.unwrap();
    assert_eq!(place.get("up.bin"), "next");

    let broken = pieces(vec![Ok(b"abc"), Err(std::io::Error::other("connection lost"))]);
    assert_eq!(staging.receive(broken, None, 100).await.unwrap_err().kind(), Kind::Unavailable);
    let short = staging.receive(pieces(vec![Ok(b"abc")]), Some(4), 100).await.unwrap_err();
    assert!(short.has_code("upload-incomplete"));
    let long = staging.receive(pieces(vec![Ok(b"abc")]), None, 2).await.unwrap_err();
    assert!(long.has_code("file-too-large"));

    // Cancel once the first chunk was written and the receiver wants the next.
    let (ready, waiting) = tokio::sync::oneshot::channel();
    let stalled = pieces(vec![Ok(b"abc")]).chain(futures_util::stream::once(async move {
        ready.send(()).unwrap();
        std::future::pending().await
    }));
    tokio::select! {
        result = staging.receive(stalled, None, 100) => panic!("unexpected end: {result:?}"),
        ready = waiting => ready.unwrap(),
    }
    assert_eq!(fs::read_dir(place.dir.path().join("uploads")).unwrap().count(), 0);
}

#[tokio::test]
async fn copies_a_folder_to_another_grant_without_following_links() {
    let (from, to) = (Place::new().await, Place::new().await);
    from.put("pack/a/one", "1");
    from.put("pack/two", "22");
    from.put("pack/.git/config", "x");
    link_folder(&from.outside(), &from.task().join("pack/link"));
    let copied = from.root.copy(&at("pack"), &to.root, &at("got/pack")).await.unwrap();
    assert_eq!((copied.files, copied.bytes, copied.skipped), (2, 3, 1));
    assert_eq!((to.get("got/pack/a/one"), to.get("got/pack/two")), ("1".into(), "22".into()));
    assert!(!to.task().join("got/pack/link").exists() && !to.task().join("got/pack/.git").exists());
    let again = from.root.copy(&at("pack"), &to.root, &at("got/pack")).await;
    assert!(again.unwrap_err().has_code("target-exists"));
    assert!(from.root.copy(&at("pack"), &from.root, &at("pack/inner")).await.is_err());
}
