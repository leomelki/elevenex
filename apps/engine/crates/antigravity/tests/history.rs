//! Saved conversations, as real files.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use antigravity::Antigravity;
use harness::{
    Body, Cut, Delivery, Fork, Harness, Image, Notice, NoticeKind, Saved, Timeline, ToolKind,
    WorkStatus,
};
use serde_json::{Value, json};
use std::{io::Write, path::PathBuf, sync::Arc};
use support::*;

struct Book {
    home: tempfile::TempDir,
    agy: Antigravity,
}

impl Book {
    fn new() -> Self {
        let home = testkit::folder().unwrap();
        let agy = Antigravity::new(environment(home.path(), &[]), &base::Life::new());
        Self { home, agy }
    }
    fn file(&self, id: &str) -> PathBuf {
        log(self.home.path(), id)
    }
    fn append(&self, id: &str, text: &str) {
        let file = self.file(id);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let file = std::fs::File::options().create(true).append(true).open(file);
        file.unwrap().write_all(text.as_bytes()).unwrap();
    }
    fn log(&self, id: &str, lines: &[Value]) {
        lines.iter().for_each(|line| self.append(id, &format!("{line}\n")));
    }
    async fn read(&self, saved: &Saved, previous: Option<Arc<Timeline>>) -> Arc<Timeline> {
        self.agy.history(saved.clone(), previous).await.unwrap()
    }
}

