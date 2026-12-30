//! Every reply, checked by the code that reads it on the desktop.
//!
//! The validators are TypeScript. Node 24 runs them from the repository as they
//! are; where it is missing the test says that it was skipped.

use crate::{
    fake::{agent_page, call, exited, notice, result, said, shell},
    reader::{Reader, id, list},
    world::{TASK, World, within},
};
use base::{Millis, Topic};
use chat::{ChangesRead, ContentRead, Part, ToolRead, ToolRef};
use harness::{
    Ask, AskKind, Body, Choice, ContextUsage, Delivery, Event, Image, Inbound, Item, Json,
    NativeAgent, Notice, NoticeKind, Phase, PlanUsage, Question, QuotaStatus, Tone, ToolCall,
    ToolKind, UsageWindow, Work, WorkKind, WorkStatus,
};
use serde_json::{Value, json};
use session::{Envelope, Message, NewChild};
use std::{path::PathBuf, process::Stdio, sync::Arc};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
};

struct Desktop {
    #[expect(dead_code, reason = "ends with the test")]
    process: Child,
    input: ChildStdin,
    output: Lines<BufReader<ChildStdout>>,
}

impl Desktop {
    /// `None` if this machine cannot run the validators. If it can and they do
    /// not load, that is a failure.
    async fn start() -> Option<Self> {
        let version = Command::new("node").arg("--version").output().await.ok()?;
        let version = String::from_utf8_lossy(&version.stdout).into_owned();
        let major = version.trim().trim_start_matches('v').split('.').next()?.parse::<u32>();
        if major.ok()? < 24 {
            return None;
        }
        let here = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let repository = here.ancestors().nth(4).unwrap().to_owned();
        let mut process = Command::new("node")
            .args(["--no-warnings", "--experimental-transform-types"])
            .arg(here.join("tests/chat/contract.mjs"))
            .arg(repository)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let input = process.stdin.take().unwrap();
        let mut output = BufReader::new(process.stdout.take().unwrap()).lines();
        let ready = output.next_line().await.unwrap();
        assert_eq!(ready.as_deref(), Some("ready"), "the validators did not load");
        Some(Self { process, input, output })
    }

    async fn ask(&mut self, op: &str, args: Value) -> Result<Value, String> {
        let line = json!({ "op": op, "args": args }).to_string() + "\n";
        self.input.write_all(line.as_bytes()).await.unwrap();
        let answer = self.output.next_line().await.unwrap().expect("the validators ended");
        let mut answer: Value = serde_json::from_str(&answer).unwrap();
        match answer.get("error") {
            Some(error) => Err(error.as_str().unwrap().to_owned()),
            None => Ok(answer["ok"].take()),
        }
    }
    async fn accepts(&mut self, op: &str, args: Value) -> Value {
        match self.ask(op, args.clone()).await {
            Ok(answer) => answer,
            Err(error) => panic!("{op}: {error}\n{:.3000}", args.to_string()),
        }
    }
}

