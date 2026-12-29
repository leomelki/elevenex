use super::fake::*;
use base::Life;
use harness::{Decision, Harness, Launch, ManagedAccess, Mcp, UNRESTRICTED, testing::Recorder};
use serde_json::{Value, json};

fn configured() -> Fake {
    let fake = Fake::default();
    fake.on("config/read", |_| {
        vec![Do::Reply(json!({ "config": {
            "model": "big",
            "mcp_servers": { "external": {"enabled": true} },
            "sandbox_workspace_write": {
                "writable_roots": ["/outside"], "network_access": true,
                "exclude_tmpdir_env_var": false, "exclude_slash_tmp": false
            }
        } }))]
    });
    fake.on("mcpServerStatus/list", |_| {
        vec![Do::Reply(json!({ "data": [{"name": "external", "runtimeStatus": "disabled"}] }))]
    });
    fake
}

fn acknowledged(params: &Value) -> Value {
    let mut reply = opened("t1");
    let main = params["sandbox"] == "read-only";
    reply["cwd"] = params["cwd"].clone();
    reply["runtimeWorkspaceRoots"] = params["runtimeWorkspaceRoots"].clone();
    reply["approvalPolicy"] = params["approvalPolicy"].clone();
    reply["approvalsReviewer"] = params["approvalsReviewer"].clone();
    reply["instructionSources"] = json!([]);
    reply["thread"]["environments"] = if main {
        json!([])
    } else {
        json!([{"environmentId":"local","cwd":params["cwd"],"runtimeWorkspaceRoots":[params["cwd"]]}])
    };
    reply["sandbox"] = if main {
        json!({"type":"readOnly","networkAccess":false})
    } else {
        json!({"type":"workspaceWrite","networkAccess":false,"writableRoots":[],
            "excludeTmpdirEnvVar":true,"excludeSlashTmp":true})
    };
    reply
}

fn request() -> Launch {
    Launch {
        saved: Some(saved("t1")),
        instructions: Some("Project instructions".into()),
        permission_mode: Some(UNRESTRICTED.into()),
        extra_dirs: vec!["/other".into()],
        mcp: Some(Mcp { url: "http://127.0.0.1:1234/api/mcp".into(), token: "private".into() }),
        ..launch()
    }
}

#[tokio::test]
async fn confined_even_on_resume_and_despite_the_users_ambient_permissions() {
    let (life, fake) = (Life::new(), configured());
    fake.on("thread/resume", |params| vec![Do::Reply(acknowledged(params))]);
    fake.on("mcpServerStatus/list", |_| {
        vec![Do::Reply(json!({ "data": [
            {"name": "external", "runtimeStatus": "disabled"},
            {"name":"elevenex","runtimeStatus":"connected","httpOrigin":"http://127.0.0.1:1234"}
        ] }))]
    });
    let codex = fake.codex(&life);
    let (events, _record) = Recorder::new();
    let talk = codex.start_managed(request(), events, ManagedAccess::Workspace).await.unwrap();
    let open = fake.wait_for("thread/resume").await;
    assert_eq!(open["sandbox"], "workspace-write");
    assert_eq!(open["approvalPolicy"], "never");
    assert_eq!(open["approvalsReviewer"], "user");
    let config = &open["config"];
    for key in [
        "agents.enabled",
        "features.multi_agent",
        "features.multi_agent_v2",
        "features.plugins",
        "features.apps",
        "features.hooks",
        "features.browser_use",
        "features.computer_use",
        "mcp_servers.external.enabled",
        "sandbox_workspace_write.network_access",
    ] {
        assert_eq!(config[key], false, "{key}");
    }
    assert_eq!(config["web_search"], "disabled");
    assert_eq!(config["sandbox_workspace_write.writable_roots"], json!([]));
    let tools = config["mcp_servers.elevenex"]["enabled_tools"].as_array().unwrap();
    assert!(tools.contains(&json!("delegate")));
    assert!(!tools.contains(&json!("run_command")));
    assert!(talk.set_permission_mode(UNRESTRICTED.into()).await.is_err());
    assert!(talk.steer(prompt("p0", "bypass")).await.is_err());
    assert!(talk.decide("a".into(), Decision::Approve { always: false }).await.is_err());
    talk.send(prompt("p1", "/tidy up")).await.unwrap();
    let turn = fake.wait_for("turn/start").await;
    assert_eq!(turn["sandboxPolicy"], acknowledged(&open)["sandbox"]);
    assert_eq!(turn["runtimeWorkspaceRoots"], json!([open["cwd"]]));
    assert_eq!(turn["approvalPolicy"], "never");
    assert_eq!(turn["input"][0]["text"], "/tidy up");
    assert!(fake.seen("skills/list").is_empty());
    fake.ask(
        76,
        "item/commandExecution/requestApproval",
        json!({
            "threadId":"t1","turnId":"turn1","itemId":"x","command":"deploy"
        }),
    );
    let answer = fake.wait_for("answer 76").await;
    assert!(answer["error"].is_object());
    assert!(answer.get("result").is_none());
    talk.close().await;
}

