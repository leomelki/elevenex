//! Saved conversations, as real files.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use harness::{Body, Cut, Fork, Harness, Image, Json, Notice, NoticeKind, Saved, Timeline};
use pi::Pi;
use proc::{Environment, Environments};
use serde_json::{Value, json};
use std::{io::Write, path::PathBuf, sync::Arc};

const AT: i64 = 1_798_359_553_000;
const PIXEL: &str = "iVBORw0KGgo=";

struct Book {
    folder: tempfile::TempDir,
    pi: Pi,
    last: Option<String>,
    count: i64,
}

impl Book {
    fn new() -> Self {
        let folder = testkit::folder().unwrap();
        std::fs::create_dir(folder.path().join("--old--")).unwrap();
        let pi = Pi::new(Environments::fixed(Environment::current()), &base::Life::new());
        let book = Self { folder, pi, last: None, count: 0 };
        book.write(&json!({ "type": "session", "version": 3, "id": "s", "cwd": "/old" }));
        book
    }
    fn file(&self) -> PathBuf {
        self.folder.path().join("--old--").join("a.jsonl")
    }
    fn saved(&self) -> Saved {
        let state = Json::from_value(&json!({ "file": self.file() }));
        Saved { native_id: "s".into(), state: Some(state), cwd: "/old".into() }
    }
    fn write(&self, line: &Value) {
        self.append(&format!("{line}\n"));
    }
    fn append(&self, text: &str) {
        let file = std::fs::File::options().create(true).append(true).open(self.file());
        file.unwrap().write_all(text.as_bytes()).unwrap();
    }
    /// Add an entry after the last one. Returns its id.
    fn add(&mut self, mut entry: Value) -> String {
        self.count += 1;
        let id = format!("e{}", self.count);
        entry["id"] = id.clone().into();
        entry["parentId"] = self.last.clone().into();
        entry["timestamp"] = "2026-12-27T08:19:13.431Z".into();
        self.write(&entry);
        self.last = Some(id.clone());
        id
    }
    fn message(&mut self, mut message: Value) -> String {
        message["timestamp"] = (AT + self.count).into();
        self.add(json!({ "type": "message", "message": message }))
    }
    fn user(&mut self, text: &str) -> String {
        self.message(json!({ "role": "user", "content": text }))
    }
    fn assistant(&mut self, text: &str) -> String {
        let content = json!([{ "type": "text", "text": text }]);
        self.message(json!({ "role": "assistant", "content": content, "stopReason": "stop" }))
    }
    async fn read(&self, previous: Option<Arc<Timeline>>) -> Arc<Timeline> {
        self.pi.history(self.saved(), previous).await.unwrap()
    }
}

fn texts(timeline: &Arc<Timeline>) -> Vec<String> {
    let text = |body: &Body| match body {
        Body::User(message) => message.text.clone(),
        Body::Assistant { text, .. } | Body::Error { text } => text.clone(),
        Body::Notice(notice) => format!("<{:?}>", notice.kind),
        Body::Call(call) => format!("{}()", call.name),
        Body::Result(result) => format!("={}", result.text),
        Body::Thinking { text } => format!("({text})"),
    };
    timeline.items.iter().map(|item| text(&item.body)).collect()
}

#[tokio::test]
async fn reads_only_what_was_added() {
    let mut book = Book::new();
    book.user("one");
    book.assistant("two");
    let first = book.read(None).await;
    assert_eq!(texts(&first), ["one", "two"]);
    assert!(Arc::ptr_eq(&book.read(Some(first.clone())).await, &first), "nothing changed");

    book.user("three");
    // Half a line: Pi is still writing it.
    book.append("{\"type\":\"message\",\"id\":\"half");
    let second = book.read(Some(first.clone())).await;
    assert_eq!(texts(&second), ["one", "two", "three"]);
    assert_eq!(second.epoch, first.epoch);
    assert!(second.revision > first.revision);
    assert!(Arc::ptr_eq(&second.items[0], &first.items[0]), "old items are shared");

    let rest = json!({ "role": "assistant", "content": "four", "timestamp": 5 });
    book.append(&format!("\",\"parentId\":\"e3\",\"message\":{rest}}}\nnot json\n"));
    assert_eq!(texts(&book.read(Some(second)).await), ["one", "two", "three", "four"]);
}