/// Something of everything an agent can report.
fn everything(uploads: &std::path::Path) -> Vec<Body> {
    let picture = |index| Image::Saved { mime: "image/png".into(), index };
    let native = |id: &str, kind, name: &str, input: Value, agent: Option<NativeAgent>| {
        Body::Call(ToolCall {
            call_id: id.into(),
            kind,
            title: "Agent".into(),
            name: name.into(),
            input: Json::from_value(&input),
            agent,
        })
    };
    let agent = |status| NativeAgent {
        id: "agent-1".into(),
        model: Some("small".into()),
        status,
        detail: Some("Found\nit.".into()),
    };
    let tool = |id: &str, tool: &str, input: Value| {
        call(id, ToolKind::Mcp, json!({ "server": "elevenex", "tool": tool, "arguments": input }))
    };
    let answer = |id: &str, data: Value| result(id, &json!({ "data": data }).to_string());
    let with = |body: Body, change: fn(&mut harness::ToolResult)| match body {
        Body::Result(mut result) => {
            change(&mut result);
            Body::Result(result)
        }
        body => body,
    };
    let from = |inbound: Option<Inbound>, detail: &str| {
        Body::Notice(Notice {
            kind: NoticeKind::Agent,
            tone: Tone::Success,
            title: "Report from Atlas".into(),
            detail: detail.into(),
            inbound,
        })
    };
    let inbound = |delivery| Inbound {
        name: Some("Atlas".into()),
        agent_id: Some("agent-1".into()),
        delivery,
        withheld: false,
    };
    let upload = uploads.join("1").join("0b0e3f4e-0000-4000-8000-000000000001").join("a.png");
    let user = |text: String, images, steered: bool| {
        Body::User(harness::UserMessage { text, images, editable: !steered, steered })
    };
    let message = |purpose, steered| {
        let from = session::Sender {
            session: base::SessionId::from_row(77),
            task: Some(TASK),
            title: Some("Lead".into()),
            harness: "codex".into(),
            model: Some("gpt".into()),
            effort: Some("high".into()),
            purpose,
            id: base::uuid(),
        };
        let envelope = Envelope {
            text: "Do <this>".into(),
            from: Some(from),
            mentions: vec![session::Mention {
                session: base::SessionId::from_row(5),
                title: "Earlier".into(),
                snapshot: "secret".into(),
            }],
            ..Envelope::default()
        };
        user(envelope.encode(&session::Guidance::default()), vec![], steered)
    };
    let news = {
        let update = |outcome, reply: &str| session::Update {
            session: base::SessionId::from_row(9),
            title: Some("Child".into()),
            outcome,
            assignment: 3,
            cut: true,
            reply: reply.into(),
        };
        let updates = vec![
            update(session::Outcome::Done, "Did it."),
            update(session::Outcome::Decision, ""),
            update(session::Outcome::Cancelled, ""),
        ];
        let envelope = Envelope { updates, ..Envelope::default() };
        user(envelope.encode(&session::Guidance::default()), vec![], true)
    };
    vec![
        user(format!("Look\n\n[a.png](<{}>)", upload.display()), vec![picture(0)], false),
        Body::Thinking { text: "Hm \u{1} \"quoted\" \\ 😀\u{2028}".into() },
        said("On it", Some(Phase::Commentary)),
        call(
            "read",
            ToolKind::Read,
            json!({ "file_path": "src/a.rs", "commandActions": [
            { "type": "read", "path": "src/a.rs" }, { "type": "read", "name": "b.rs" }] }),
        ),
        result("read", "   1→fn main() {}"),
        call("shell", ToolKind::Shell, json!({ "command": "rg missing\nsecond", "cwd": "/w" })),
        exited("shell", "", 1),
        call("fails", ToolKind::Shell, shell("make")),
        exited("fails", "boom", 2),
        call("glob", ToolKind::Glob, json!({ "pattern": "*.rs" })),
        result("glob", "a.rs\nb.rs\n"),
        call(
            "todo",
            ToolKind::Todos,
            json!({ "todos": [{ "status": "completed" }, { "status": "x" }] }),
        ),
        call(
            "mcp",
            ToolKind::Mcp,
            json!({ "server": "db", "tool": "mcp__db__runQuery_by_id.url-cwd" }),
        ),
        with(result("mcp", "{}"), |result| result.failed = true),
        call("web", ToolKind::WebSearch, json!({ "action": { "url": "https://e.com" } })),
        call("ask", ToolKind::Ask, json!({ "questions": [{ "question": "Which?" }] })),
        call("skill", ToolKind::Skill, json!({ "skill": "review" })),
        call("changes", ToolKind::FileChanges, json!({ "changes": [1, 2] })),
        call("other", ToolKind::Other, json!({ "title": "", "query": 5 })),
        call(
            "edit",
            ToolKind::Edit,
            json!({ "file_path": "a.rs", "new_string": "n".repeat(40_000) }),
        ),
        result("edit", &"long ".repeat(9_000)),
        call("shot", ToolKind::ViewImage, json!({})),
        with(result("shot", ""), |result| {
            result.images = vec![
                Image::Saved { mime: "image/png".into(), index: 0 },
                Image::Saved { mime: "image/tiff".into(), index: 1 },
            ];
        }),
        result("orphan", "nobody asked"),
        native(
            "n1",
            ToolKind::Agent,
            "Task",
            json!({ "description": "Map it", "subagent_type": "explorer" }),
            Some(agent(None)),
        ),
        result("n1", "started"),
        native(
            "n2",
            ToolKind::Agent,
            "Task",
            json!({ "prompt": "Quick" }),
            Some(NativeAgent { id: "agent-2".into(), ..agent(Some(WorkStatus::Closed)) }),
        ),
        native(
            "n3",
            ToolKind::AgentMessage,
            "send_input",
            json!({ "message": "More" }),
            Some(agent(None)),
        ),
        result("n3", "ok"),
        native(
            "n4",
            ToolKind::AgentMessage,
            "wait",
            json!({ "receiverThreadIds": ["agent-1", "agent-1", ""] }),
            None,
        ),
        with(result("n4", ""), |result| {
            let states = json!({ "agent-1": { "status": "completed", "message": "Done." }, "x y": "running" });
            result.detail = Some(Json::from_value(&states));
        }),
        native("n5", ToolKind::AgentMessage, "close_agent", json!({}), Some(agent(None))),
        with(result("n5", "no such agent"), |result| result.failed = true),
        tool(
            "e1",
            "create_session",
            json!({ "name": "Review", "provider": "codex", "requestId": "r" }),
        ),
        answer(
            "e1",
            json!({ "sessionId": 8, "name": "Review", "taskId": 1, "provider": "codex", "promptStatus": "queued" }),
        ),
        tool("e2", "await_session_event", json!({ "sessionIds": [8, 8, -1] })),
        answer(
            "e2",
            json!({ "sessionId": 8, "assignmentId": 3, "status": "completed", "event": "completed",
            "reply": { "id": "x", "text": "**Ready.**", "truncated": false,
                "changes": { "files": [{ "path": "a", "status": "A", "add": 1, "del": 0 }], "total": 4 } } }),
        ),
        tool("e3", "send_session_message", json!({ "to": "parent", "message": "Hello" })),
        answer("e3", json!({ "sessionId": 7, "disposition": "queued", "messageId": base::uuid() })),
        tool("e4", "read_session", json!({ "sessionId": 8 })),
        answer("e4", json!({ "sessionId": 8, "returnedTurns": 1 })),
        tool("e5", "cancel_session_delegation", json!({ "sessionId": 8 })),
        result("e5", &json!({ "error": { "message": "Not yours" } }).to_string()),
        tool("e6", "list_todos", json!({})),
        from(Some(inbound(Delivery::Completed)), "All\ngood"),
        from(Some(Inbound { withheld: true, name: None, ..inbound(Delivery::Message) }), ""),
        from(None, ""),
        notice(NoticeKind::Compaction, Tone::Info, "Compacted"),
        notice(NoticeKind::Retry, Tone::Warning, "Trying again"),
        message(session::Purpose::Message, true),
        news,
        Body::Error { text: "Overloaded".into() },
        said("See\n![shot](out/a.png)\n![clip](out/b.mp4)", Some(Phase::Final)),
        said("", Some(Phase::Final)),
        said(&format!("Long 😀 {}", "word ".repeat(20_000)), Some(Phase::Final)),
        message(session::Purpose::Message, false),
        said("Woken.", None),
        message(session::Purpose::Assignment, false),
        notice(NoticeKind::Interruption, Tone::Info, "Stopped"),
        user("plain".into(), vec![picture(0), picture(1)], false),
        said("Just words.", None),
    ]
}

