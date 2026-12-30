#![allow(clippy::unwrap_used, clippy::expect_used)]
mod support;

use base::Error;
use review::{CommitPreview, Part, Place, Reviews, Selected, Selection};
use serde_json::{Value, json};
use std::time::Duration;
use support::{World, contract};

async fn preview(reviews: &Reviews, place: &Place, extra: Value) -> Result<CommitPreview, Error> {
    let mut read =
        json!({ "taskId": 1, "includeUnstaged": true, "excluded": [], "includedSecrets": [] });
    read.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    let read_as = serde_json::from_value(read.clone()).unwrap();
    let page = reviews.commit_preview(place, &read_as).await?;
    contract::commit_preview(&read, &serde_json::to_value(&page).unwrap());
    Ok(page)
}

/// `M path +1 -2 staged secrets`
fn names(preview: &CommitPreview) -> Vec<String> {
    let name = |file: &review::CommitFile| {
        let status = serde_json::to_value(file.status).unwrap();
        let staged = if file.staged { " staged" } else { "" };
        let secret = if file.flag.is_some() { " secrets" } else { "" };
        format!(
            "{} {} +{} -{}{staged}{secret}",
            status.as_str().unwrap(),
            file.path,
            file.add,
            file.del
        )
    };
    preview.items.iter().map(name).collect()
}

fn everything() -> Selection {
    Selection { include_unstaged: true, ..Selection::default() }
}

async fn commit(
    world: &World,
    reviews: &Reviews,
    selection: &Selection,
    revision: &str,
) -> Result<(), Error> {
    let input =
        reviews.commit_input(&world.place(), selection, Some(revision), "message".into()).await?;
    let worktree = world.git.worktree(&world.root).await.unwrap();
    let turn = worktree.repository().exclusive("Testing", Duration::from_secs(20)).await.unwrap();
    worktree.commit(&turn, input).await.map(drop)
}

#[tokio::test]
async fn commits_what_was_chosen_and_leaves_the_rest_as_it_was() {
    let world = World::new().await;
    let reviews = world.reviews();
    world.write("keep.txt", "original\n");
    world.commit("keep");
    world.write("a.txt", "one\ntwo\nthree\nfour\nfive\nsix\n");
    world.write("keep.txt", "staged\n");
    world.write("new.txt", "1\n2\n3\n");
    world.write(".env", "TOKEN=x\n");
    world.run(&["add", "keep.txt"]);
    world.write("keep.txt", "staged\nand edited\n");
    let place = world.place();
    let page = preview(&reviews, &place, json!({})).await.unwrap();
    assert_eq!(
        names(&page),
        ["A .env +1 -0 secrets", "M keep.txt +2 -1 staged", "A new.txt +3 -0", "M a.txt +1 -0"]
    );
    assert_eq!((page.total, page.matches, page.unstaged), (4, 4, 4));
    let selected = Selected { files: 3, add: 6, del: 1, staged: 1, unstaged: 2, uncounted: 0 };
    assert_eq!(page.selected, selected, "without the secret");

    // Only what is staged, as it is staged.
    let staged = preview(&reviews, &place, json!({ "includeUnstaged": false })).await.unwrap();
    assert_eq!(names(&staged)[0], "M keep.txt +1 -1 staged");
    let selected = Selected { files: 1, add: 1, del: 1, staged: 1, unstaged: 0, uncounted: 0 };
    assert_eq!(staged.selected, selected);

    let found = json!({ "query": "TXT", "excluded": ["keep.txt"], "includedSecrets": [".env"] });
    let found = preview(&reviews, &place, found).await.unwrap();
    assert_eq!((found.matches, found.total, found.selected.files), (3, 4, 3));

    let selection = Selection { excluded: vec!["keep.txt".into()], ..everything() };
    commit(&world, &reviews, &selection, &page.revision).await.unwrap();
    assert_eq!(world.run(&["show", "--pretty=", "--name-only", "HEAD"]), "a.txt\nnew.txt");
    assert_eq!(world.run(&["show", ":keep.txt"]), "staged", "what was staged stays staged");
    assert_eq!(world.run(&["status", "--porcelain"]), "MM keep.txt\n?? .env");

    let page = preview(&reviews, &place, json!({})).await.unwrap();
    commit(&world, &reviews, &Selection::default(), &page.revision).await.unwrap();
    assert_eq!(world.run(&["show", "HEAD:keep.txt"]), "staged");
    assert_eq!(std::fs::read(world.path("keep.txt")).unwrap(), b"staged\nand edited\n");
}

