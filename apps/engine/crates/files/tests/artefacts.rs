#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod support;

use base::{Bus, Kind, SessionId, TaskId, Topic};
use bytes::Bytes;
use files::{Address, Artefacts, Attachments, Digest, Draft, Format, Issue, Source, Staging};
use serde_json::json;
use std::{fs, path::PathBuf};
use store::Store;
use support::{Place, link_folder};

const TASK: TaskId = TaskId::from_row(1);
const SESSION: SessionId = SessionId::from_row(1);
const PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=";

struct Setup {
    place: Place,
    store: Store,
    bus: Bus,
    artefacts: Artefacts,
}

impl Setup {
    async fn new() -> Self {
        let place = Place::new().await;
        let store = Store::open(&place.dir.path().join("data/engine.db")).await.unwrap();
        store
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO project (name, created_at, updated_at) VALUES ('p', 0, 0);
                     INSERT INTO repo (project_id, name, path, common_dir, created_at) VALUES (1, 'r', '/r', '/r/.git', 0);
                     INSERT INTO task (repo_id, name, branch, state, setup, position, created_at, updated_at)
                       VALUES (1, 'one', 'a', 'ready', '{}', 0, 0, 0), (1, 'two', 'b', 'ready', '{}', 0, 0, 0);
                     INSERT INTO session (task_id, harness, created_at, updated_at)
                       VALUES (1, 'codex', 0, 0), (2, 'codex', 0, 0), (1, 'codex', 0, 0);",
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let bus = Bus::new();
        let artefacts =
            Artefacts::new(place.dir.path().join("data/artefacts"), store.clone(), bus.clone());
        Self { place, store, bus, artefacts }
    }
    async fn save(&self, draft: Draft) -> base::Result<files::Artefact> {
        self.artefacts.save(TASK, SESSION, &self.place.root, draft).await
    }
    async fn text(&self, artefact: &files::Artefact, path: Option<&str>) -> String {
        let contents = self.artefacts.contents(artefact, path).await.unwrap();
        String::from_utf8(contents.bytes.to_vec()).unwrap()
    }
    fn saved(&self) -> PathBuf {
        self.place.dir.path().join("data/artefacts/1/saved")
    }
    async fn sql(&self, statement: &'static str) {
        self.store.write(move |db| Ok(db.execute_batch(statement)?)).await.unwrap();
    }
}

fn draft(value: serde_json::Value) -> Draft {
    let mut all = json!({ "id": "benchmark", "title": "Benchmark", "format": "markdown" });
    all.as_object_mut().unwrap().extend(value.as_object().unwrap().clone());
    serde_json::from_value(all).unwrap()
}

#[tokio::test]
async fn revisions_stay_readable_and_a_stale_author_is_refused() {
    let setup = Setup::new().await;
    let mut feed = setup.bus.subscribe();
    let text = "# Overview\n\nFirst\n\n## Results\n\n15 ms";
    let first = setup
        .save(draft(json!({ "content": text, "folder": ["Release"], "entry": true })))
        .await
        .unwrap();
    assert_eq!(
        first.parts.iter().map(|part| &*part.id).collect::<Vec<_>>(),
        ["overview", "results"]
    );
    assert_eq!(feed.next().await.unwrap().topic, Topic::Artefacts(TASK));
    // The same again is the same revision, and no news.
    let again =
        setup.save(draft(json!({ "content": text, "folder": ["Release"], "entry": true }))).await;
    assert_eq!(again.unwrap(), first);

    let update = |content: &str, revision: u32| {
        draft(json!({ "content": content, "expectedRevision": revision, "versionLabel": "New" }))
    };
    let second = setup.save(update("# Second", 1)).await.unwrap();
    assert_eq!((second.revision, second.version_label.as_deref()), (2, Some("New")));
    assert!(setup.save(update("# Stale", 1)).await.unwrap_err().has_code("artefact-conflict"));
    let blind = setup.save(draft(json!({ "content": "# Blind" }))).await.unwrap_err();
    assert!(blind.has_code("artefact-conflict") && blind.message().contains("revision 2"));
    let missing =
        setup.save(draft(json!({ "id": "new", "content": "x", "expectedRevision": 1 }))).await;
    assert!(missing.unwrap_err().has_code("artefact-conflict"));

    let old = setup.artefacts.find(TASK, "benchmark", Some(1)).await.unwrap();
    assert_eq!((setup.text(&old, None).await, old), (text.to_owned(), first));
    assert_eq!(
        setup.artefacts.list(TASK, None).await.unwrap().items,
        std::slice::from_ref(&second)
    );
    let revisions = setup.artefacts.revisions(TASK, "benchmark", None).await.unwrap().items;
    assert_eq!(revisions.iter().map(|item| item.revision).collect::<Vec<_>>(), [2, 1]);
    assert!(setup.artefacts.find(TaskId::from_row(2), "benchmark", None).await.is_err());
}