#[tokio::test]
async fn follows_the_branch_that_ends_the_file() {
    let mut book = Book::new();
    book.user("one");
    let fork = book.assistant("two");
    book.user("dead end");
    let before = book.read(None).await;
    book.last = Some(fork);
    book.user("other way");
    let after = book.read(Some(before.clone())).await;
    assert_eq!(texts(&after), ["one", "two", "other way"]);
    assert_ne!(after.epoch, before.epoch, "a reader has to start over");
    assert_eq!(book.read(None).await.epoch, after.epoch, "the same on every read");
    book.assistant("go on");
    let more = book.read(Some(after.clone())).await;
    assert_eq!((more.epoch, more.items.len()), (after.epoch, 4));

    // Pi upgrades old files by rewriting them.
    let text = std::fs::read_to_string(book.file()).unwrap().replace("other way", "other  way!");
    std::fs::write(book.file(), text).unwrap();
    let rewritten = book.read(Some(more.clone())).await;
    assert_ne!(rewritten.epoch, more.epoch);
    assert_eq!(texts(&rewritten)[2], "other  way!");

    std::fs::remove_file(book.file()).unwrap();
    let gone = book.read(Some(rewritten.clone())).await;
    assert!(gone.items.is_empty() && gone.epoch != rewritten.epoch);
}

#[tokio::test]
async fn shows_tools_compactions_and_retries() {
    let mut book = Book::new();
    book.user("go");
    let failed = json!({ "role": "assistant", "content": [], "stopReason": "error",
                         "errorMessage": "500: {\"message\":\"Down\"}" });
    book.message(failed);
    let first = book.read(None).await;
    assert_eq!(texts(&first), ["go", "500: Down"]);
    let call = json!({ "type": "toolCall", "id": "c", "name": "edit", "arguments": {
        "path": "a.rs", "edits": [{ "oldText": "x", "newText": "y" }] } });
    book.message(json!({ "role": "assistant", "content": [call], "stopReason": "toolUse" }));
    book.message(json!({ "role": "toolResult", "toolCallId": "c", "toolName": "edit",
        "content": [{ "type": "text", "text": "ok" }], "isError": false }));
    book.user("and this");
    book.add(json!({ "type": "compaction", "summary": "All", "tokensBefore": 9 }));
    book.add(json!({ "type": "custom", "customType": "x", "data": 1 }));
    let second = book.read(Some(first.clone())).await;
    let shown = ["go", "<Retry>", "edit()", "=ok", "and this", "<Compaction>"];
    assert_eq!(texts(&second), shown);
    assert_eq!(second.epoch, first.epoch, "replaced in place");
    assert_eq!(texts(&book.read(None).await), shown, "read at once or in parts");
    let Body::Notice(Notice { kind: NoticeKind::Retry, detail, .. }) = &second.items[1].body else {
        panic!()
    };
    assert_eq!(detail, "500: Down");
    let Body::Call(call) = &second.items[2].body else { panic!() };
    let input = call.input.value();
    assert_eq!(
        [&input["file_path"], &input["old_string"], &input["new_string"]],
        ["a.rs", "x", "y"]
    );
    let Body::User(joined) = &second.items[4].body else { panic!() };
    assert!(joined.steered && !joined.editable, "it came between a tool and its reply");
}

#[tokio::test]
async fn finds_images_by_item() {
    let mut book = Book::new();
    let image = |data: &str| json!({ "type": "image", "mimeType": "image/png", "data": data });
    let text = json!({ "type": "text", "text": "look" });
    book.message(json!({ "role": "user", "content": [text, image("AAAA"), image(PIXEL)] }));
    let call = json!({ "type": "toolCall", "id": "c", "name": "read", "arguments": {} });
    let content = json!([{ "type": "text", "text": "" }, call]);
    book.message(json!({ "role": "assistant", "content": content, "stopReason": "toolUse" }));
    book.message(json!({ "role": "toolResult", "toolCallId": "c", "toolName": "read",
        "content": [image(PIXEL)] }));
    let timeline = book.read(None).await;
    let Body::User(message) = &timeline.items[0].body else { panic!() };
    assert!(matches!(message.images[1], Image::Saved { index: 1, .. }));
    let png = b"\x89PNG\r\n\x1a\n";
    let read = |position: usize, index| {
        book.pi.image(book.saved(), timeline.items[position].id.clone(), index)
    };
    assert_eq!(read(0, 1).await.unwrap(), png);
    assert_eq!(read(2, 0).await.unwrap(), png);
    assert!(read(0, 2).await.unwrap_err().has_code("no-image"));
    assert!(read(1, 0).await.unwrap_err().has_code("no-image"));
    let invalid = format!("{}-0", timeline.items[0].id);
    assert!(book.pi.image(book.saved(), invalid.into(), 0).await.unwrap_err().has_code("no-image"));
}

