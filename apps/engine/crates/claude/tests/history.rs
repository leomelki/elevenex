//! Saved conversations: what is shown, reading on as they grow, and finding
//! them again.

// A test that cannot go on should stop there.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use claude::Claude;
use common::{ids, life, texts};
use harness::{Body, Cut, Fork, Harness, Image, NoticeKind, Saved, Timeline};
use proc::{Environment, Environments};
use serde_json::{Value, json};
use std::{fs, io::Write, path::PathBuf, sync::Arc};

/// A config folder with one conversation in it.
struct Shelf {
    claude: Claude,
    folder: tempfile::TempDir,
    file: PathBuf,
    _life: (base::Life, tokio_util::sync::DropGuard),
}

const ID: &str = "11111111-2222-4333-8444-555555555555";

impl Shelf {
    fn new() -> Self {
        let folder = testkit::folder().unwrap();
        let project = folder.path().join("config/projects/some-project");
        fs::create_dir_all(&project).unwrap();
        fs::create_dir(folder.path().join("work")).unwrap();
        let config = folder.path().join("config").into_os_string();
        let environment = Environment::from_vars([("CLAUDE_CONFIG_DIR".into(), config)]);
        let life = life();
        let claude = Claude::new(&life.0, Environments::fixed(environment), None);
        let file = project.join(format!("{ID}.jsonl"));
        Self { claude, folder, file, _life: life }
    }
    fn with(lines: impl IntoIterator<Item = Value>) -> Self {
        let shelf = Self::new();
        shelf.append(lines);
        shelf
    }
    fn append(&self, lines: impl IntoIterator<Item = Value>) {
        let text: String = lines.into_iter().map(|line| format!("{line}\n")).collect();
        self.append_raw(text.as_bytes());
    }
    fn append_raw(&self, bytes: &[u8]) {
        let mut file = fs::File::options().create(true).append(true).open(&self.file).unwrap();
        file.write_all(bytes).unwrap();
    }
    fn saved(&self) -> Saved {
        // Not the directory it was started in: its checkout has moved.
        Saved { native_id: ID.into(), state: None, cwd: self.folder.path().join("work") }
    }
    async fn read(&self, previous: Option<&Arc<Timeline>>) -> Arc<Timeline> {
        self.claude.history(self.saved(), previous.cloned()).await.unwrap()
    }
    async fn texts(&self) -> Vec<String> {
        said(&*self.read(None).await)
    }
}

fn said(timeline: &Timeline) -> Vec<String> {
    texts(timeline.items.iter().map(|item| &**item))
}

fn record(kind: &str, uuid: &str, parent: Option<&str>, fields: Value) -> Value {
    let mut record = json!({
        "parentUuid": parent, "isSidechain": false, "type": kind, "uuid": uuid, "sessionId": ID,
        "timestamp": "2026-04-24T09:00:00.000Z", "entrypoint": "sdk-cli",
    });
    record.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
    record
}
fn user(uuid: &str, parent: Option<&str>, text: &str) -> Value {
    record("user", uuid, parent, json!({ "message": { "role": "user", "content": text } }))
}
fn typed(uuid: &str, parent: Option<&str>, text: &str) -> Value {
    let mut user = user(uuid, parent, text);
    user["entrypoint"] = json!("cli");
    user
}
fn reply(uuid: &str, parent: &str, text: &str) -> Value {
    let message = json!({ "id": format!("msg_{uuid}"), "stop_reason": "end_turn",
                          "content": [{ "type": "text", "text": text }] });
    record("assistant", uuid, Some(parent), json!({ "message": message, "apiBlockIndex": 0 }))
}
fn block(uuid: &str, parent: &str, message: &str, block: Value) -> Value {
    let message = json!({ "id": message, "content": [block] });
    record("assistant", uuid, Some(parent), json!({ "message": message }))
}
fn call(id: &str, name: &str, input: Value) -> Value {
    json!({ "type": "tool_use", "id": id, "name": name, "input": input })
}
fn result(uuid: &str, parent: &str, call: &str, content: Value) -> Value {
    let block = json!({ "type": "tool_result", "tool_use_id": call, "content": content });
    record("user", uuid, Some(parent), json!({ "message": { "content": [block] } }))
}

