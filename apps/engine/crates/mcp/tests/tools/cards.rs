//! The desktop draws cards from what these tools were asked and answered. This
//! puts real answers into a transcript and looks at what `chat` makes of them.

use crate::world::{World, session};
use base::Millis;
use harness::{Body, Item, Json, ToolCall, ToolKind, ToolResult};
use serde_json::{Value, json};
use std::sync::Arc;

impl World {
    /// Call a tool, and record that as the caller's harness would.
    async fn recorded(&self, tool: &str, arguments: Value) -> Value {
        let body = self.body("tools/call", json!({ "name": tool, "arguments": arguments }));
        let answer = self.ask(self.me, &body).await;
        let text = answer["result"]["content"][0]["text"].as_str().unwrap().to_owned();
        let id: Arc<str> = base::uuid().into();
        let input = json!({ "server": "elevenex", "tool": tool, "arguments": arguments });
        let call = Body::Call(ToolCall {
            call_id: id.clone(),
            kind: ToolKind::Mcp,
            title: tool.into(),
            name: format!("mcp__elevenex__{tool}").into(),
            input: Json::from_value(&input),
            agent: None,
        });
        let result = Body::Result(ToolResult {
            call_id: id.clone(),
            text: text.clone(),
            failed: answer["result"]["isError"] == true,
            images: vec![],
            execution: None,
            detail: None,
        });
        let native = self.sessions.saved(self.me).await.unwrap().1.unwrap().native_id;
        let mut files = self.fake.files.lock();
        for (id, body) in [(id.clone(), call), (format!("{id}:result").into(), result)] {
            let item = Item { id, at: Millis::now(), body };
            files.get_mut(&native).unwrap().push(Arc::new(item));
        }
        serde_json::from_str(&text).unwrap()
    }

    /// The last card in the conversation.
    async fn card(&self) -> Value {
        let page = self.chat.open(self.task, self.me, None).await.unwrap();
        let page = serde_json::to_value(page).unwrap();
        let rows = page["items"].as_array().unwrap();
        let folded = rows.iter().rev().find(|row| row["completedTurn"].is_object()).unwrap();
        let word = |value: &Value| value.as_str().unwrap().to_owned();
        let (turn, revision) = (word(&folded["id"]), word(&folded["completedTurn"]["revision"]));
        let work = self.chat.activity(self.task, self.me, turn, revision, 0).await.unwrap();
        let mut found = vec![];
        cards(&serde_json::to_value(work).unwrap(), &mut found);
        found.pop().unwrap_or_else(|| panic!("no card in {page:#}"))
    }
}

fn cards(value: &Value, found: &mut Vec<Value>) {
    match value {
        Value::Object(fields) if fields.contains_key("operation") => found.push(value.clone()),
        Value::Object(fields) => fields.values().for_each(|value| cards(value, found)),
        Value::Array(items) => items.iter().for_each(|value| cards(value, found)),
        _ => {}
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_desktop_understands_the_answers() {
    let world = World::new().await;
    // Held until somebody waits for it. Otherwise its result would come as a
    // message of its own, with a turn after the one these cards are in.
    let prompt = "hold, then run the tests";
    let work = json!({ "requestId": "1", "prompt": prompt, "name": "Tests", "effort": "low" });
    let made = world.recorded("create_session", work).await;
    let child = session(&made["data"]["sessionId"]);
    let card = world.card().await;
    assert_eq!(card["operation"]["type"], "launch", "{card:#}");
    assert_eq!(card["operation"]["requestId"], "1");
    assert_eq!(card["result"]["session"]["sessionId"], json!(child));
    assert_eq!(card["result"]["session"]["selection"]["effort"], "low");
    assert_eq!(card["result"]["delivery"], "queued");

    let release = async {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        world.fake.release.notify_waiters();
    };
    tokio::join!(world.recorded("await_session_event", json!({ "sessionIds": [child] })), release);
    let card = world.card().await;
    assert_eq!(card["operation"]["type"], "wait", "{card:#}");
    assert_eq!(card["result"]["status"], "completed");
    assert_eq!(card["result"]["event"], "completed");
    assert_eq!(card["result"]["reply"]["text"], format!("Done: {prompt}"));
    assert!(card["result"]["assignmentId"].is_number());

    let more = json!({ "requestId": "2", "sessionId": child, "message": "hold again" });
    world.recorded("send_session_message", more).await;
    let card = world.card().await;
    assert_eq!(card["operation"]["type"], "message", "{card:#}");
    assert_eq!(card["operation"]["message"], "hold again");
    assert!(card["result"]["messageId"].is_string());

    world.recorded("session_status", json!({ "sessionId": child })).await;
    let card = world.card().await;
    assert_eq!(
        (&card["operation"]["type"], &card["result"]["status"]),
        (&json!("read"), &json!("running"))
    );
    world.recorded("interrupt_session", json!({ "sessionId": child })).await;
    let card = world.card().await;
    assert_eq!(
        (&card["operation"]["type"], &card["result"]["status"]),
        (&json!("stop"), &json!("stopped"))
    );
    world.recorded("read_session", json!({ "sessionId": child })).await;
    assert_eq!(world.card().await["result"]["detail"], "2 turns");
    world.recorded("grep_session", json!({ "sessionId": child, "query": "suite" })).await;
    assert_eq!(world.card().await["result"]["detail"], "1 match");
    world.recorded("list_agent_harnesses", json!({})).await;
    assert_eq!(world.card().await["result"]["detail"], "3 harnesses");
    world
        .recorded(
            "send_session_message",
            json!({ "sessionId": 99, "requestId": "3", "message": "x" }),
        )
        .await;
    let card = world.card().await;
    assert_eq!((&card["failed"], &card["result"]["status"]), (&json!(true), &json!("error")));
}