#[tokio::test]
async fn a_fork_keeps_the_part_before_the_cut() {
    let mut book = Book::new();
    book.add(json!({ "type": "model_change", "provider": "p", "modelId": "m" }));
    book.user("one");
    book.assistant("two");
    book.user("three");
    book.assistant("four");
    let original = std::fs::read(book.file()).unwrap();
    let timeline = book.read(None).await;
    let cwd = book.folder.path().join("new");
    let copy = async |cut: Cut| -> base::Result<(Saved, Arc<Timeline>)> {
        let fork = Fork { from: book.saved(), cut, cwd: cwd.clone() };
        let saved = book.pi.fork(fork).await?;
        let copied = book.pi.history(saved.clone(), None).await?;
        Ok((saved, copied))
    };
    let id = |position: usize| timeline.items[position].id.clone();
    let (saved, all) = copy(Cut::End).await.unwrap();
    assert_eq!(all.items, timeline.items, "the ids carry over");
    assert_eq!(texts(&copy(Cut::Before(id(2))).await.unwrap().1), ["one", "two"]);
    assert_eq!(texts(&copy(Cut::After(id(0))).await.unwrap().1), ["one", "two"]);
    assert_eq!(texts(&copy(Cut::After(id(3))).await.unwrap().1).len(), 4);
    assert!(copy(Cut::Before(id(0))).await.unwrap().1.items.is_empty());
    assert!(copy(Cut::After("u1".into())).await.unwrap_err().has_code("no-message"));
    assert_eq!(std::fs::read(book.file()).unwrap(), original, "the original is untouched");

    // Filed where `pi --resume` looks for that directory.
    let file = PathBuf::from(saved.state.unwrap().value()["file"].as_str().unwrap());
    let filed = file.parent().unwrap().file_name().unwrap().to_str().unwrap();
    assert!(filed.starts_with("--") && filed.ends_with("-new--"), "{filed}");
    let header = std::fs::read_to_string(&file).unwrap();
    let header: Value = serde_json::from_str(header.lines().next().unwrap()).unwrap();
    assert_eq!((&header["id"], &header["cwd"]), (&json!(saved.native_id), &json!(cwd)));
}

#[tokio::test]
#[ignore = "a measurement"]
async fn a_hundred_megabytes() {
    let mut book = Book::new();
    let block = "lorem ipsum ".repeat(850);
    let lines: String = (0..10_000)
        .map(|n| {
            let parent = (n > 0).then(|| format!("e{}", n - 1));
            let role = if n % 2 == 0 { "user" } else { "assistant" };
            let message = json!({ "role": role, "content": [{ "type": "text", "text": block }],
                                  "timestamp": AT + n });
            let id = format!("e{n}");
            let entry =
                json!({ "type": "message", "id": id, "parentId": parent, "message": message });
            format!("{entry}\n")
        })
        .collect();
    book.append(&lines);
    book.last = Some("e9999".into());
    book.count = 20_000;
    let time = std::time::Instant::now();
    let first = book.read(None).await;
    println!("{} MB, all: {:?}", lines.len() / 1_000_000, time.elapsed());
    book.user("more");
    let time = std::time::Instant::now();
    let second = book.read(Some(first)).await;
    println!("one more: {:?}", time.elapsed());
    let time = std::time::Instant::now();
    book.read(Some(second.clone())).await;
    println!("unchanged: {:?}", time.elapsed());
    assert_eq!(second.items.len(), 10_001);
}