#[tokio::test]
async fn reads_on_from_where_it_stopped() {
    let shelf = Shelf::with([user("u1", None, "One"), reply("a1", "u1", "First")]);
    let first = shelf.read(None).await;
    assert_eq!(said(&first), ["> One", "First"]);
    assert!(Arc::ptr_eq(&first, &shelf.read(Some(&first)).await), "unchanged");

    // A line arrives in pieces, cut inside a character.
    let line = format!("{}\n", user("u2", Some("a1"), "Zwei 😀"));
    let cut = line.find('😀').unwrap() + 2;
    shelf.append_raw(&line.as_bytes()[..cut]);
    let second = shelf.read(Some(&first)).await;
    assert_eq!((second.items.len(), second.revision), (2, first.revision));
    shelf.append_raw(&line.as_bytes()[cut..]);
    let third = shelf.read(Some(&second)).await;
    assert_eq!(said(&third), ["> One", "First", "> Zwei 😀"]);
    assert_eq!(third.epoch, first.epoch);
    assert_ne!(third.revision, first.revision);
    assert!(Arc::ptr_eq(&third.items[0], &first.items[0]), "read only what was added");

    // An older timeline can be continued as well, and a new reader agrees.
    let again = shelf.read(Some(&first)).await;
    let fresh = shelf.read(None).await;
    for timeline in [again, fresh] {
        assert_eq!(ids(&timeline.items), ids(&third.items));
        assert_eq!((timeline.epoch, timeline.revision), (third.epoch, third.revision));
    }
}

#[tokio::test]
async fn notices_a_rewritten_file() {
    let shelf = Shelf::with([user("u1", None, "One"), reply("a1", "u1", "First")]);
    let first = shelf.read(None).await;
    // Shorter.
    fs::write(&shelf.file, format!("{}\n", user("u1", None, "One"))).unwrap();
    let second = shelf.read(Some(&first)).await;
    assert_eq!(said(&second), ["> One"]);
    assert_ne!(second.epoch, first.epoch);
    // Longer, but not a continuation.
    let lines = [user("u1", None, "Uno"), reply("a1", "u1", "Something else entirely")];
    fs::write(&shelf.file, lines.map(|line| format!("{line}\n")).concat()).unwrap();
    let third = shelf.read(Some(&second)).await;
    assert_eq!(said(&third), ["> Uno", "Something else entirely"]);
    assert_ne!(third.epoch, second.epoch);
}

#[tokio::test]
async fn a_missing_conversation_is_not_an_empty_one() {
    let shelf = Shelf::new();
    let error = shelf.claude.history(shelf.saved(), None).await.unwrap_err();
    assert!(error.has_code("conversation-missing"));
}

#[tokio::test]
async fn damaged_and_unknown_lines_hide_nothing_else() {
    let shelf = Shelf::with([json!({ "type": "from-the-future", "uuid": "x" })]);
    shelf.append([user("u1", None, "One")]);
    shelf.append_raw(b"{\"type\":\"user\",\"uuid\":\"u9\",\"mess\n\n\xff\xfe\n[1]\n");
    shelf.append([
        json!({ "type": "api-request-blob", "message": { "content": "One" } }),
        record(
            "attachment",
            "t1",
            Some("u1"),
            json!({ "attachment": { "type": "skill_listing" } }),
        ),
        reply("a1", "u1", "First"),
    ]);
    assert_eq!(shelf.texts().await, ["> One", "First"]);
}

#[tokio::test]
async fn what_was_taken_back_disappears() {
    let shelf = Shelf::with([
        user("u1", None, "One"),
        reply("a1", "u1", "First"),
        user("u2", Some("a1"), "Two"),
        reply("a2", "u2", "Second"),
    ]);
    let before = shelf.read(None).await;
    let mark = json!({ "type": "last-prompt", "lastPrompt": "Two", "leafUuid": "a1",
                       "explicit": true, "rewound": true, "cutUuid": "u2", "sessionId": ID });
    shelf.append([mark]);
    let after = shelf.read(Some(&before)).await;
    assert_eq!(said(&after), ["> One", "First"]);
    assert_ne!(after.epoch, before.epoch);
    shelf.append([user("u3", Some("a1"), "Two, better"), reply("a3", "u3", "Better")]);
    let after = shelf.read(Some(&after)).await;
    assert_eq!(said(&after), ["> One", "First", "> Two, better", "Better"]);
    let fresh = shelf.read(None).await;
    assert_eq!((fresh.epoch, fresh.revision), (after.epoch, after.revision));
}

