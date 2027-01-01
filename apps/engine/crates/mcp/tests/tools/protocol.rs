//! What clients send, byte for byte, and what they get.

use crate::world::World;
use base::{Result, SessionId};
use harness::Later;
use mcp::{Answer, Effect, Info, Reply, ToolSet};
use serde_json::{Map, Value, json};
use std::{sync::Arc, time::Duration};

/// The first message of each agent, as `tests/installed` recorded it.
const HELLOS: [(&str, &str); 6] = [
    (
        "claude",
        r#"{"id":0,"jsonrpc":"2.0","method":"initialize","params":{"capabilities":{"elicitation":{"form":{},"url":{}},"roots":{"listChanged":true}},"clientInfo":{"description":"Anthropic's agentic coding tool","name":"claude-code","title":"Claude Code","version":"2.1.356","websiteUrl":"https://claude.com/claude-code"},"protocolVersion":"2025-11-25"}}"#,
    ),
    (
        "codex",
        r#"{"id":0,"jsonrpc":"2.0","method":"initialize","params":{"capabilities":{"elicitation":{"form":{},"url":{}}},"clientInfo":{"name":"codex-mcp-client","title":"Codex","version":"0.171.0"},"protocolVersion":"2025-06-18"}}"#,
    ),
    (
        "opencode",
        r#"{"id":0,"jsonrpc":"2.0","method":"initialize","params":{"capabilities":{"roots":{}},"clientInfo":{"name":"opencode","version":"1.18.23"},"protocolVersion":"2025-11-25"}}"#,
    ),
    (
        "pi",
        r#"{"id":1,"jsonrpc":"2.0","method":"initialize","params":{"capabilities":{},"clientInfo":{"name":"elevenex-pi","version":"1"},"protocolVersion":"2025-06-18"}}"#,
    ),
    (
        "antigravity",
        r#"{"id":2,"jsonrpc":"2.0","method":"initialize","params":{"capabilities":{"elicitation":{"form":{},"url":{}},"roots":{"listChanged":true}},"clientInfo":{"name":"antigravity-client","version":"v1.0.0"},"protocolVersion":"2025-11-25"}}"#,
    ),
    (
        "a later one",
        r#"{"jsonrpc":"2.0","id":"a","method":"initialize","params":{"protocolVersion":"2031-01-01","capabilities":{},"clientInfo":{"name":"x","version":"1"}}}"#,
    ),
];

#[tokio::test(flavor = "multi_thread")]
async fn every_client_is_greeted_and_gets_the_tools() {
    let world = World::new().await;
    for (client, hello) in HELLOS {
        let sent: Value = serde_json::from_str(hello).unwrap();
        let answer = world.ask(world.me, hello.as_bytes()).await;
        assert_eq!(answer["id"], sent["id"], "{client}");
        let asked = &sent["params"]["protocolVersion"];
        let expected = if client == "a later one" { &json!("2025-11-25") } else { asked };
        assert_eq!(&answer["result"]["protocolVersion"], expected, "{client}");
        assert!(answer["result"]["capabilities"]["tools"].is_object());
        let instructions = answer["result"]["instructions"].as_str().unwrap();
        assert!(instructions.contains("create_session"));
        assert!(
            instructions.contains("own shell tool") && instructions.contains("run_terminal only")
        );
    }
    let ready = br#"{"method":"notifications/initialized","jsonrpc":"2.0"}"#;
    assert!(matches!(world.tools.handle(world.me, ready).await, Reply::Accepted));
    let listed = world.ask(world.me, &world.body("tools/list", json!({}))).await;
    let tools = listed["result"]["tools"].as_array().unwrap();
    assert!((30..=45).contains(&tools.len()), "{}", tools.len());
    for tool in tools {
        assert_eq!(tool["inputSchema"]["type"], "object");
        assert_eq!(tool["inputSchema"]["additionalProperties"], false);
        assert!(tool["description"].as_str().unwrap().len() > 20, "{tool}");
    }
    assert_eq!(world.ask(world.me, &world.body("ping", json!({}))).await["result"], json!({}));
}

