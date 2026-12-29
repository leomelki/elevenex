//! Real Inbox dispatch, checkouts, authorization and JSON-RPC. Only the
//! provider is scripted. It holds each turn open while the test calls MCP.

use crate::world::{World, session};
use base::{Result, SessionId, TaskId};
use harness::Later;
use mcp::{Answer, Effect, Info, ToolSet};
use serde_json::{Map, Value, json};
use session::Phase;
use std::sync::Arc;

struct Outside;
impl ToolSet for Outside {
    fn list(&self) -> Vec<Info> {
        vec![Info {
            name: "outside",
            about: "Ordinary extension.",
            schema: json!({"type":"object"}),
            effect: Effect::Reads,
        }]
    }

    fn call<'a>(
        &'a self,
        _: SessionId,
        _: &'a str,
        _: Map<String, Value>,
    ) -> Later<'a, Result<Answer>> {
        Box::pin(async { Ok(json!({"called": true}).into()) })
    }
}

async fn user(world: &World, mut command: Value) -> Value {
    command["requestId"] = base::uuid().into();
    let request = serde_json::from_value(command).unwrap();
    world.sessions.inbox_command(request).await.unwrap()
}

async fn start(world: &World, main: bool) -> (SessionId, Value) {
    let command = if main {
        json!({"kind":"main", "text":"hold and summarize"})
    } else {
        let project = world.work.task(world.task).await.unwrap().project_id;
        json!({"kind":"new", "projectId":project, "title":"Checkout", "text":"hold and review"})
    };
    let receipt = user(world, command).await;
    let id = receipt["outcomeId"].as_i64().unwrap();
    let detail = world.sessions.inbox_detail(id, None).await.unwrap();
    let owner = session(&detail["outcome"]["ownerId"]);
    running(world, owner).await;
    (owner, detail["outcome"].clone())
}

async fn running(world: &World, owner: SessionId) {
    world
        .until(owner, |snapshot| snapshot.turn.phase == Phase::Running || snapshot.error.is_some())
        .await;
    let snapshot = world.sessions.snapshot(owner).await.unwrap();
    assert_eq!(snapshot.turn.phase, Phase::Running, "{:?}", snapshot.error);
}