#[tokio::test]
async fn a_preview_is_kept_while_nothing_moves_but_a_commit_looks_again() {
    let world = World::new().await;
    let reviews = world.reviews();
    world.write("a.txt", "one\n");
    let at = |state: &str| Place { state: Some(state.into()), ..world.place() };
    let seen = preview(&reviews, &at("1"), json!({})).await.unwrap();
    world.write("b.txt", "two\n");
    let same = preview(&reviews, &at("1"), json!({})).await.unwrap();
    assert_eq!((same.revision, same.total), (seen.revision, 1));
    assert_eq!(preview(&reviews, &at("2"), json!({})).await.unwrap().total, 2);

    // Without a preview, what is there now is meant and not what was last seen.
    world.write("c.txt", "three\n");
    let all = reviews.commit_input(&at("2"), &everything(), None, "all".into()).await.unwrap();
    assert_eq!(all.files.len(), 3);
}

#[tokio::test]
async fn commits_some_blocks_of_a_file() {
    let world = World::new().await;
    let reviews = world.reviews();
    let numbered: String = (1..=30).map(|n| format!("{n}\n")).collect();
    world.write("n.txt", &numbered);
    world.write("other.txt", "x\n");
    world.commit("numbers");
    let edited = numbered.replace("\n5\n", "\nfive\n").replace("\n25\n", "\n25\nmore\n");
    world.write("n.txt", &edited);
    world.write("other.txt", "y\n");
    let place = world.place();
    // The lines are chosen where they are read.
    let read = |revision: Option<&str>| json!({ "taskId": 1, "comparison": "uncommitted", "revision": revision, "path": "n.txt" });
    let list = serde_json::from_value(read(None)).unwrap();
    let list = reviews.files(&place, &list).await.unwrap();
    let file = serde_json::from_value(read(Some(&list.revision))).unwrap();
    let file = reviews.file(&place, &file).await.unwrap();
    let added = file.lines.iter().find(|line| line.text == "more").unwrap();
    assert_eq!(added.block, Some(1));

    let part = |path: &str, blocks: Vec<usize>| Part {
        path: path.into(),
        file_revision: file.file_revision.clone(),
        blocks,
    };
    let selection = Selection {
        excluded: vec!["other.txt".into()],
        parts: vec![part("n.txt", vec![1])],
        ..everything()
    };
    let json = json!({
        "excluded": ["other.txt"],
        "parts": [{ "path": "n.txt", "fileRevision": file.file_revision, "blocks": [1] }],
    });
    let page = preview(&reviews, &place, json).await.unwrap();
    assert_eq!((page.selected.files, page.selected.add, page.selected.del), (1, 1, 0));
    commit(&world, &reviews, &selection, &page.revision).await.unwrap();
    let committed = numbered.replace("\n25\n", "\n25\nmore\n");
    assert_eq!(world.run(&["show", "HEAD:n.txt"]), committed.trim_end());
    assert_eq!(std::fs::read_to_string(world.path("n.txt")).unwrap(), edited);

    // No block leaves the file out. A block that is not there, a file that
    // moved on or one without blocks is refused.
    let page = preview(&reviews, &place, json!({})).await.unwrap();
    for (parts, code) in [
        (vec![part("n.txt", vec![0])], "changes-moved"),
        (vec![part("gone.txt", vec![0])], "changes-moved"),
    ] {
        let selection = Selection { parts, ..everything() };
        let refused = commit(&world, &reviews, &selection, &page.revision).await;
        assert!(refused.unwrap_err().has_code(code));
    }
    let selection = Selection { parts: vec![part("other.txt", vec![])], ..everything() };
    commit(&world, &reviews, &selection, &page.revision).await.unwrap();
    assert_eq!(world.run(&["status", "--porcelain"]), " M other.txt");
}