#[tokio::test(flavor = "multi_thread")]
async fn what_is_wrong_is_said_in_the_way_the_protocol_wants() {
    let world = World::new().await;
    let code = async |body: &[u8]| world.ask(world.me, body).await["error"]["code"].clone();
    assert_eq!(code(b"{").await, -32700);
    assert_eq!(code(br#"[{"jsonrpc":"2.0","id":1,"method":"ping"}]"#).await, -32600);
    assert_eq!(code(b"{}").await, -32600);
    assert_eq!(code(&world.body("resources/list", json!({}))).await, -32601);
    assert_eq!(code(&world.body("tools/call", json!({ "name": "rm" }))).await, -32602);
    let odd = json!({ "name": "get_task", "arguments": [1] });
    assert_eq!(code(&world.body("tools/call", odd)).await, -32602);
    // An answer to a question we did not ask.
    let answer = br#"{"jsonrpc":"2.0","id":5,"result":{}}"#;
    assert!(matches!(world.tools.handle(world.me, answer).await, Reply::Accepted));
    // The model can put these right, so it is the model that is told.
    let (code, message) = world.refused("get_task", json!({ "task": 1 })).await;
    assert_eq!(code, "invalid-arguments");
    assert_eq!(message, "There is no argument `task`. Use taskId, beforeFinishing.");
}

/// A feature that takes as long as the test wants.
struct Slow;
impl ToolSet for Slow {
    fn list(&self) -> Vec<Info> {
        let schema = json!({ "type": "object" });
        vec![Info { name: "slow", about: "Takes its time.", schema, effect: Effect::Reads }]
    }
    fn call<'a>(
        &'a self,
        _: SessionId,
        _: &'a str,
        arguments: Map<String, Value>,
    ) -> Later<'a, Result<Answer>> {
        Box::pin(async move {
            tokio::time::sleep(Duration::from_secs(arguments["seconds"].as_u64().unwrap())).await;
            Ok(json!({ "slept": true }).into())
        })
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_long_call_shows_that_it_lives_and_can_be_called_off() {
    let world = Arc::new(World::with(vec![Arc::new(Slow)]).await);
    let slow = |seconds: u64, token: Option<&str>| {
        json!({ "name": "slow", "arguments": { "seconds": seconds },
                "_meta": token.map(|token| json!({ "progressToken": token })) })
    };
    // Quick enough for one plain reply.
    let quick = world.tools.handle(world.me, &world.body("tools/call", slow(1, None))).await;
    assert!(matches!(quick, Reply::Message(_)));

    let body = world.body("tools/call", slow(7, Some("t")));
    let Reply::Stream(mut stream) = world.tools.handle(world.me, &body).await else {
        panic!("a stream")
    };
    let first = String::from_utf8(stream.next().await.unwrap()).unwrap();
    assert!(first.starts_with("event: message\ndata: {") && first.ends_with("}\n\n"), "{first}");
    assert!(first.contains(r#""progressToken":"t""#), "{first}");
    let last = String::from_utf8(stream.next().await.unwrap()).unwrap();
    assert!(last.contains("slept"), "{last}");
    assert!(stream.next().await.is_none());

    // Without a token there is nothing to report progress to, but a sign of
    // life all the same. Called off, it ends without an answer.
    let body = br#"{"jsonrpc":"2.0","id":"x-1","method":"tools/call","params":{"name":"slow","arguments":{"seconds":100}}}"#;
    let Reply::Stream(mut stream) = world.tools.handle(world.me, body).await else {
        panic!("a stream")
    };
    assert!(stream.next().await.unwrap().starts_with(b":"));
    let cancel =
        br#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"x-1"}}"#;
    // Somebody else's call with the same id is not this one.
    world.tools.handle(SessionId::from_row(999), cancel).await;
    let waiting = tokio::time::timeout(Duration::from_millis(100), stream.next()).await;
    assert!(waiting.is_err());
    world.tools.handle(world.me, cancel).await;
    assert!(stream.next().await.is_none());
}

/// `cargo test -p mcp --test tools -- --ignored --nocapture sizes`
#[tokio::test(flavor = "multi_thread")]
#[ignore = "a measurement"]
async fn sizes() {
    let world = World::new().await;
    let listed = world.ask(world.me, &world.body("tools/list", json!({}))).await;
    let hello = world.ask(world.me, HELLOS[0].1.as_bytes()).await;
    let tools = listed["result"]["tools"].as_array().unwrap();
    let out = std::env::var("MCP_SIZES").unwrap();
    std::fs::write(format!("{out}/tools.json"), listed["result"]["tools"].to_string()).unwrap();
    let instructions = hello["result"]["instructions"].as_str().unwrap();
    std::fs::write(format!("{out}/instructions.txt"), instructions).unwrap();
    println!("{} tools, {} bytes", tools.len(), listed["result"]["tools"].to_string().len());
    println!("instructions {} bytes", instructions.len());
}