#[tokio::test]
async fn a_repeated_request_is_carried_out_once() {
    let setup = Setup::new().await;
    let one = || draft(json!({ "content": "# One", "requestId": "r1" }));
    let two = || draft(json!({ "content": "# Two", "expectedRevision": 1, "requestId": "r2" }));
    setup.save(one()).await.unwrap();
    setup.save(two()).await.unwrap();
    // Even after another revision, a late retry gets its own result back.
    assert_eq!(setup.save(one()).await.unwrap().revision, 1);
    assert_eq!(setup.save(two()).await.unwrap().revision, 2);
    let other = draft(json!({ "content": "# Other", "requestId": "r1" }));
    assert!(setup.save(other).await.unwrap_err().has_code("request-reused"));
    let same =
        setup.save(draft(json!({ "content": "# Two", "expectedRevision": 2 }))).await.unwrap();
    assert_eq!(same.revision, 2);
}

#[tokio::test]
async fn only_a_conversation_of_a_ready_task_may_save() {
    let setup = Setup::new().await;
    let save = |task, session| {
        let (task, session) = (TaskId::from_row(task), SessionId::from_row(session));
        setup.artefacts.save(task, session, &setup.place.root, draft(json!({ "content": "x" })))
    };
    assert_eq!(save(1, 2).await.unwrap_err().kind(), Kind::Forbidden);
    assert_eq!(save(1, 99).await.unwrap_err().kind(), Kind::Forbidden);
    setup.sql("UPDATE session SET archived_at = 1 WHERE id = 3").await;
    assert_eq!(save(1, 3).await.unwrap_err().kind(), Kind::Forbidden);
    setup.sql("UPDATE task SET state = 'finishing' WHERE id = 1").await;
    assert!(save(1, 1).await.unwrap_err().has_code("task-not-ready"));
    assert!(!setup.saved().exists());
}

#[tokio::test]
async fn bundles_are_complete_shared_and_confined() {
    let setup = Setup::new().await;
    let place = &setup.place;
    place.put(
        "report/index.html",
        "<a href='pages/detail.html'>More</a><section id=evidence><p>15</p></section>",
    );
    place.put("report/pages/detail.html", "<img src='../absent.png'><h1 id=top>Detail</h1>");
    place.put("report/data.json", "{\"a\":1}");
    place.put("report/logo.png", support::base64(PNG));
    let bundle = |extra: serde_json::Value| {
        let mut all = json!({
            "format": "html", "bundleRoot": "report", "path": "index.html",
            "files": ["pages/detail.html", "data.json", "logo.png"],
            "parts": [{ "id": "evidence", "label": "Evidence" }, { "id": "gone", "label": "Gone" }],
        });
        all.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        draft(all)
    };
    let check =
        setup.artefacts.check(TASK, SESSION, &place.root, &bundle(json!({}))).await.unwrap();
    let found: Vec<_> = check.findings.iter().map(|f| (f.issue, &*f.target)).collect();
    assert_eq!(found, [(Issue::MissingPart, "gone"), (Issue::MissingFile, "absent.png")]);
    assert_eq!(check.files, 4);
    assert!(setup.artefacts.list(TASK, None).await.unwrap().items.is_empty());

    let first = setup.save(bundle(json!({}))).await.unwrap();
    assert_eq!(first.bytes, check.bytes);
    assert_eq!(first.files[0].path, "index.html");
    place.put("report/data.json", "{\"a\":2}");
    let second = setup.save(bundle(json!({ "expectedRevision": 1 }))).await.unwrap();
    assert_eq!(setup.text(&first, Some("data.json")).await, "{\"a\":1}");
    assert_eq!(setup.text(&second, Some("data.json")).await, "{\"a\":2}");
    assert_eq!(fs::read_dir(setup.saved()).unwrap().count(), 5, "unchanged files are stored once");
    let logo = setup.artefacts.contents(&second, Some("logo.png")).await.unwrap();
    assert_eq!(logo.content_type, "image/png");
    assert!(setup.artefacts.contents(&second, Some("../index.html")).await.is_err());

    let read = async |link: &str| {
        let address = Address::parse(link).unwrap();
        setup.artefacts.excerpt(&address, 0).await.unwrap()
    };
    let part = read("elevenex-artefact:1/benchmark@1#evidence").await;
    assert_eq!(part.text.as_deref(), Some("<section id=evidence><p>15</p></section>"));
    assert_eq!((part.part_found, part.part.unwrap().label), (Some(true), "Evidence".into()));
    let page = read("elevenex-artefact:1/benchmark?page=pages/detail.html#later").await;
    assert_eq!(page.part_found, Some(false));
    assert!(page.text.unwrap().contains("Detail"));

    // Nothing outside the checkout, no links out, no hidden files.
    link_folder(&place.outside(), &place.task().join("report/link"));
    fs::write(place.outside().join("x.txt"), "secret").unwrap();
    for extra in [
        json!({ "files": ["../../outside/secret.txt"] }),
        json!({ "files": ["link/x.txt"] }),
        json!({ "files": ["missing.css"] }),
        json!({ "files": ["data.json", "DATA.json"] }),
        json!({ "files": ["logo.exe"] }),
        json!({ "bundleRoot": ".git" }),
        json!({ "path": "data.json", "files": [] }),
    ] {
        assert!(setup.save(bundle(extra.clone())).await.is_err(), "{extra}");
    }
}