#[tokio::test]
async fn before_marks_existed_a_replaced_prompt_is_recognized_by_its_place() {
    // Sent again before anything answered it.
    let shelf = Shelf::with([
        user("u1", None, "Half-typed"),
        user("u2", None, "Half-typed, fixed"),
        reply("a2", "u2", "Answer"),
    ]);
    assert_eq!(shelf.texts().await, ["> Half-typed, fixed", "Answer"]);

    // Taken back in a terminal after it was answered.
    let shelf = Shelf::with([
        typed("u1", None, "One"),
        reply("a1", "u1", "First"),
        typed("u2", Some("a1"), "Two"),
        reply("a2", "u2", "Second"),
        typed("u3", Some("a1"), "Two, better"),
    ]);
    assert_eq!(shelf.texts().await, ["> One", "First", "> Two, better"]);

    // A program cannot take back. An older version had lost its place.
    let shelf = Shelf::with([
        user("u1", None, "One"),
        reply("a1", "u1", "First"),
        user("u2", Some("a1"), "commit and push"),
        reply("a2", "u2", "Committed"),
        user("u3", Some("a1"), "Did that work?"),
    ]);
    let kept = ["> One", "First", "> commit and push", "Committed", "> Did that work?"];
    assert_eq!(shelf.texts().await, kept);
}

#[tokio::test]
async fn forks_that_took_nothing_back_stay() {
    // Retries wrote their own records and the next prompt continued from them.
    let system = |uuid: &str, parent: &str, subtype: &str| {
        record("system", uuid, Some(parent), json!({ "subtype": subtype }))
    };
    let shelf = Shelf::with([
        user("u1", None, "One"),
        reply("a1", "u1", "First"),
        system("s1", "u1", "api_error"),
        system("s2", "s1", "stop_hook_summary"),
        user("u2", Some("s2"), "Two"),
        reply("a2", "u2", "Second"),
    ]);
    assert_eq!(shelf.texts().await, ["> One", "First", "> Two", "Second"]);

    // Two tools at once; their results come back in the other order.
    let shelf = Shelf::with([
        user("u1", None, "Both"),
        block("a1", "u1", "m1", call("t1", "Bash", json!({ "command": "a" }))),
        block("a2", "a1", "m1", call("t2", "Bash", json!({ "command": "b" }))),
        result("r2", "a2", "t2", json!("b done")),
        result("r1", "a1", "t1", json!("a done")),
        reply("a3", "r1", "Done"),
    ]);
    let wanted = ["> Both", "Bash()", "Bash()", "= b done", "= a done", "Done"];
    assert_eq!(shelf.texts().await, wanted);
}

#[tokio::test]
async fn shows_a_message_once_and_leaves_agents_to_their_own_transcript() {
    let mut agent = reply("x1", "u1", "Agent talk");
    agent["isSidechain"] = json!(true);
    agent["agentId"] = json!("old1");
    let mut task = user("x0", None, "Look around");
    task["isSidechain"] = json!(true);
    task["agentId"] = json!("old1");
    let first = user("u1", None, "Once");
    let shelf = Shelf::with([first.clone(), task, agent, reply("a1", "u1", "Answer"), first]);
    assert_eq!(shelf.texts().await, ["> Once", "Answer"]);
    // Before agents had files, their messages were in the conversation's.
    let page = shelf.claude.agent(shelf.saved(), "old1".into(), None).await.unwrap();
    assert_eq!(page.prompt, "Look around");
    assert_eq!(texts(page.items.iter().map(|item| &**item)), ["Agent talk"]);
}

#[tokio::test]
async fn ids_are_the_wire_numbers_or_the_order_where_those_were_not_saved() {
    let thinking = |text: &str| json!({ "type": "thinking", "thinking": text });
    let words = |text: &str| json!({ "type": "text", "text": text });
    let mut numbered = block("b1", "u1", "m2", words("Late"));
    numbered["apiBlockIndex"] = json!(4);
    let shelf = Shelf::with([
        user("u1", None, "Go"),
        block("a1", "u1", "m1", thinking("")),
        block("a2", "a1", "m1", words("Before")),
        block("a3", "a2", "m1", call("t1", "Bash", json!({ "command": "a" }))),
        result("r1", "a3", "t1", json!("ok")),
        block("a4", "a3", "m1", words("After")),
        numbered,
    ]);
    let ids = ids(&shelf.read(None).await.items);
    assert_eq!(
        ids.iter().map(|id| &**id).collect::<Vec<_>>(),
        ["u1", "m1:1", "t1", "t1:result", "m1:3", "m2:4"]
    );
}