fn saved(id: &str) -> Saved {
    Saved { native_id: id.into(), state: None, cwd: "/w".into() }
}
fn says(index: u64, text: &str) -> Value {
    planner(index, json!({ "content": text }))
}
fn texts(timeline: &Arc<Timeline>) -> Vec<String> {
    let text = |body: &Body| match body {
        Body::User(message) => message.text.clone(),
        Body::Assistant { text, plan: true, .. } => format!("plan: {text}"),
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
    let book = Book::new();
    let empty = book.read(&saved("a"), None).await;
    assert!(empty.items.is_empty(), "no log until the first step");
    book.log("a", &[user(0, "one"), says(1, "two")]);
    let first = book.read(&saved("a"), Some(empty.clone())).await;
    assert_eq!((texts(&first), first.epoch), (vec!["one".into(), "two".into()], empty.epoch));
    let same = book.read(&saved("a"), Some(first.clone())).await;
    assert!(Arc::ptr_eq(&same, &first), "nothing changed");

    let line = user(2, "three").to_string();
    book.append("a", &line[..40]);
    assert_eq!(book.read(&saved("a"), Some(first.clone())).await.items.len(), 2);
    book.append("a", &format!("{}\nnot json\n", &line[40..]));
    let second = book.read(&saved("a"), Some(first.clone())).await;
    assert_eq!(texts(&second), ["one", "two", "three"]);
    assert!(second.revision > first.revision && second.epoch == first.epoch);
    assert!(Arc::ptr_eq(&second.items[0], &first.items[0]), "old items are shared");

    std::fs::write(book.file("a"), format!("{}\n", user(0, "other"))).unwrap();
    let rewritten = book.read(&saved("a"), Some(second.clone())).await;
    assert_eq!(texts(&rewritten), ["other"]);
    assert_ne!(rewritten.epoch, second.epoch);
    assert!(book.agy.history(saved("../a"), None).await.is_err(), "ids are not paths");
}

#[tokio::test]
async fn pairs_calls_with_the_steps_after_them() {
    let book = Book::new();
    let artifact = json!({ "Path": "/p.md", "Content": "# Plan",
                           "ArtifactMetadata": { "RequestFeedback": true } });
    book.log("a", &[
        user(0, "a </USER_REQUEST> b"),
        planner(1, json!({ "thinking": "hm", "tool_calls": [
            { "name": "read_file", "args": { "Path": "/a" } },
            { "name": "run_command", "args": { "CommandLine": "false" } },
            { "name": "write_file", "args": artifact } ] })),
        tool(2, json!({ "content": "Created At: 1\nCompleted At: 2\nbody" })),
        tool(3, json!({ "content": "Command exited with code 1.", "exit_code": 1 })),
        tool(4, json!({ "content": "Created file." })),
        planner(5, json!({ "tool_calls": [{ "name": "run_command", "args": {} }] })),
        tool(6, json!({ "status": "ERROR", "content": "cut", "error": "permission denied: all of it" })),
        // Step 7 failed and was never logged.
        user(8, "/compact"),
        step(9, "SYSTEM", "CHECKPOINT", json!({ "content": "summary" })),
        planner(10, json!({ "content": "par", "status": "ERROR", "error": "context canceled by user" })),
        user(11, "x"),
        planner(12, json!({ "status": "ERROR", "error": "it broke" })),
    ]);
    let timeline = book.read(&saved("a"), None).await;
    assert_eq!(texts(&timeline), [
        "a </USER_REQUEST> b", "(hm)", "read_file()", "run_command()", "write_file()", "=body",
        "=Command exited with code 1.", "=Created file.", "plan: # Plan", "run_command()",
        "=permission denied: all of it", "/compact", "<Compaction>", "par", "<Interruption>",
        "x", "it broke",
    ]);
    let result = |index: usize| {
        let Body::Result(result) = &timeline.items[index].body else { panic!() };
        (result.call_id.to_string(), result.failed)
    };
    assert_eq!(result(5), ("s1:0".into(), false));
    assert_eq!(result(6), ("s1:1".into(), true));
    assert_eq!(result(10), ("s5:0".into(), true));
    let Body::Call(call) = &timeline.items[2].body else { panic!() };
    assert_eq!((call.kind, call.call_id.as_ref()), (ToolKind::Read, "s1:0"));
    let ids: std::collections::HashSet<_> = timeline.items.iter().map(|item| &item.id).collect();
    assert_eq!(ids.len(), timeline.items.len());
}

#[tokio::test]
async fn a_copy_shows_what_it_inherited() {
    let book = Book::new();
    book.log("a", &[user(0, "one"), says(1, "1"), user(2, "two"), says(3, "2"), user(4, "three")]);
    // Copies log only their own steps, numbered from the cut.
    book.log("b", &[user(4, "instead"), says(5, "4"), user(6, "more")]);
    let inherits = |parts: Value| {
        let state = harness::Json::from_value(&json!({ "inherited": parts }));
        Saved { state: Some(state), ..saved("c") }
    };
    let b = Saved { native_id: "b".into(), ..inherits(json!([{ "id": "a", "before": 4 }])) };
    let first = book.read(&b, None).await;
    assert_eq!(texts(&first), ["one", "1", "two", "2", "instead", "4", "more"]);
    book.log("b", &[says(7, "5")]);
    let second = book.read(&b, Some(first.clone())).await;
    assert_eq!((second.items.len(), second.epoch), (8, first.epoch));
    let c = inherits(json!([{ "id": "a", "before": 4 }, { "id": "b", "before": 6 }]));
    assert_eq!(texts(&book.read(&c, None).await), ["one", "1", "two", "2", "instead", "4"]);
    // Deleting the original does not hide the rest.
    std::fs::remove_file(book.file("a")).unwrap();
    assert_eq!(texts(&book.read(&c, None).await), ["<Notification>", "instead", "4"]);
}

#[tokio::test]
async fn copies_are_cut_at_prompts() {
    let copied = |id: &str| {
        let mut opened = opened();
        opened["sessionId"] = id.into();
        reply("session/fork", vec![result(opened)])
    };
    let fake = Fake::new(|_| vec![script_with(vec![copied("22222222-bbbb")], vec![])]);
    let lines = [user(0, "one"), says(1, "1"), user(2, "two"), says(3, "2")];
    let file = log(fake.path(), "a");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, lines.map(|line| format!("{line}\n")).concat()).unwrap();
    let copy = async |cut: Cut| {
        let fork = Fork { from: saved("a"), cut, cwd: fake.path().into() };
        fake.agy.fork(fork).await
    };
    let inherited = |saved: &Saved| saved.state.as_ref().map(|state| state.value()["inherited"].clone());
    let asked = || {
        let request = fake.requests(1, "session/fork").pop().unwrap();
        request["params"]["_meta"]["jetbrains"]["air"]["fork"]["messageId"].clone()
    };
    let whole = copy(Cut::End).await.unwrap();
    assert_eq!((asked(), inherited(&whole)), (Value::Null, Some(json!([{ "id": "a", "before": 4 }]))));
    let edit = copy(Cut::Before("s2".into())).await.unwrap();
    assert_eq!(asked(), "step-1");
    assert_eq!(inherited(&edit), Some(json!([{ "id": "a", "before": 2 }])));
    assert_eq!(edit.native_id, "22222222-bbbb");
    copy(Cut::After("s1:text".into())).await.unwrap();
    assert_eq!(asked(), "step-1", "the rest of the turn is kept");
    // Nothing remains before the first prompt, so there is nothing to copy.
    let before = fake.requests(1, "session/fork").len();
    let empty = copy(Cut::Before("s0".into())).await.unwrap();
    assert_eq!((empty.native_id.as_str(), empty.state), (ID, None));
    assert_eq!(fake.requests(1, "session/fork").len(), before);
    assert!(copy(Cut::Before("s1:text".into())).await.unwrap_err().has_code("no-message"));
    assert!(copy(Cut::After("s9".into())).await.unwrap_err().has_code("no-message"));
    assert_eq!(fake.requests(1, "session/close").len(), 4, "copies are left on disk");
}

#[tokio::test]
async fn an_old_version_is_not_trusted_with_a_cut() {
    let old = json!({ "protocolVersion": 1, "agentInfo": { "version": "1.5.27" } });
    let fake = Fake::new(|_| vec![script_with(vec![reply("initialize", vec![result(old)])], vec![])]);
    let file = log(fake.path(), "a");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, format!("{}\n{}\n", user(0, "one"), user(1, "two"))).unwrap();
    let fork = Fork { from: saved("a"), cut: Cut::Before("s1".into()), cwd: fake.path().into() };
    // It would copy everything without saying so.
    assert!(fake.agy.fork(fork).await.unwrap_err().has_code("outdated-program"));
}

