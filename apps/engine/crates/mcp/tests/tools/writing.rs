use crate::world::World;
use serde_json::{Value, json};

#[tokio::test(flavor = "multi_thread")]
async fn a_document_is_checked_saved_and_read() {
    let world = World::new().await;
    let guide = world.call("artefact_format_guide", json!({ "example": "walkthrough" })).await;
    let mut draft: Value = guide["arguments"].clone();
    draft["checkOnly"] = true.into();
    assert_eq!(world.call("save_task_artefact", draft.clone()).await["findings"], json!([]));
    draft["checkOnly"] = false.into();
    let saved = world.call("save_task_artefact", draft.clone()).await;
    assert_eq!(saved["revision"], 1);
    let link = saved["link"].as_str().unwrap().to_owned();
    assert!(link.starts_with("[Cache review](elevenex-artefact:"), "{link}");
    let read = world.call("read_artefact", json!({ "link": link })).await;
    assert!(read["text"].as_str().unwrap().contains("Stale replies"));

    draft["title"] = "Cache, again".into();
    assert!(world.refused("save_task_artefact", draft.clone()).await.1.contains("revision"));
    draft["expectedRevision"] = 1.into();
    assert_eq!(world.call("save_task_artefact", draft).await["revision"], 2);
    let versions = world.call("list_artefacts", json!({ "id": "cache-review" })).await;
    assert_eq!(versions["artefacts"].as_array().unwrap().len(), 2);
    let old = json!({ "id": "cache-review", "revision": 1 });
    assert_eq!(world.call("read_artefact", old).await["title"], "Cache review");
}

#[tokio::test(flavor = "multi_thread")]
async fn every_example_in_the_guide_can_be_saved() {
    let world = World::new().await;
    for example in ["decision", "benchmark", "walkthrough", "diagram", "interactive"] {
        let guide = world.call("artefact_format_guide", json!({ "example": example })).await;
        let saved = world.call("save_task_artefact", guide["arguments"].clone()).await;
        assert_eq!(saved["revision"], 1, "{example}");
    }
    assert_eq!(
        world.call("list_artefacts", json!({})).await["artefacts"].as_array().unwrap().len(),
        5
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn drafts_become_pages_and_pictures_are_shown() {
    let world = World::new().await;
    let page =
        json!({ "path": "demo/index.html", "content": "<h1>Hi</h1><img src=dot.png alt=dot>" });
    let written = world.call("write_artefact_file", page.clone()).await;
    assert_eq!(written["path"], "demo/index.html");
    // Repeating it is fine, but nothing is replaced by accident.
    world.call("write_artefact_file", page).await;
    let other = json!({ "path": "demo/index.html", "content": "Other" });
    world.refused("write_artefact_file", other.clone()).await;
    let mut replace = other;
    replace["replaces"] = written["digest"].clone();
    world.call("write_artefact_file", replace).await;
    let dot = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    let picture = json!({ "path": "demo/dot.png", "content": dot, "base64": true });
    world.call("write_artefact_file", picture).await;
    let save = json!({ "id": "demo", "title": "Demo", "format": "html", "source": "managed",
                       "bundleRoot": "demo", "path": "index.html", "files": ["dot.png"] });
    world.call("save_task_artefact", save).await;
    let read = world.call("read_artefact", json!({ "id": "demo" })).await;
    assert_eq!(read["files"], json!(["dot.png"]), "{read}");

    let image = json!({ "id": "dot", "title": "Dot", "format": "image", "content": dot });
    world.call("save_task_artefact", image).await;
    let read = json!({ "name": "read_artefact", "arguments": { "id": "dot" } });
    let answer = world.ask(world.me, &world.body("tools/call", read)).await;
    let shown = &answer["result"]["content"][1];
    assert_eq!((&shown["type"], &shown["mimeType"]), (&json!("image"), &json!("image/png")));
    assert_eq!(shown["data"], dot);

    let chart = json!({ "id": "c", "title": "C", "format": "chart",
                        "chart": { "type": "bar", "labels": ["a"], "series": [{ "label": "s", "values": [1, 2] }] } });
    let (code, message) = world.refused("save_task_artefact", chart).await;
    assert_eq!(code, "invalid-arguments");
    assert!(message.contains("one value per label"), "{message}");
}