#[tokio::test]
async fn the_desktop_accepts_every_reply() {
    let Some(mut desktop) = Desktop::start().await else {
        eprintln!("skipped: Node 24 is needed to run the desktop's validators");
        return;
    };
    let world = World::new().await;
    let session = world.session().await;
    let uploads = world.dir.path().join("uploads");
    world.sends(session, "begin").await;
    let mut talk = world.fake.next().await;
    let prompt = talk.prompt().await;
    let mut viewer = world.chat.watch(TASK, session, None, None).await.unwrap();
    let watch = json!({ "taskId": TASK, "sessionId": session, "opening": true });
    let mut reader = Reader::default();
    let (mut after, mut first) = (Value::Null, true);

    // Live, one after the other, with every update checked as a frame.
    let begun = talk.begins(&prompt).await;
    let mut items: Vec<Arc<Item>> = vec![begun.clone()];
    for body in everything(&uploads) {
        items.push(talk.item(body).await);
    }
    talk.emit(Event::Plan(PlanUsage {
        plan: Some("max".into()),
        status: QuotaStatus::Warning,
        windows: vec![UsageWindow {
            id: "5h".into(),
            label: "5 hours".into(),
            remaining: 12.5,
            resets_at: Some(Millis(1_800_000_000_000)),
        }],
        at: Millis(1_800_000_000_123),
    }))
    .await;
    let work = |id: &str, kind| Work {
        id: id.into(),
        kind,
        title: "Watch".into(),
        detail: "line\ntwo".into(),
        status: WorkStatus::Running,
        started_at: Some(Millis(5)),
        background: true,
        can_stop: true,
        can_background: false,
        call_id: Some("n1".into()),
        tokens: Some(5),
        tool_uses: None,
    };
    let native = WorkKind::Agent {
        agent_id: "agent-1".into(),
        name: Some("Atlas".into()),
        role: Some("explorer".into()),
        model: Some("small".into()),
        effort: None,
        context: Some(ContextUsage { tokens: 10, limit: 100 }),
    };
    talk.emit(Event::Work(vec![work("a", native), work("b", WorkKind::Task)])).await;
    let ask =
        |id: &str, kind| Ask { id: id.into(), at: Millis(1), kind, call_id: None, agent_id: None };
    let choice = |label: &str| Choice { label: label.into(), detail: "d".into() };
    let asks = [
        AskKind::Permission {
            title: "Run it?".into(),
            description: "Because".into(),
            input: Json::from_value(&json!({ "command": "x".repeat(20_000) })),
            can_always: true,
        },
        AskKind::Plan { text: "# Plan".into() },
        AskKind::Questions {
            message: "Choose".into(),
            questions: vec![Question {
                id: "q".into(),
                text: "Which?".into(),
                multiple: true,
                choices: vec![choice("A"), choice("B")],
            }],
            blocking: true,
        },
        AskKind::Confirm { title: "Sure?".into(), source: "db".into(), description: "x".into() },
        AskKind::Link { message: "Sign in".into(), url: "https://e.com".into() },
        AskKind::Unsupported { message: "A form".into() },
    ];
    for (n, kind) in asks.into_iter().enumerate() {
        let id = format!("ask-{n}");
        talk.asks(ask(&id, kind)).await;
        let mark = talk.mark().await;
        while reader.state["context"]["tokens"] != mark {
            let update = serde_json::to_value(viewer.next().await.unwrap()).unwrap();
            let args = json!({ "update": update, "watch": watch, "after": after, "first": first });
            desktop.accepts("frame", args).await;
            reader.apply(&update);
            (after, first) = (update["page"]["cursor"].clone(), false);
        }
        let state = &reader.state;
        let asked =
            if state["permission"].is_null() { &state["question"] } else { &state["permission"] };
        assert_eq!((&asked["id"], &state["phase"]), (&json!(id), &json!("waiting")));
        talk.emit(Event::Withdrawn { id: id.into() }).await;
    }
    world.sends(session, "wait\nfor it").await;
    let page = |page: &Value, opening: bool| json!({ "page": page, "task": TASK, "session": session, "opening": opening });
    let running = world.open(session).await;
    desktop.accepts("page", page(&running, true)).await;
    // Rows of every kind are recognized by what the desktop kept of them.
    let known = desktop.accepts("proof", json!({ "items": running["items"] })).await;
    let again = within(world.chat.open(TASK, session, known.as_str())).await;
    assert_eq!((list(&again["items"]).len(), list(&again["reuse"]).len()), (0, 1));

    headings(&mut desktop, &reader, &items).await;

    // Finished, saved and folded.
    world.fake.save(&talk.native_id, &items);
    world.changes.compared(session, &items[1].id, "net.rs");
    world.bus.publish(Topic::History(session));
    talk.emit(Event::Work(vec![])).await;
    talk.ends().await;
    let next = talk.prompt().await;
    items.push(talk.begins(&next).await);
    talk.ends().await;
    let mark = talk.mark().await;
    world.until(session, |state| state["context"]["tokens"] == mark).await;
    let opened = world.open(session).await;
    desktop.accepts("page", page(&opened, true)).await;
    let folded: Vec<&Value> =
        list(&opened["items"]).iter().filter(|row| row.get("completedTurn").is_some()).collect();
    assert_eq!(folded.len(), 2);

    // Every page in both directions.
    let mut edge = opened["items"].as_array().unwrap().last().unwrap()["id"].clone();
    while let Some(before) = edge.as_str() {
        let earlier = within(world.chat.before(TASK, session, before)).await;
        desktop.accepts("page", page(&earlier, false)).await;
        edge = earlier["before"].clone();
    }
    let mut edge = json!(begun.id);
    while let Some(after) = edge.as_str() {
        let later = within(world.chat.after(TASK, session, after)).await;
        desktop.accepts("page", page(&later, false)).await;
        edge = later["next"].clone();
    }

    folded_turns(&mut desktop, &world, session, &folded).await;
    tools(&mut desktop, &world, session, &reader).await;
    reopening(&mut desktop, &world, session, &opened).await;
    lists(&mut desktop, &world, session, &items).await;
}