#[tokio::test]
async fn compaction_keeps_what_was_said_before_it() {
    let boundary = record(
        "system",
        "c1",
        None,
        json!({
            "subtype": "compact_boundary", "logicalParentUuid": "a1", "content": "Compacted",
            "compactMetadata": { "trigger": "auto", "preTokens": 150_000, "postTokens": 9000 },
        }),
    );
    let mut summary = user("c2", Some("c1"), "This session is being continued…");
    summary["isCompactSummary"] = json!(true);
    let shelf = Shelf::with([
        user("u1", None, "One"),
        reply("a1", "u1", "First"),
        boundary,
        summary,
        user("u2", Some("c2"), "Two"),
    ]);
    let timeline = shelf.read(None).await;
    assert_eq!(said(&timeline), ["> One", "First", "* Context compacted", "> Two"]);
    let Body::Notice(notice) = &timeline.items[2].body else { panic!() };
    assert_eq!(notice.detail, "150000 → 9000 tokens");
}

#[tokio::test]
async fn says_how_tools_went() {
    let mut edit = result("r1", "a1", "t1", json!("Updated."));
    edit["toolUseResult"] = json!({ "filePath": "/a", "originalFile": "x".repeat(1000),
                                    "structuredPatch": [{ "oldStart": 1, "lines": ["-a", "+b"] }] });
    let mut failed = result("r2", "a2", "t2", json!("Exit code 3\nno such file"));
    failed["message"]["content"][0]["is_error"] = json!(true);
    failed["toolUseResult"] = json!("Error: Exit code 3");
    let mut worked = result("r3", "a3", "t3", json!("fine"));
    worked["toolUseResult"] = json!({ "stdout": "fine", "stderr": "", "interrupted": false });
    let shelf = Shelf::with([
        user("u1", None, "Go"),
        block(
            "a1",
            "u1",
            "m1",
            call(
                "t1",
                "Edit",
                json!({ "file_path": "/a", "old_string": "a",
                                                           "new_string": "b" }),
            ),
        ),
        edit,
        block("a2", "r1", "m2", call("t2", "Bash", json!({ "command": "ls x" }))),
        failed,
        block("a3", "r2", "m3", call("t3", "Bash", json!({ "command": "ls" }))),
        worked,
    ]);
    let timeline = shelf.read(None).await;
    let result = |index: usize| match &timeline.items[index].body {
        Body::Result(result) => result.clone(),
        other => panic!("{other:?}"),
    };
    let detail = result(2).detail.unwrap().value();
    assert_eq!(detail["structuredPatch"][0]["lines"], json!(["-a", "+b"]));
    assert!(detail.get("originalFile").is_none(), "a copy of the file for every edit");
    let code = |index| result(index).execution.unwrap();
    assert_eq!((code(4).exit_code, code(4).output_is_text), (Some(3), false));
    assert_eq!((code(6).exit_code, code(6).output_is_text), (Some(0), true));
    assert!(result(4).failed);
}

#[tokio::test]
async fn names_agents_in_the_news_they_bring() {
    let launched = json!({ "isAsync": true, "status": "async_launched", "agentId": "a7f",
                           "resolvedModel": "claude-haiku-5-5" });
    let mut launch = result("r1", "a1", "t1", json!([{ "type": "text", "text": "Launched." }]));
    launch["toolUseResult"] = launched;
    let news = "<task-notification><task-id>a7f</task-id><tool-use-id>t1</tool-use-id>\
                <status>completed</status><summary>Agent finished</summary>\
                <result>Found it.</result></task-notification>";
    let mut finished = user("n1", Some("r1"), news);
    finished["origin"] = json!({ "kind": "task-notification", "runId": "run1" });
    let task = json!({ "description": "Look", "name": "scout", "prompt": "p" });
    let shelf = Shelf::with([
        user("u1", None, "Go"),
        block("a1", "u1", "m1", call("t1", "Agent", task)),
        launch,
        block(
            "a2",
            "r1",
            "m2",
            call("t2", "SendMessage", json!({ "to": "scout", "message": "x" })),
        ),
        finished,
    ]);
    let timeline = shelf.read(None).await;
    let Body::Call(call) = &timeline.items[1].body else { panic!() };
    let agent = call.agent.as_ref().unwrap();
    assert_eq!((&*agent.id, agent.status), ("a7f", Some(harness::WorkStatus::Completed)));
    assert_eq!(agent.model.as_deref(), Some("claude-haiku-5-5"));
    let Body::Call(call) = &timeline.items[3].body else { panic!() };
    assert_eq!(call.kind, harness::ToolKind::AgentMessage);
    let Body::Notice(notice) = &timeline.items[4].body else { panic!() };
    assert_eq!((notice.kind, notice.detail.as_str()), (NoticeKind::Agent, "Found it."));
    assert_eq!(notice.inbound.as_ref().unwrap().name.as_deref(), Some("scout"));
    assert_eq!(&*timeline.items[4].id, "task:run1");
}