#[tokio::test]
async fn every_kind_of_document_is_checked() {
    let setup = Setup::new().await;
    let chart = json!({ "type": "bar", "unit": "ms", "labels": ["A", "B"], "series": [{ "label": "After", "values": [12, 9.5] }] });
    let saved = setup
        .save(draft(json!({ "id": "chart", "format": "chart", "chart": chart })))
        .await
        .unwrap();
    assert_eq!(saved.parts[0].id, "series-0");
    let point = Address::parse("elevenex-artefact:1/chart#point-0-1").unwrap();
    let point = setup.artefacts.excerpt(&point, 0).await.unwrap().point.unwrap();
    assert_eq!((point.label.as_str(), point.value, point.unit.as_deref()), ("B", 9.5, Some("ms")));

    let page = setup
        .save(draft(
            json!({ "id": "page", "format": "html", "title": "A </title>", "body": "<p>Hi</p>" }),
        ))
        .await
        .unwrap();
    let html = setup.text(&page, None).await;
    assert!(
        html.contains("A &lt;/title&gt;</title>")
            && html.contains("<style>")
            && html.contains("<body><p>Hi</p></body>")
    );
    let image = setup
        .save(draft(json!({ "id": "image", "format": "image", "content": PNG })))
        .await
        .unwrap();
    assert_eq!(setup.artefacts.contents(&image, None).await.unwrap().content_type, "image/png");
    let url = format!("data:image/png;base64,{PNG}");
    assert_eq!(
        setup
            .save(draft(json!({ "id": "image", "format": "image", "content": url })))
            .await
            .unwrap()
            .revision,
        1
    );
    let long = "é".repeat(10_000);
    setup.save(draft(json!({ "id": "log", "format": "text", "content": long }))).await.unwrap();
    let (mut read, mut offset) = (String::new(), Some(0));
    while let Some(at) = offset {
        let part = setup
            .artefacts
            .excerpt(&Address::parse("elevenex-artefact:1/log").unwrap(), at)
            .await
            .unwrap();
        read += &part.text.unwrap();
        offset = part.next;
    }
    assert_eq!(read, long);

    setup.place.put("latin.txt", b"caf\xe9");
    setup.place.put("fake.png", "<script>");
    for bad in [
        json!({ "id": "Bad Id", "content": "x" }),
        json!({ "title": "two\nlines", "content": "x" }),
        json!({}),
        json!({ "content": "x", "path": "y" }),
        json!({ "content": "  " }),
        json!({ "body": "x" }),
        json!({ "content": "x", "parts": [{ "id": "a", "label": "A" }] }),
        json!({ "format": "chart", "content": "{}" }),
        json!({ "format": "chart", "chart": { "type": "line", "labels": ["A"], "series": [{ "label": "S", "values": [1, 2] }] } }),
        json!({ "format": "image", "content": "bm8=" }),
        json!({ "format": "image", "path": "fake.png" }),
        json!({ "format": "text", "path": "latin.txt" }),
        json!({ "format": "text", "path": "../outside/secret.txt" }),
        json!({ "format": "text", "content": "x".repeat(512 * 1024 + 1) }),
        json!({ "content": "x", "files": [] }),
    ] {
        let error = setup.save(draft(bad.clone())).await.unwrap_err();
        assert!(
            matches!(error.kind(), Kind::Invalid | Kind::Forbidden | Kind::TooLarge),
            "{bad}: {error:?}"
        );
    }
}

