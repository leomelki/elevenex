//! Changes as the tools of each agent describe them, in the shapes the
//! adapters pass on.
#![allow(clippy::unwrap_used, clippy::expect_used)]
mod support;

use base::SessionId;
use harness::{Json, ToolCall, ToolResult, tool::classify};
use review::{Captured, ChangesRead, Reported, Source};
use serde_json::{Value, json};
use session::TurnObserver;
use std::path::Path;
use support::{World, contract, ended, files, item, short};

fn call(id: &str, name: &str, input: Value, detail: Value) -> (ToolCall, ToolResult) {
    let tool = classify(name, input);
    let call = ToolCall {
        call_id: id.into(),
        kind: tool.kind,
        title: tool.title.as_ref().into(),
        name: name.into(),
        input: Json::from_value(&tool.input),
        agent: None,
    };
    let result = ToolResult {
        call_id: id.into(),
        text: "done".into(),
        failed: false,
        images: vec![],
        execution: None,
        detail: (!detail.is_null()).then(|| Json::from_value(&detail)),
    };
    (call, result)
}

const ROOT: &str = if cfg!(windows) { r"C:\work\repo" } else { "/work/repo" };

fn reported(calls: &[(ToolCall, ToolResult)]) -> Reported {
    Reported::new(calls.iter().map(|(call, result)| (call, result)), Path::new(ROOT))
}

fn check(name: &str, input: Value, detail: Value, expected: &[&str]) {
    let reported = reported(&[call("1", name, input, detail)]);
    let summary = reported.summary();
    contract::summary(&serde_json::to_value(&summary).unwrap(), 200);
    assert_eq!(files(&summary), expected, "{name}");
}

#[test]
fn reads_what_each_agent_reports() {
    let path = Path::new(ROOT).join("src").join("a.rs");
    let path = path.to_str().unwrap();
    // Claude Code: a patch for an edit, an empty one for a new file.
    let patch = json!([{ "oldStart": 3, "oldLines": 2, "newStart": 3, "newLines": 3, "lines": [" x", "-a", "+b", "+c"] }]);
    let edit = json!({ "file_path": path, "old_string": "a", "new_string": "b\nc" });
    check(
        "Edit",
        edit,
        json!({ "filePath": path, "structuredPatch": patch }),
        &["M src/a.rs +2 -1"],
    );
    let write = json!({ "file_path": path, "content": "1\n2\n" });
    check("Write", write.clone(), json!({ "structuredPatch": [] }), &["A src/a.rs +2 -0"]);
    check("Write", write, Value::Null, &["M src/a.rs +2 -0"]);
    let notebook = json!({ "notebook_path": "n.ipynb", "new_source": "x = 1\ny = 2" });
    check("NotebookEdit", notebook, Value::Null, &["M n.ipynb +2 -0"]);
    // Codex: contents for new and deleted files, patches for others.
    let changes = json!({ "changes": [
        { "path": path, "kind": "add", "diff": "1\n2\n3\n", "diffFormat": "content" },
        { "path": "b.rs", "kind": "delete", "diff": "@@ odd\n", "diffFormat": "content" },
        { "path": "c.rs", "kind": "update", "diff": "@@ -1 +1 @@\n-x\n+y\n", "movePath": "d.rs" },
    ] });
    let expected = ["A src/a.rs +3 -0", "D b.rs +0 -1", "D c.rs +0 -0", "A d.rs +1 -1"];
    check("file_changes", changes, Value::Null, &expected);
    // OpenCode: a patch for one file, a list for several.
    let diff = "Index: a.rs\n--- a.rs\n+++ a.rs\n@@ -1,1 +1,2 @@\n x\n+y\n";
    let edit = json!({ "filePath": path, "oldString": "x", "newString": "x\ny" });
    check(
        "edit",
        edit,
        json!({ "diff": diff, "filediff": { "file": path } }),
        &["M src/a.rs +1 -0"],
    );
    let several = json!({ "files": [
        { "filePath": path, "type": "add", "patch": "@@ -0,0 +1 @@\n+x\n" },
        { "filePath": "b.rs", "type": "move", "movePath": "c.rs", "patch": "@@ -1 +1 @@\n-x\n+y\n" },
    ] });
    let expected = ["A src/a.rs +1 -0", "D b.rs +0 -0", "A c.rs +1 -1"];
    check("apply_patch", json!({ "patchText": "*** Begin Patch\n" }), several, &expected);
    // Models' own patch format, when nothing else is known.
    let patch = "*** Begin Patch\n*** Add File: new.rs\n+1\n+2\n*** Update File: b.rs\n*** Move to: c.rs\n@@ fn x\n a\n-b\n+c\n*** Delete File: d.rs\n*** End Patch";
    let expected = ["A new.rs +2 -0", "D b.rs +0 -0", "A c.rs +1 -1", "D d.rs +0 -0"];
    check("apply_patch", json!({ "input": patch }), Value::Null, &expected);
    // Pi and Antigravity: replacements.
    let edits = json!({ "path": "a.rs", "edits": [
        { "old_string": "a\nb\nc", "new_string": "a\nB\nc" }, { "old_string": "x", "new_string": "" },
    ] });
    check("edit", edits, Value::Null, &["M a.rs +1 -2"]);
    // Anything else changes nothing we know of.
    check("Bash", json!({ "command": "rm a" }), Value::Null, &[]);
    check("Edit", json!({}), Value::Null, &[]);
    check("Edit", json!("nonsense"), json!([1, 2]), &[]);
}