#[tokio::test]
async fn a_change_only_in_the_index_stays_selectable_in_the_same_preview() {
    let world = World::new().await;
    let reviews = world.reviews();
    let place = world.place();
    world.write("dir/b.txt", "staged\n");
    world.run(&["add", "dir/b.txt"]);
    world.write("dir/b.txt", "b\n");
    world.write("new.txt", "on disk\n");
    let disk = preview(&reviews, &place, json!({})).await.unwrap();
    assert_eq!(names(&disk), ["A new.txt +1 -0"]);
    let query = json!({ "includeUnstaged": false, "revision": disk.revision });
    let staged = preview(&reviews, &place, query).await.unwrap();
    assert_eq!(names(&staged), ["M dir/b.txt +1 -1 staged", "A new.txt +1 -0"]);
    commit(&world, &reviews, &Selection::default(), &staged.revision).await.unwrap();
    assert_eq!(world.run(&["show", "HEAD:dir/b.txt"]), "staged");
    assert_eq!(std::fs::read(world.path("dir/b.txt")).unwrap(), b"b\n");
}

#[tokio::test]
async fn a_staged_selection_is_checked_under_the_git_lock() {
    let world = World::new().await;
    let reviews = world.reviews();
    let place = world.place();
    let head = world.run(&["rev-parse", "HEAD"]);
    world.write("a.txt", "reviewed\n");
    world.run(&["add", "a.txt"]);
    let page = preview(&reviews, &place, json!({ "includeUnstaged": false })).await.unwrap();
    let input = reviews
        .commit_input(&place, &Selection::default(), Some(&page.revision), "x".into())
        .await
        .unwrap();
    world.write("a.txt", "not reviewed\n");
    world.run(&["add", "a.txt"]);
    let worktree = world.git.worktree(&world.root).await.unwrap();
    let turn = worktree.repository().exclusive("Testing", Duration::from_secs(20)).await.unwrap();
    let error = worktree.commit(&turn, input).await.unwrap_err();
    assert!(error.has_code("changes-moved"), "{error:?}");
    assert_eq!(world.run(&["rev-parse", "HEAD"]), head);
    assert_eq!(world.run(&["show", ":a.txt"]), "not reviewed");
}

#[tokio::test]
async fn nothing_is_committed_that_was_not_seen() {
    let world = World::new().await;
    let reviews = world.reviews();
    let place = world.place();
    let head = world.run(&["rev-parse", "HEAD"]);
    world.write("a.txt", "seen\n");
    world.write("other.txt", "x\n");
    world.run(&["add", "other.txt"]);
    let page = preview(&reviews, &place, json!({})).await.unwrap();
    world.write("a.txt", "seen\nand not seen\n");
    let refused = commit(&world, &reviews, &everything(), &page.revision).await;
    assert!(refused.unwrap_err().has_code("changes-moved"));
    // The edit does not concern a commit without that file.
    let without = Selection { excluded: vec!["a.txt".into()], ..everything() };
    reviews.commit_input(&place, &without, Some(&page.revision), "x".into()).await.unwrap();
    // The index moved on.
    world.run(&["add", "a.txt"]);
    let refused = commit(&world, &reviews, &Selection::default(), &page.revision).await;
    assert!(refused.unwrap_err().has_code("changes-moved"));
    // Known neither here nor from the checkout.
    let unknown = "0".repeat(64);
    let refused = commit(&world, &reviews, &everything(), &unknown).await;
    assert!(refused.unwrap_err().has_code("changes-moved"));
    let nothing = Selection { excluded: vec!["a.txt".into(), "other.txt".into()], ..everything() };
    let refused = reviews.commit_input(&place, &nothing, None, "x".into()).await;
    assert!(refused.err().unwrap().has_code("nothing-to-commit"));
    assert_eq!(world.run(&["rev-parse", "HEAD"]), head);

    // Another engine, or this one restarted, finds the same preview again.
    let page = preview(&reviews, &place, json!({})).await.unwrap();
    commit(&world, &world.reviews(), &everything(), &page.revision).await.unwrap();
    assert_eq!(world.run(&["show", "HEAD:a.txt"]), "seen\nand not seen");
}