#[tokio::test]
async fn finds_the_bytes_of_images_wherever_they_are() {
    let image = |data: &str| {
        json!({ "type": "image", "source": { "type": "base64", "media_type": "image/png",
                                             "data": data } })
    };
    let mut said = user("u1", None, "");
    said["message"]["content"] =
        json!([{ "type": "text", "text": "Look" }, image("AAAA"), image("BBBB")]);
    let steered = json!({ "type": "queued_command", "prompt": [image("CCCC")],
                          "source_uuid": "u2", "commandMode": "prompt" });
    let shelf = Shelf::with([
        said,
        reply("a1", "u1", "Nice"),
        block("a2", "a1", "m2", call("t1", "Read", json!({ "file_path": "a.png" }))),
        result("r1", "a2", "t1", json!([image("DDDD")])),
        record("attachment", "t9", Some("r1"), json!({ "attachment": steered })),
    ]);
    let timeline = shelf.read(None).await;
    let images: usize = timeline
        .items
        .iter()
        .map(|item| match &item.body {
            Body::User(message) => message.images.len(),
            Body::Result(result) => result.images.len(),
            _ => 0,
        })
        .sum();
    assert_eq!(images, 4);
    let Body::User(message) = &timeline.items[0].body else { panic!() };
    assert_eq!(message.images[1], Image::Saved { mime: "image/png".into(), index: 1 });
    for (item, index, bytes) in [
        ("u1", 0, [0, 0, 0]),
        ("u1", 1, [4, 16, 65]),
        ("u2", 0, [8, 32, 130]),
        ("t1:result", 0, [12, 48, 195]),
    ] {
        let found = shelf.claude.image(shelf.saved(), item.into(), index).await.unwrap();
        assert_eq!(found, bytes, "{item} {index}");
    }
    assert!(shelf.claude.image(shelf.saved(), "u1".into(), 2).await.is_err());
    assert!(shelf.claude.image(shelf.saved(), "a1".into(), 0).await.is_err());
}

#[tokio::test]
async fn pages_an_agents_transcript_from_its_end() {
    let shelf = Shelf::with([user("u1", None, "Go")]);
    let folder = shelf.file.with_extension("").join("subagents/workflow-1");
    fs::create_dir_all(&folder).unwrap();
    let file = folder.join("agent-a7f.jsonl");
    let own = |mut record: Value| {
        record["isSidechain"] = json!(true);
        record["agentId"] = json!("a7f");
        format!("{record}\n")
    };
    let mut lines = own(user("p", None, "Count"));
    for number in 0..450 {
        lines.push_str(&own(reply(&format!("a{number}"), "p", &number.to_string())));
    }
    fs::write(&file, lines).unwrap();
    let about = json!({ "description": "Count far", "agentType": "Explore", "finished": true });
    fs::write(folder.join("agent-a7f.meta.json"), about.to_string()).unwrap();

    let page = |before| shelf.claude.agent(shelf.saved(), "a7f".into(), before);
    let last = page(None).await.unwrap();
    assert_eq!((last.title.as_str(), last.role.as_deref()), ("Count far", Some("Explore")));
    assert_eq!((last.prompt.as_str(), last.items.len()), ("Count", 200));
    // It grows while someone scrolls back.
    let mut file = fs::File::options().append(true).open(&file).unwrap();
    file.write_all(own(reply("z", "p", "more")).as_bytes()).unwrap();
    let mut all = last.items.clone();
    let mut before = last.before;
    while let Some(cursor) = before {
        let page = page(Some(cursor)).await.unwrap();
        all.splice(0..0, page.items);
        before = page.before;
    }
    let numbers: Vec<String> = (0..450).map(|number: i32| number.to_string()).collect();
    assert_eq!(texts(all.iter().map(|item| &**item)), numbers);
    assert_eq!(texts([&**page(None).await.unwrap().items.last().unwrap()]), ["more"]);
    assert!(page(Some("1:2".into())).await.unwrap_err().has_code("cursor-expired"));
    for bad in ["../agent-a7f", "", "unknown"] {
        let page = shelf.claude.agent(shelf.saved(), bad.into(), None).await;
        assert!(page.unwrap_err().has_code("agent-unknown"), "{bad}");
    }
}