/// The desktop works out headings itself once it has the evidence. Both have to
/// say the same.
async fn headings(desktop: &mut Desktop, reader: &Reader, items: &[Arc<Item>]) {
    let mut compared = 0;
    for item in items {
        let row = reader.row(&item.id);
        let details = &row["toolDetails"];
        let args = match &item.body {
            Body::Call(call) => json!({
                "tool": { "toolKind": call.kind.as_str(), "toolName": call.title },
                "input": call.input.value(),
            }),
            Body::Result(result) if row.get("invocation").is_some() => json!({
                "tool": { "toolKind": row["invocation"]["toolKind"], "toolName": "x" },
                "input": {},
                "result": { "text": result.text, "error": row["error"], "truncated": false,
                    "execution": result.execution.as_ref().map(|known| json!({
                        "exitCode": known.exit_code, "outputIsText": known.output_is_text })) },
                "output": serde_json::from_str(&result.text).unwrap_or(json!(result.text)),
            }),
            _ => continue,
        };
        let theirs = desktop.accepts("heading", args).await;
        if matches!(item.body, Body::Call(_)) {
            assert_eq!(details["summary"], theirs["summary"], "{item:?}");
        }
        // The server of an MCP tool is on the call.
        if row["kind"] == "tool_use" || row["invocation"]["toolKind"] != "mcp" {
            assert_eq!(details.get("meta"), theirs.get("meta"), "{item:?}");
        }
        compared += 1;
    }
    assert!(compared > 30);
}