#[tokio::test]
async fn counting_more_files_preserves_the_order_of_an_open_preview() {
    let world = World::new().await;
    let reviews = world.reviews();
    let place = world.place();
    // Too many to measure up front. Opening a filtered page must not move
    // its entries across the cursor of the original list.
    for n in 0..3001 {
        world.write(&format!("many/{n:04}.txt"), if n == 3000 { "x\ny\nz\n" } else { "x\n" });
    }
    let first = preview(&reviews, &place, json!({})).await.unwrap();
    let filter = json!({ "query": "3000", "revision": first.revision });
    let measured = preview(&reviews, &place, filter).await.unwrap();
    assert_eq!(names(&measured), ["A many/3000.txt +3 -0"]);
    let next = json!({ "cursor": first.next_cursor, "revision": first.revision });
    let second = preview(&reviews, &place, next).await.unwrap();
    assert_eq!(names(&second)[0], "A many/0100.txt +1 -0");
    assert_eq!(first.revision, second.revision);
}

#[tokio::test]
async fn pages_through_many_files_and_refuses_conflicts() {
    let world = World::new().await;
    let reviews = world.reviews();
    let place = world.place();
    for n in 0..230 {
        world.write(&format!("many/{n:03}.txt"), "x\n".repeat(n + 1));
    }
    let first = preview(&reviews, &place, json!({})).await.unwrap();
    assert_eq!(names(&first)[0], "A many/229.txt +230 -0", "the largest first");
    assert_eq!((first.total, first.next_cursor.as_deref()), (230, Some("100")));
    let last = json!({ "cursor": "200", "revision": first.revision });
    let last = preview(&reviews, &place, last).await.unwrap();
    assert_eq!((last.items.len(), last.next_cursor), (30, None));
    assert_eq!(last.selected.add, 230 * 231 / 2);
    assert!(preview(&reviews, &place, json!({ "cursor": "999" })).await.is_err());

    world.commit("many");
    world.run(&["checkout", "--quiet", "-b", "task", "HEAD~1"]);
    world.write("many/000.txt", "ours\n");
    world.commit("ours");
    world.fails(&["merge", "main"]);
    let page = preview(&reviews, &place, json!({ "query": "000" })).await.unwrap();
    assert!(names(&page)[0].starts_with("U many/000.txt"));
    let refused = commit(&world, &reviews, &everything(), &page.revision).await;
    assert!(refused.unwrap_err().has_code("conflicts"));
}

#[tokio::test]
async fn asks_for_a_message_with_what_matters() {
    let world = World::new().await;
    let reviews = world.reviews();
    world.commit("feat(core): a style of its own");
    world.write("a.txt", "one\ntwo\nthree\nfour\nfive\nsix\n");
    world.write("generated.txt", "noise\n".repeat(100_000));
    world.write(".env", "TOKEN=hush\n");
    let place = world.place();
    let selection = Selection { included_secrets: vec![".env".into()], ..everything() };
    let soon = Duration::from_secs(20);
    let ask = |request: String| async move {
        assert!(request.contains("feat(core): a style of its own"));
        assert!(request.contains("+six") && request.contains("- .env (new)"));
        assert!(!request.contains("hush"), "the contents of a secret are nobody's business");
        assert!(request.len() < 32_000, "{}", request.len());
        Ok("```\nfeat: count to six\n```".to_owned())
    };
    let message = reviews.commit_message(&place, &selection, None, soon, ask).await.unwrap();
    assert_eq!(message, "feat: count to six");

    let never = |_| std::future::pending();
    let late = reviews.commit_message(&place, &selection, None, Duration::from_millis(500), never);
    assert!(late.await.unwrap_err().has_code("no-message"));
    let empty = |_| async { Ok(" \n".to_owned()) };
    let empty = reviews.commit_message(&place, &selection, None, soon, empty).await;
    assert!(empty.unwrap_err().has_code("no-message"));
}