#[tokio::test]
async fn a_copy_leaves_out_what_was_taken_back() {
    let shelf = Shelf::with([
        typed("u1", None, "One"),
        reply("a1", "u1", "First"),
        typed("u2", Some("a1"), "Two"),
        reply("a2", "u2", "Second"),
        typed("u3", Some("a1"), "Two, better"),
        reply("a3", "u3", format!("In \"sessionId\":\"{ID}\"").as_str()),
    ]);
    shelf.append_raw(format!("{{\"type\":\"api-request\",\"sessionId\":\"{ID}\"}}\n").as_bytes());
    // A line still being written.
    shelf.append_raw(b"{\"parentUuid\":\"a3\"");
    let work = shelf.folder.path().join("work");
    let fork = |cut| shelf.claude.fork(Fork { from: shelf.saved(), cut, cwd: work.clone() });
    let copy = fork(Cut::End).await.unwrap();
    let timeline = shelf.claude.history(copy.clone(), None).await.unwrap();
    let wanted = ["> One", "First", "> Two, better", &format!("In \"sessionId\":\"{ID}\"")];
    assert_eq!(said(&timeline), wanted);

    let projects = fs::read_dir(shelf.folder.path().join("config/projects")).unwrap();
    let name = format!("{}.jsonl", copy.native_id);
    let file = projects.map(|project| project.unwrap().path().join(&name)).find(|f| f.exists());
    let text = fs::read_to_string(file.unwrap()).unwrap();
    for line in text.lines() {
        let record: Value = serde_json::from_str(line).unwrap();
        assert_eq!(record["sessionId"], copy.native_id);
        assert_ne!(record["type"], "api-request");
    }
    assert!(!text.contains("Second"));

    for cut in [Cut::Before("u2".into()), Cut::After("gone".into())] {
        assert!(fork(cut).await.unwrap_err().has_code("message-missing"));
    }
}

/// `cargo test --release -p claude --test history -- --ignored --nocapture`
#[tokio::test]
#[ignore = "a measurement"]
async fn reads_a_large_transcript_quickly() {
    let shelf = Shelf::new();
    let code = "fn main() {\n    println!(\"a \\\"quoted\\\" line\");\n}\n".repeat(60);
    let mut file = std::io::BufWriter::new(fs::File::create(&shelf.file).unwrap());
    let (mut size, mut turn, mut parent) = (0, 0, None::<String>);
    while size < 50 << 20 {
        let id = |kind: &str| format!("{kind}{turn:07}-0000-4000-8000-000000000000");
        let (prompt, edit, done) = (id("a"), id("b"), id("c"));
        let input = json!({ "file_path": "/w/a.rs", "old_string": code, "new_string": code });
        let mut answer = result(&done, &edit, &format!("toolu_{turn}"), json!(code));
        answer["toolUseResult"] = json!({ "filePath": "/w/a.rs", "originalFile": code,
                                          "structuredPatch": [{ "lines": [code] }] });
        let last = id("d");
        for line in [
            user(&prompt, parent.as_deref(), "Please change this once more."),
            block(
                &edit,
                &prompt,
                &format!("m{turn}"),
                call(&format!("toolu_{turn}"), "Edit", input),
            ),
            answer,
            reply(&last, &done, &code),
        ] {
            let line = format!("{line}\n");
            size += line.len();
            file.write_all(line.as_bytes()).unwrap();
        }
        (parent, turn) = (Some(last), turn + 1);
    }
    file.into_inner().unwrap().sync_all().unwrap();

    let megabytes = size as f64 / f64::from(1 << 20);
    let start = std::time::Instant::now();
    let timeline = shelf.read(None).await;
    let cold = start.elapsed();
    let (mut more, mut appended) = (timeline.clone(), vec![]);
    for number in 0..5 {
        shelf.append([user(&format!("last{number}"), parent.as_deref(), "One more.")]);
        let start = std::time::Instant::now();
        more = shelf.read(Some(&more)).await;
        appended.push(start.elapsed());
    }
    let start = std::time::Instant::now();
    shelf.read(Some(&more)).await;
    let unchanged = start.elapsed();
    println!(
        "{megabytes:.0} MB, {} items: {cold:?} ({:.0} MB/s); one line more {appended:?}; \
         unchanged {unchanged:?}; {} MB held",
        timeline.items.len(),
        megabytes / cold.as_secs_f64(),
        timeline.weight() >> 20,
    );
    assert_eq!(more.items.len(), timeline.items.len() + 1);
}