async fn folded_turns(
    desktop: &mut Desktop,
    world: &World,
    session: base::SessionId,
    folded: &[&Value],
) {
    for row in folded {
        let turn = &row["completedTurn"];
        let revision = turn["revision"].as_str().unwrap().to_owned();
        let read = world.chat.activity(TASK, session, id(row).to_owned(), revision.clone(), 0);
        let reply = within(read).await;
        let input = json!({ "taskId": TASK, "sessionId": session, "requestId": "r",
            "turnId": row["id"], "revision": revision, "offset": 0 });
        desktop.accepts("timeline", json!({ "reply": reply, "input": input })).await;
        assert_eq!(reply["total"], turn["total"]);
        for line in list(&reply["timeline"]).iter().filter(|line| line["kind"] == "call") {
            let tool = |id: &Value| ToolRef {
                id: id.as_str().unwrap().into(),
                revision: revision.clone(),
            };
            let result = line.get("resultId").map(tool);
            let read = ToolRead {
                turn: Some(id(row).to_owned()),
                item: tool(&line["id"]),
                result: result.clone(),
            };
            let details = within(world.chat.tool(TASK, session, read)).await;
            let input = json!({ "taskId": TASK, "sessionId": session, "requestId": "r",
                "turnId": row["id"], "item": { "id": line["id"], "revision": revision },
                "result": result.map(|r| json!({ "id": r.id, "revision": r.revision })) });
            let mut input = input;
            if input["result"].is_null() {
                input.as_object_mut().unwrap().remove("result");
            }
            desktop.accepts("tool", json!({ "reply": details, "input": input })).await;
        }
        let stale = "0".repeat(64);
        let read = world.chat.activity(TASK, session, id(row).to_owned(), stale, 0).await;
        assert!(read.err().unwrap().has_code("content-changed"));
    }
}