#[tokio::test]
async fn drafts_live_outside_the_checkout_and_are_shared_by_the_task() {
    let setup = Setup::new().await;
    let write = |path: &'static str, text: &'static str, replaces| {
        setup.artefacts.write_draft(
            TASK,
            SESSION,
            path,
            Bytes::from_static(text.as_bytes()),
            replaces,
        )
    };
    let file = write("report/index.html", "<p>One</p>", None).await.unwrap();
    assert_eq!(fs::read_to_string(file.directory.join("report/index.html")).unwrap(), "<p>One</p>");
    assert_eq!(setup.artefacts.drafts(TASK).await.unwrap().path(), file.directory);
    assert!(
        write("report/index.html", "<p>Two</p>", None).await.unwrap_err().has_code("target-exists")
    );
    write("report/index.html", "<p>Two</p>", Some(file.digest)).await.unwrap();
    assert!(write("../x.html", "x", None).await.is_err());
    let managed = json!({ "format": "html", "source": "managed", "path": "report/index.html" });
    let saved = setup.save(draft(managed.clone())).await.unwrap();
    fs::remove_dir_all(file.directory.join("report")).unwrap();
    assert_eq!(setup.text(&saved, None).await, "<p>Two</p>");
    assert_eq!(draft(managed).source, Source::Managed);
    assert_eq!(draft(json!({})).format, Format::Markdown);
}

#[tokio::test]
async fn lists_page_by_page_and_everything_goes_with_the_task() {
    let setup = Setup::new().await;
    for n in 0..34 {
        setup
            .save(draft(json!({ "id": format!("item-{n}"), "content": format!("# {n}") })))
            .await
            .unwrap();
    }
    let first = setup.artefacts.list(TASK, None).await.unwrap();
    assert_eq!((first.items.len(), first.items[0].id.as_str()), (32, "item-33"));
    let second = setup.artefacts.list(TASK, first.next).await.unwrap();
    assert_eq!(second.items.iter().map(|item| &*item.id).collect::<Vec<_>>(), ["item-1", "item-0"]);
    assert_eq!(second.next, None);
    setup.sql("DELETE FROM session WHERE id = 1").await;
    let kept = setup.artefacts.find(TASK, "item-0", None).await.unwrap();
    assert_eq!((kept.session_id, setup.text(&kept, None).await), (None, "# 0".into()));

    let attachments = Attachments::new(
        setup.place.dir.path().join("data/attachments"),
        Staging::new(setup.place.dir.path().join("data/uploads")),
    );
    let body = || futures_util::stream::iter([Ok::<_, std::io::Error>(Bytes::from_static(b"x"))]);
    let gone = attachments.add(SESSION, "a.txt", body(), None).await.unwrap();
    let stays = attachments.add(SessionId::from_row(2), "a.txt", body(), None).await.unwrap();
    setup.artefacts.collect().await.unwrap();
    assert!(setup.saved().exists());
    setup.sql("DELETE FROM task WHERE id = 1").await;
    setup.artefacts.collect().await.unwrap();
    attachments.collect(&setup.store).await.unwrap();
    assert!(!setup.saved().parent().unwrap().exists());
    assert!(!gone.path.exists() && stays.path.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn concurrent_authors_and_leftovers_never_damage_what_is_saved() {
    let setup = Setup::new().await;
    fs::create_dir_all(setup.saved()).unwrap();
    // From an engine that stopped between writing files and recording them.
    let orphan = Digest::of(b"orphan").to_string();
    fs::write(setup.saved().join(&orphan), "orphan").unwrap();
    fs::write(setup.saved().join("new-123"), "half").unwrap();
    // A file cut short by a failing disk is noticed and repaired.
    let shared = Digest::of(b"# shared").to_string();
    fs::write(setup.saved().join(&shared), "# sh").unwrap();
    let saves: Vec<_> = (0..24)
        .map(|n| {
            let (artefacts, root) = (setup.artefacts.clone(), setup.place.root.clone());
            tokio::spawn(async move {
                // Half of them fail, after their files were written.
                let content = if n % 3 == 0 { "# shared".to_owned() } else { format!("# {n}") };
                let id = format!("a{}", n % 6);
                let save = artefacts.save(
                    TASK,
                    SESSION,
                    &root,
                    draft(json!({ "id": id, "content": content })),
                );
                if n % 5 == 0 {
                    // The caller gives up at an arbitrary moment.
                    let _ = tokio::time::timeout(std::time::Duration::from_millis(n), save).await;
                } else {
                    let _ = save.await;
                }
            })
        })
        .collect();
    for save in saves {
        save.await.unwrap();
    }
    let last = setup.save(draft(json!({ "id": "last", "content": "# shared" }))).await.unwrap();
    assert_eq!(setup.text(&last, None).await, "# shared");
    let items = setup.artefacts.list(TASK, None).await.unwrap().items;
    assert_eq!(items.len(), 7);
    for item in &items {
        assert!(setup.text(item, None).await.starts_with("# "));
    }
    assert!(!setup.saved().join(orphan).exists() && !setup.saved().join("new-123").exists());
    // Damage is reported, not served.
    fs::write(setup.saved().join(shared), "# tampered").unwrap();
    assert!(setup.artefacts.contents(&last, None).await.unwrap_err().has_code("artefact-damaged"));
}