#[tokio::test]
async fn shows_subagents_and_their_own_logs() {
    let book = Book::new();
    let args = json!({ "Role": "Helper", "Prompt": "Look", "TypeName": "self" });
    let started = "Created the following subagent:\n{\n  \"conversationId\":  \"kid-1\",\n  \"x\": 1\n}";
    let idle = "Subagent kid-1 has gone idle. This was the subagent's most recent response: Found it";
    book.log("a", &[
        user(0, "go"),
        planner(1, json!({ "tool_calls": [{ "name": "invoke_subagent", "args": args }] })),
        tool(2, json!({ "content": started })),
        system(3, "system", idle),
        system(4, "kid-1", "One more thing"),
    ]);
    let records = book.file("a").parent().unwrap().parent().unwrap().join("subagents");
    std::fs::create_dir_all(&records).unwrap();
    let record = json!({ "subagentDescriptor": { "typeName": "self", "role": "Helper" } });
    std::fs::write(records.join("kid-1.json"), record.to_string()).unwrap();
    book.log("kid-1", &[system(0, "a", "Look")]);
    (1..=120).for_each(|index| book.log("kid-1", &[user(index, "again")]));
    book.log("kid-1", &[says(121, "Found it")]);

    let timeline = book.read(&saved("a"), None).await;
    let Body::Call(call) = &timeline.items[1].body else { panic!() };
    assert_eq!(call.agent.as_ref().unwrap().id.as_ref(), "kid-1");
    let inbound = |index: usize| match &timeline.items[index].body {
        Body::Notice(Notice { kind: NoticeKind::Agent, inbound: Some(from), detail, .. }) => {
            (from.delivery, from.name.clone().unwrap(), detail.clone())
        }
        other => panic!("{other:?}"),
    };
    assert_eq!(inbound(3), (Delivery::Completed, "Helper".into(), "Found it".into()));
    assert_eq!(inbound(4), (Delivery::Message, "Helper".into(), "One more thing".into()));

    let page = book.agy.agent(saved("a"), "kid-1".into(), None).await.unwrap();
    assert_eq!((page.prompt.as_str(), page.title.as_str()), ("Look", "Helper"));
    assert_eq!((page.items.len(), page.status), (100, WorkStatus::Completed));
    let rest = book.agy.agent(saved("a"), "kid-1".into(), page.before).await.unwrap();
    assert_eq!((rest.items.len(), rest.before), (21, None));
    let stranger = book.agy.agent(saved("a"), "a".into(), None).await.unwrap_err();
    assert!(stranger.has_code("no-agent"));
}

#[tokio::test]
async fn images_come_only_from_the_conversations_own_folder() {
    let book = Book::new();
    let own = book.home.path().join(".gemini/antigravity-cli/brain/a/up.png");
    let outside = book.home.path().join("secret.png");
    std::fs::create_dir_all(own.parent().unwrap()).unwrap();
    std::fs::write(&own, b"image").unwrap();
    std::fs::write(&outside, b"secret").unwrap();
    let media = |path: &PathBuf| json!({ "mime_type": "image/png", "uri": path });
    let mut line = user(0, "look");
    line["media"] = json!([media(&own), media(&outside)]);
    book.log("a", &[line]);
    let timeline = book.read(&saved("a"), None).await;
    let Body::User(message) = &timeline.items[0].body else { panic!() };
    assert!(matches!(message.images[0], Image::Saved { index: 0, .. }));
    let read = |index| book.agy.image(saved("a"), "s0".into(), index);
    assert_eq!(read(0).await.unwrap(), b"image");
    assert!(read(1).await.unwrap_err().has_code("no-image"));
    assert!(read(2).await.unwrap_err().has_code("no-image"));
}

#[tokio::test]
#[ignore = "a measurement"]
async fn a_hundred_megabytes() {
    let book = Book::new();
    let block = "lorem ipsum ".repeat(850);
    let line = |n: u64| if n % 2 == 0 { user(n, &block) } else { says(n, &block) };
    let lines: String = (0..10_000).map(|n| format!("{}\n", line(n))).collect();
    book.append("a", &lines);
    let time = std::time::Instant::now();
    let first = book.read(&saved("a"), None).await;
    println!("{} MB, all: {:?}", lines.len() / 1_000_000, time.elapsed());
    book.log("a", &[user(10_000, "more")]);
    let time = std::time::Instant::now();
    let second = book.read(&saved("a"), Some(first)).await;
    println!("one more: {:?}", time.elapsed());
    let time = std::time::Instant::now();
    book.read(&saved("a"), Some(second.clone())).await;
    println!("unchanged: {:?}", time.elapsed());
    assert_eq!(second.items.len(), 10_001);
}