async fn tools(desktop: &mut Desktop, world: &World, session: base::SessionId, reader: &Reader) {
    let rows = reader.rows.iter().filter(|row| row.get("toolDetails").is_some());
    for row in rows {
        let refer = |id: &Value, details: &Value| ToolRef {
            id: id.as_str().unwrap().into(),
            revision: details["revision"].as_str().unwrap().into(),
        };
        let item = refer(&row["id"], &row["toolDetails"]);
        let receipt = row.get("receipt").map(|r| refer(&r["id"], &r["toolDetails"]));
        let mut input = json!({ "taskId": TASK, "sessionId": session, "requestId": "r",
            "item": { "id": item.id, "revision": item.revision } });
        if let Some(receipt) = &receipt {
            input["result"] = json!({ "id": receipt.id, "revision": receipt.revision });
        }
        let read = ToolRead { turn: None, item, result: receipt };
        let reply = within(world.chat.tool(TASK, session, read)).await;
        desktop.accepts("tool", json!({ "reply": reply, "input": input })).await;
        if row["id"] == "edit" {
            let input: Value =
                serde_json::from_str(reply["item"]["record"]["input"].as_str().unwrap()).unwrap();
            assert_eq!(input["file_path"], "a.rs", "shortened input still parses");
            assert_eq!(reply["result"]["record"]["truncated"], true);
        }
    }
    let read =
        |offset| ContentRead { item: "edit:result".into(), part: Part::Text, offset, source: None };
    let page = world.chat.content(TASK, session, read(16_000)).await.unwrap();
    assert_eq!((page.next_offset, page.total), (Some(32_000), 45_000));
    assert!(world.chat.content(TASK, session, read(45_001)).await.is_err());
}

/// The desktop describes what it kept, gets the difference and puts the opening
/// together again.
async fn reopening(desktop: &mut Desktop, world: &World, session: base::SessionId, opened: &Value) {
    let rows = opened["items"].clone();
    let count = list(&rows).len();
    let mut kept = rows.clone();
    // An older copy: one row is different, and the last ones are not there yet.
    kept[1]["text"] = "something else".into();
    kept.as_array_mut().unwrap().truncate(count - 1);
    let copies = [(rows.clone(), 0), (kept, 2), (json!([rows[0]]), count - 1)];
    for (copy, sent) in copies {
        let known = desktop.accepts("proof", json!({ "items": copy })).await;
        let page = within(world.chat.open(TASK, session, known.as_str())).await;
        let args = json!({ "page": page, "task": TASK, "session": session, "opening": true, "known": known });
        desktop.accepts("page", args).await;
        assert_eq!(list(&page["items"]).len(), sent);
        let base = json!({ "known": known, "items": copy });
        let restored = desktop.accepts("restore", json!({ "page": page, "base": base })).await;
        assert_eq!(restored, rows);
    }
    // A text that has grown since is sent from where it was.
    let mut tip = rows.clone();
    let last = tip.as_array_mut().unwrap();
    last.truncate(count - 1);
    assert_eq!(last[count - 2]["kind"], "assistant");
    let whole = last[count - 2]["text"].as_str().unwrap().to_owned();
    last[count - 2]["text"] = whole[..4].into();
    let known = desktop.accepts("proof", json!({ "items": tip })).await;
    let page = within(world.chat.open(TASK, session, known.as_str())).await;
    let reuse = list(&page["reuse"]);
    assert_eq!(reuse.last().unwrap()["append"], whole[4..]);
    let base = json!({ "known": known, "items": tip });
    let restored = desktop.accepts("restore", json!({ "page": page, "base": base })).await;
    assert_eq!(restored, rows);
    for bad in ["", "1_", "1_1.x.y", "2_1.aa.bb"] {
        assert!(world.chat.open(TASK, session, Some(bad)).await.is_err(), "{bad}");
    }
}