async fn discovery(world: &World, caller: SessionId) -> (String, Vec<Value>) {
    let hello = world.ask(caller, &world.body("initialize", json!({}))).await;
    let list = world.ask(caller, &world.body("tools/list", json!({}))).await;
    (
        hello["result"]["instructions"].as_str().unwrap().to_owned(),
        list["result"]["tools"].as_array().unwrap().clone(),
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn discovery_and_dispatch_are_grant_bound_in_both_directions() {
    let world = World::managed(vec![Arc::new(Outside)]).await;
    assert!(discovery(&world, SessionId::from_row(999_999)).await.1.is_empty());
    let (main, _) = start(&world, true).await;
    assert!(discovery(&world, main).await.1.is_empty());
    let rows = world.call("list_sessions", json!({})).await;
    assert_eq!(rows["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(rows["sessions"][0]["sessionId"], json!(world.me));
    let close = json!({"taskId":world.task,"userRequested":true,"stopRunning":true});
    assert_eq!(world.refused("finish_task", close).await.0, "inbox-scope");
    let (lead, outcome) = start(&world, false).await;
    let (instructions, tools) = discovery(&world, lead).await;
    assert!(instructions.contains("outcome") && !instructions.contains("create_session"));
    let names = tools.iter().map(|tool| tool["name"].as_str().unwrap()).collect::<Vec<_>>();
    for wanted in [
        "context",
        "inspect_candidate",
        "save_task_artefact",
        "delegate",
        "send",
        "record",
        "ask",
        "resume_when",
        "present",
        "handoff",
    ] {
        assert!(names.contains(&wanted), "{wanted}");
    }
    assert_eq!(tools.len(), 10);
    for tool in &tools {
        assert_eq!(tool["inputSchema"]["additionalProperties"], false);
        assert_ne!(tool["inputSchema"]["properties"]["sessionId"]["type"], "integer");
    }
    let (ordinary, tools) = discovery(&world, world.me).await;
    assert!(
        ordinary.contains("create_session") && !tools.iter().any(|tool| tool["name"] == "present")
    );
    assert_eq!(world.call("outside", json!({})).await["called"], true);
    for caller in [main, lead] {
        for tool in [
            "outside",
            "list_projects",
            "create_task",
            "run_terminal",
            "send_session_message",
            "write_artefact_file",
        ] {
            let refused = world.call_as(caller, tool, json!({})).await.unwrap_err();
            assert_eq!(refused.0, "inbox-scope", "{tool}");
        }
    }
    assert_eq!(world.call_as(main, "context", json!({})).await.unwrap_err().0, "inbox-scope");
    let preview =
        json!({"id":"review","title":"Receipt","format":"html","body":"<main>Order 7</main>"});
    assert_eq!(
        world.call_as(main, "save_task_artefact", preview.clone()).await.unwrap_err().0,
        "inbox-scope"
    );
    let saved = world.call_as(lead, "save_task_artefact", preview.clone()).await.unwrap();
    assert_eq!(saved["revision"], 1);
    assert!(
        saved["link"]
            .as_str()
            .unwrap()
            .contains(&format!("elevenex-artefact:{}/review@1", outcome["taskId"]))
    );
    assert_eq!(world.call_as(lead, "save_task_artefact", preview).await.unwrap(), saved);
    assert!(
        world
            .call_as(
                lead,
                "save_task_artefact",
                json!({"id":"bad","format":"text","title":"x","path":"../other"})
            )
            .await
            .is_err()
    );
    let task = &outcome["taskId"];
    for (name, args) in [
        ("context", json!({})),
        ("record", json!({"subject":"x","finding":"x"})),
        ("read_session", json!({"sessionId":lead})),
        ("send_session_message", json!({"requestId":"x","sessionId":lead,"message":"go"})),
        ("archive_session", json!({"sessionId":main,"userRequested":true})),
        ("update_session", json!({"sessionId":lead,"name":"Hijacked"})),
        ("await_session_event", json!({"sessionIds":[main,lead],"waitSeconds":0})),
        ("create_session", json!({"requestId":"x","mentionSessionIds":[lead],"prompt":"go"})),
        ("create_session", json!({"requestId":"x","taskId":task,"prompt":"go"})),
        ("finish_task", json!({"taskId":task, "stopRunning":true, "userRequested":true})),
    ] {
        assert_eq!(world.refused(name, args).await.0, "inbox-scope", "{name}");
    }
    user(
        &world,
        json!({"kind":"pause","outcomeId":outcome["id"],"revision":outcome["revision"],
        "generation":outcome["generation"]}),
    )
    .await;
    assert!(discovery(&world, lead).await.1.is_empty());
    for tool in ["context", "record", "outside", "run_terminal"] {
        assert_eq!(world.call_as(lead, tool, json!({})).await.unwrap_err().0, "inbox-scope");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn scoped_calls_bind_one_assignment_and_one_immutable_candidate_to_their_return_path() {
    let world = World::managed(vec![]).await;
    let (lead, parent) = start(&world, false).await;
    let assignment = json!({"title":"Receipt","brief":"hold and inspect receipts"});
    let delegate = world.call_as(lead, "delegate", assignment.clone()).await.unwrap();
    assert_eq!(world.call_as(lead, "delegate", assignment).await.unwrap(), delegate);
    assert_ne!(delegate["task"], parent["taskId"]);
    assert_eq!(delegate["returnTo"], parent["id"]);
    let worker = session(&delegate["owner"]);
    running(&world, worker).await;
    let note = discovery(&world, worker).await.0;
    assert!(note.contains("may get help") && !note.contains("Do it yourself"));
    let context = world.call_as(worker, "context", json!({})).await.unwrap();
    assert_eq!(context["returnTo"], parent["id"]);
    let info = json!({"intent":"inform","target":parent["id"],"text":"Observed missing receipt"});
    assert_eq!(world.call_as(worker, "send", info).await.unwrap()["wakes"], false);
    let record = json!({"subject":"Guest order","finding":"Receipt is missing","requestId":"note"});
    let stored = world.call_as(worker, "record", record.clone()).await.unwrap();
    assert_eq!(stored["passive"], true);
    let query = json!({"query": format!("#{}", stored["event"])});
    let source = world.call_as(lead, "context", query.clone()).await.unwrap();
    assert_eq!(source["records"].as_array().unwrap().len(), 1);
    assert_eq!(source["records"][0]["id"], stored["event"]);
    assert_eq!(source["records"][0]["text"], "Guest order\nReceipt is missing");
    assert_eq!(world.call_as(worker, "record", record).await.unwrap(), stored);
    let conflict = json!({"subject":"Guest order","finding":"Different","requestId":"note"});
    assert_eq!(world.call_as(worker, "record", conflict).await.unwrap_err().0, "inbox-id-reused");
    let watch = json!({"target":delegate["outcome"],"after":0});
    assert_eq!(world.call_as(lead, "resume_when", watch).await.unwrap()["satisfied"], true);
    let checkout =
        world.work.checkout(TaskId::from_row(delegate["task"].as_i64().unwrap())).await.unwrap();
    let path = checkout.path.join("a.txt");
    let contents = format!("{}€ tail", "x".repeat(23_999));
    std::fs::write(&path, &contents).unwrap();
    let present =
        json!({"output":"Receipt","gaps":"Untested in production","basedOn":[stored["event"]]});
    let result = world.call_as(worker, "present", present).await.unwrap();
    std::fs::write(&path, "edited after submission").unwrap();
    let mut read = json!({"result":result["result"]});
    let files = world.call_as(lead, "inspect_candidate", read.clone()).await.unwrap();
    assert_eq!(files["files"][0]["path"], "a.txt");
    assert_eq!(files["candidate"], result["candidate"]);
    read["path"] = "a.txt".into();
    let first = world.call_as(lead, "inspect_candidate", read.clone()).await.unwrap();
    read["offset"] = first["next"].clone();
    let last = world.call_as(lead, "inspect_candidate", read.clone()).await.unwrap();
    assert_eq!(
        format!("{}{}", first["text"].as_str().unwrap(), last["text"].as_str().unwrap()),
        contents
    );
    read["path"] = "../secret.txt".into();
    assert!(world.call_as(lead, "inspect_candidate", read).await.is_err());

    // Even when two projects link the same physical repository, an event
    // address grants neither context nor object access across that boundary.
    let other = world
        .work
        .create_project(work::NewProject {
            name: "Other project".into(),
            appearance: work::Appearance::default(),
            sources: vec![work::Source {
                path: world.dir.join("repo").to_str().unwrap().into(),
                ..Default::default()
            }],
        })
        .await
        .unwrap();
    let request = json!({"kind":"new","projectId":other.project.id,"text":"hold here"});
    let receipt = user(&world, request).await;
    let detail =
        world.sessions.inbox_detail(receipt["outcomeId"].as_i64().unwrap(), None).await.unwrap();
    let outsider = session(&detail["outcome"]["ownerId"]);
    running(&world, outsider).await;
    let unrelated = world.call_as(outsider, "context", query).await.unwrap();
    assert_eq!(unrelated["records"], json!([]));
    let probe = json!({"result":result["result"]});
    assert!(world.call_as(outsider, "inspect_candidate", probe).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn collaborators_can_seek_help_and_cannot_answer_for_the_user_or_create_wait_cycles() {
    let world = World::managed(vec![]).await;
    let (lead, parent) = start(&world, false).await;
    let child = world
        .call_as(
            lead,
            "delegate",
            json!({
                "title":"Search","brief":"hold and improve search",
            }),
        )
        .await
        .unwrap();
    let worker = session(&child["owner"]);
    running(&world, worker).await;
    let peer = world
        .call_as(
            worker,
            "delegate",
            json!({
                "title":"Search indexing","brief":"hold and inspect the index",
            }),
        )
        .await
        .unwrap();
    assert_eq!(peer["returnTo"], child["outcome"]);
    assert_ne!(peer["task"], child["task"]);
    let question = world
        .call_as(
            lead,
            "send",
            json!({
                "intent":"question", "target":child["outcome"], "text":"What is indexed?",
            }),
        )
        .await
        .unwrap();
    assert_eq!(question["wakes"], true);
    let wait = json!({"target":parent["id"],"after":question["event"]});
    assert_eq!(world.call_as(worker, "resume_when", wait).await.unwrap_err().0, "inbox-cycle");
    let reply = json!({"intent":"reply", "replyTo":question["event"], "target":parent["id"], "text":"Titles"});
    let answered = world.call_as(worker, "send", reply.clone()).await.unwrap();
    assert_eq!(world.call_as(worker, "send", reply).await.unwrap(), answered);
    let decision = world
        .call_as(
            worker,
            "ask",
            json!({
                "question":"Should we index drafts?", "choices":["Yes","No"],
                "recommendation":"Keep drafts private", "affected":"Search visibility",
            }),
        )
        .await
        .unwrap();
    assert!(decision["decision"].is_number());
    let blocked =
        world.call_as(worker, "present", json!({"output":"Done","gaps":"Unknown policy"})).await;
    assert_eq!(blocked.unwrap_err().0, "decision-open");
    let handoff = world
        .call_as(worker, "handoff", json!({"brief":"Awaiting visibility policy"}))
        .await
        .unwrap();
    assert!(handoff["checkpoint"].is_number());
    assert!(discovery(&world, worker).await.1.is_empty());
    let stale =
        world.call_as(worker, "record", json!({"subject":"After handoff","finding":"late"})).await;
    assert_eq!(stale.unwrap_err().0, "inbox-scope");
}

#[tokio::test(flavor = "multi_thread")]
async fn managed_tools_reject_spoofed_identity_and_malformed_or_oversized_inputs() {
    let world = World::managed(vec![]).await;
    let (lead, _) = start(&world, false).await;
    for (name, arguments) in [
        ("context", json!({"sessionId":world.me})),
        ("delegate", json!({"title":"x","brief":"test","permission":"all"})),
        ("delegate", json!({"title":"x","brief":"test","requestId":"bad id"})),
        ("send", json!({"target":1,"intent":"reply","text":"ok"})),
        ("send", json!({"target":1,"intent":"inform","replyTo":2,"text":"fyi"})),
        ("send", json!({"target":1,"intent":"approve","text":"ok"})),
        ("record", json!({"subject":"Hello","finding":"😀".repeat(8193)})),
        (
            "ask",
            json!({"question":"Yes?","recommendation":"yes","affected":"all","choices":vec!["x";9]}),
        ),
        ("present", json!({"output":"ok","evidence":"running","basedOn":vec![1;17]})),
        ("handoff", json!({"brief":"   "})),
        ("resume_when", json!({"target":0,"after":-1})),
        ("inspect_candidate", json!({"result":1,"path":"a.txt","tree":"abc"})),
    ] {
        assert_eq!(
            world.call_as(lead, name, arguments).await.unwrap_err().0,
            "invalid-arguments",
            "{name}"
        );
    }
}