#[tokio::test]
async fn synthesis_has_no_prior_context_project_instructions_environment_or_tools() {
    let (life, fake) = (Life::new(), configured());
    fake.on("thread/start", |params| vec![Do::Reply(acknowledged(params))]);
    let codex = fake.codex(&life);
    let (events, _record) = Recorder::new();
    let talk = codex.start_managed(request(), events, ManagedAccess::Synthesis).await.unwrap();
    let open = fake.wait_for("thread/start").await;
    assert!(fake.seen("thread/resume").is_empty());
    assert_eq!(open["environments"], json!([]));
    assert_eq!(open["runtimeWorkspaceRoots"], json!([]));
    assert_eq!(open["sandbox"], "read-only");
    assert!(open["developerInstructions"].is_null());
    assert_eq!(open["config"]["project_doc_max_bytes"], 0);
    assert!(open["config"].get("mcp_servers.elevenex").is_none());
    assert_eq!(open["config"]["features.shell_tool"], false);
    assert_eq!(open["config"]["features.view_image"], false);
    talk.send(prompt("p", "summarize")).await.unwrap();
    let turn = fake.wait_for("turn/start").await;
    assert_eq!(turn["environments"], json!([]));
    assert_eq!(turn["sandboxPolicy"], acknowledged(&open)["sandbox"]);
    talk.close().await;
}

#[tokio::test]
async fn unconfirmed_sandbox_or_an_extra_connector_prevents_a_prompt() {
    for connector in [false, true] {
        let (life, fake) = (Life::new(), configured());
        fake.on("thread/start", move |params| {
            let mut reply = acknowledged(params);
            if !connector {
                reply["sandbox"]["networkAccess"] = true.into();
            }
            vec![Do::Reply(reply)]
        });
        fake.on("mcpServerStatus/list", |_| {
            vec![Do::Reply(json!({ "data": [{"name": "other", "runtimeStatus":"connected"}] }))]
        });
        let codex = fake.codex(&life);
        let (events, _record) = Recorder::new();
        let result = codex.start_managed(launch(), events, ManagedAccess::Workspace).await;
        assert!(result.is_err_and(|error| error.has_code("managed-unsupported")));
        assert_eq!(fake.wait_for("thread/unsubscribe").await["threadId"], "t1");
        assert!(fake.seen("turn/start").is_empty());
    }
}

#[tokio::test]
async fn cancelling_during_isolation_checks_closes_the_unclaimed_thread() {
    let (life, fake) = (Life::new(), configured());
    fake.on("thread/start", |params| vec![Do::Reply(acknowledged(params))]);
    fake.on("mcpServerStatus/list", |_| vec![]);
    let codex = fake.codex(&life);
    {
        let (events, _record) = Recorder::new();
        let start = codex.start_managed(launch(), events, ManagedAccess::Workspace);
        tokio::select! {
            _ = start => panic!("the provider has not answered yet"),
            _ = fake.wait_for("mcpServerStatus/list") => {}
        }
    }
    assert_eq!(fake.wait_for("thread/unsubscribe").await["threadId"], "t1");
    assert!(fake.seen("turn/start").is_empty());
}

#[tokio::test]
async fn saved_managed_history_cannot_be_resumed_as_an_ordinary_thread() {
    let (life, fake) = (Life::new(), configured());
    fake.on("thread/start", |params| vec![Do::Reply(acknowledged(params))]);
    let codex = fake.codex(&life);
    let (events, mut record) = Recorder::new();
    let talk = codex.start_managed(launch(), events, ManagedAccess::Workspace).await.unwrap();
    let bound = record.until(SOON, |e| matches!(e, harness::Event::Bound { .. })).await;
    let harness::Event::Bound { native_id, state } = bound else { panic!() };
    let saved = harness::Saved { state: state.clone(), ..saved(native_id) };
    talk.close().await;
    assert!(harness::SharedServers::saved_uses_login(&codex, &saved));
    let (events, _record) = Recorder::new();
    let result = codex.start(Launch { saved: Some(saved), ..launch() }, events).await;
    assert!(result.is_err_and(|e| e.has_code("managed-session")));
    assert!(fake.seen("thread/resume").is_empty());
}

#[tokio::test]
async fn a_managed_turn_waits_for_confirmation_that_its_detached_processes_are_gone() {
    let (life, fake) = (Life::new(), configured());
    fake.on("thread/start", |params| vec![Do::Reply(acknowledged(params))]);
    let mut list = vec![json!({"itemId":"command","processId":"3","command":"serve"})];
    fake.on("thread/backgroundTerminals/list", move |_| {
        vec![Do::Reply(json!({"data":std::mem::take(&mut list)}))]
    });
    let codex = fake.codex(&life);
    let (events, mut record) = Recorder::new();
    let talk = codex.start_managed(launch(), events, ManagedAccess::Workspace).await.unwrap();
    talk.send(prompt("p1", "test")).await.unwrap();
    record.until(SOON, |e| matches!(e, harness::Event::TurnStarted { .. })).await;
    fake.end("t1", "turn1", "completed");
    record
        .until(SOON, |e| matches!(e, harness::Event::TurnEnded { outcome: harness::Outcome::Done }))
        .await;
    assert_eq!(fake.seen("thread/backgroundTerminals/clean").len(), 1);
    assert_eq!(fake.seen("thread/backgroundTerminals/list").len(), 2);
    talk.close().await;
}