async fn lists(
    desktop: &mut Desktop,
    world: &World,
    session: base::SessionId,
    items: &[Arc<Item>],
) {
    let tools: Vec<_> = items.iter().skip(1).take(40).cloned().collect();
    *world.fake.agent.lock() = Some(agent_page("agent-1", tools));
    let reply = within(world.chat.agent(TASK, session, "agent-1".into(), None)).await;
    desktop.accepts("agent", json!({ "reply": reply, "agentId": "agent-1" })).await;
    assert!(reply["before"].is_string());
    let catalog = within(world.chat.catalog("claude", true)).await;
    desktop.accepts("catalog", json!({ "reply": catalog, "provider": "claude" })).await;
    let reply = within(world.chat.commands(TASK, session, "claude")).await;
    let target = json!({ "taskId": TASK, "sessionId": session, "provider": "claude" });
    desktop.accepts("slash", json!({ "reply": reply, "target": target })).await;
    assert_eq!(list(&reply["items"]).len(), 2);
    let turn = items[1].id.to_string();
    let read = world.chat.changes(TASK, session, turn.clone(), ChangesRead::default());
    let reply = within(read).await;
    desktop.accepts("changes", json!({ "reply": reply, "turnId": turn, "source": "net" })).await;
}

/// Conversations that work for each other, seen from both sides.
#[tokio::test]
async fn the_desktop_accepts_delegated_work() {
    let Some(mut desktop) = Desktop::start().await else {
        eprintln!("skipped: Node 24 is needed to run the desktop's validators");
        return;
    };
    let world = World::new().await;
    let lead = world.session().await;
    let new = NewChild {
        request: "r".into(),
        text: "Review it".into(),
        name: Some("Review".into()),
        harness: Some("codex".into()),
        ..NewChild::default()
    };
    let child = world.sessions.delegate(lead, new).await.unwrap().assignment.child;
    let mut talk = world.other.next().await;
    let prompt = talk.prompt().await;
    talk.begins(&prompt).await;
    talk.calls("c", ToolKind::Read, json!({ "file_path": "a.rs" })).await;
    let state =
        world.until(lead, |state| state["work"]["sessions"][0]["detail"] == "Reading a.rs").await;
    let delegate = &state["work"]["sessions"][0];
    assert_eq!((&delegate["status"], &delegate["toolUses"]), (&json!("running"), &json!(1)));
    assert_eq!(state["work"]["totalSessionsRunning"], 1);
    let check = |page: Value, session| json!({ "page": page, "task": TASK, "session": session, "opening": true });
    desktop.accepts("page", check(world.open(lead).await, lead)).await;

    // While the lead does nothing but wait, whoever reads the child knows.
    let wait = session::Wait {
        sessions: vec![child],
        after: None,
        limit: std::time::Duration::from_secs(60),
    };
    tokio::select! {
        over = world.sessions.wait(Some(lead), wait) => panic!("nothing happened yet: {over:?}"),
        state = world.until(child, |state| state["delegation"]["parentWaiting"] == true) => {
            assert_eq!(state["delegation"]["parent"]["sessionId"], json!(lead));
        }
    }
    desktop.accepts("page", check(world.open(child).await, child)).await;

    let message = Message { request: "m".into(), text: "Faster".into(), ..Message::default() };
    world.sessions.message(lead, session::Address::Session(child), message).await.unwrap();
    let steer = talk.prompt().await;
    talk.shows(&steer, true).await;
    talk.says("Looks good.").await;
    talk.ends().await;
    let mut news = world.fake.next().await;
    let prompt = news.prompt().await;
    let update = news.begins(&prompt).await;
    let state = world
        .until(lead, |state| {
            state["work"]["sessions"][0]["status"] == "completed"
                && state["activePromptId"] == *update.id
        })
        .await;
    assert!(state["work"]["sessions"][0]["endedAt"].is_string());
    let page = world.open(lead).await;
    let update = &page["items"][0]["sender"]["updates"][0];
    assert_eq!(
        (&update["outcome"], &update["reply"]),
        (&json!("completed"), &json!("Looks good."))
    );
    assert_eq!(page["items"][0]["text"], "Review finished.");
    desktop.accepts("page", check(page, lead)).await;

    let state = world.until(child, |state| state["delegation"]["returns"].is_array()).await;
    assert_eq!(state["delegation"]["parent"]["sessionId"], json!(lead));
    assert_eq!(state["delegation"]["parentWaiting"], Value::Null);
    let page = world.open(child).await;
    let turn = &page["items"][0];
    assert_eq!(turn["sender"]["purpose"], "assignment");
    assert_eq!(turn["completedTurn"]["events"], 1, "the message joined the work");
    desktop.accepts("page", check(page, child)).await;
}