#[test]
fn adds_up_the_calls_of_a_turn() {
    let edit = |id: &str, from: &str, to: &str| {
        call(
            id,
            "Edit",
            json!({ "file_path": "a.rs", "old_string": from, "new_string": to }),
            Value::Null,
        )
    };
    let mut failed = edit("3", "y", "z\nz");
    failed.1.failed = true;
    let twice = reported(&[edit("1", "x", "y"), edit("2", "y", "z"), failed]);
    assert_eq!(files(&twice.summary()), ["M a.rs +2 -2"]);
    // Written and removed again by the same turn.
    let add = json!({ "changes": [{ "path": "t", "kind": "add", "diff": "x\n" }] });
    let remove = json!({ "changes": [{ "path": "t", "kind": "delete", "diff": "x\n" }] });
    let calls = [call("1", "patch", add, Value::Null), call("2", "patch", remove, Value::Null)];
    assert!(reported(&calls).is_empty());

    // A recreation is a new change, after the intervening edits.
    let [add, remove] = calls;
    let calls = [add.clone(), remove, edit("3", "x", "y"), add];
    assert_eq!(files(&reported(&calls).summary()), ["M a.rs +1 -1", "A t +1 -0"]);
}

#[tokio::test]
async fn stands_in_where_the_checkout_was_not_compared() {
    let world = World::new().await;
    let turns = world.turns().await;
    let session = SessionId::from_row(1);
    let outside = if cfg!(windows) { "D:/notes.md" } else { "/notes.md" };
    let edit = |id: &str, path: &str| {
        call(
            id,
            "Edit",
            json!({ "file_path": path, "old_string": "one", "new_string": "1" }),
            Value::Null,
        )
    };
    let calls = [edit("1", "a.txt"), edit("2", outside)];
    let reported = reported(&calls);
    let page = async |path: Option<&str>, source: Source| {
        let read = ChangesRead { path: path.map(Into::into), source, ..ChangesRead::default() };
        let page = turns.page(session, "t1", vec![item("t1")], &reported, &read).await.unwrap();
        let name = if source == Source::Net { "net" } else { "provider" };
        contract::changes_page("t1", path, name, &serde_json::to_value(&page).unwrap());
        page
    };
    let summary = |captured| Captured::summary(captured, &reported).unwrap();
    // Nothing recorded, for example while the turn runs.
    let both = ["M a.txt +1 -1".to_owned(), format!("M {outside} +1 -1")];
    assert_eq!(files(&summary(None)), both);
    let shown = page(Some("a.txt"), Source::Net).await.content.unwrap();
    assert_eq!(shown.lines.iter().map(short).collect::<Vec<_>>(), ["-one", "+1"]);
    assert!(shown.lines[0].old_number.is_none(), "a made-up number would mislead");

    // The turn put the file back, which only the checkout knows.
    let turn = world.turn(1, "t1");
    turns.before(turn.clone()).await;
    turns.after(turn, ended("t1")).await;
    let captured = turns.captured(session, vec![vec![item("t1")]]).await.unwrap().pop().unwrap();
    let net = summary(captured);
    assert_eq!(files(&net), [format!("M {outside} +1 -1")]);
    assert_eq!(net.sources, [Source::Provider]);
    assert_eq!(page(None, Source::Net).await.summary.total, 1);
    assert_eq!(page(None, Source::Provider).await.summary.total, 2);
    assert!(Captured::summary(None, &Reported::default()).is_none());

    // A turn that went on by itself is two records.
    for (id, text) in [("r1", "1\n"), ("r2", "1\n2\n")] {
        let turn = world.turn(1, id);
        turns.before(turn.clone()).await;
        world.write("grows.txt", text);
        turns.after(turn, ended(id)).await;
    }
    let runs = vec![vec![item("r1"), item("r2")], vec![item("unknown")]];
    let mut captured = turns.captured(session, runs).await.unwrap();
    assert!(captured.pop().unwrap().is_none());
    let both = Captured::summary(captured.pop().unwrap(), &Reported::default()).unwrap();
    assert_eq!(files(&both), ["A grows.txt +2 -0"]);
}
