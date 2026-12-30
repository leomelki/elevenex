use crate::world::{Events, World};
use base64::{Engine, prelude::BASE64_STANDARD};
use http::Method;
use serde_json::{Value, json};
use std::time::Duration;

fn chat(task: i64, session: i64, rest: &str) -> String {
    format!("/api/desktop-workspace/tasks/{task}/sessions/{session}/chat{rest}")
}

fn say(text: &str) -> Value {
    json!({ "type": "send", "text": text, "queue": false, "deliveryId": uuid() })
}

pub fn uuid() -> String {
    base::uuid()
}

impl World {
    async fn conversation(&self, name: &str) -> (i64, i64) {
        let (_, repo) = self.project(name).await;
        let task = self.task(repo, name).await;
        (task, self.session(task).await)
    }
    pub async fn follow(&self, path: &str, after: Option<&str>, gzip: bool) -> Events {
        let mut request = self.window_request(&self.token, Method::GET, path, None);
        let headers = request.headers_mut();
        headers.insert("accept", "text/event-stream".parse().unwrap());
        if let Some(after) = after {
            headers.insert("last-event-id", after.parse().unwrap());
        }
        if gzip {
            headers.insert("accept-encoding", "gzip".parse().unwrap());
        }
        Events::new(self.send(request).await, gzip)
    }
}

/// All text a reader of these updates would see.
fn shown(updates: &[Value]) -> String {
    let mut rows: Vec<(String, String)> = Vec::new();
    for update in updates {
        let page = &update["page"];
        if page["reset"] == true {
            rows.clear();
        }
        let items = page["items"].as_array().unwrap().iter();
        let events = page["events"].as_array().unwrap().iter();
        for item in items.chain(events.clone().filter_map(|event| event.get("item"))) {
            let (id, text) = (item["id"].as_str().unwrap(), item["text"].as_str().unwrap_or(""));
            match rows.iter_mut().find(|(known, _)| known == id) {
                Some(row) => row.1 = text.to_owned(),
                None => rows.push((id.to_owned(), text.to_owned())),
            }
        }
        for event in events.filter(|event| event["type"] == "delta") {
            let id = event["id"].as_str().unwrap();
            let row = rows.iter_mut().find(|(known, _)| known == id).expect("a row to add to");
            row.1.push_str(event["text"].as_str().unwrap());
        }
    }
    rows.into_iter().map(|(_, text)| text).collect::<Vec<_>>().join("\n")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_prompt_is_answered_while_somebody_watches() {
    let mut world = World::new().await;
    let (task, session) = world.conversation("Talk").await;
    let mut events = world.follow(&chat(task, session, "/events"), None, false).await;
    let first = events.next().await;
    assert_eq!((&first["after"], &first["page"]["reset"]), (&Value::Null, &json!(true)));

    let prompt = say("hello, please wait");
    let id = prompt["deliveryId"].as_str().unwrap().to_owned();
    let sent = world.post(chat(task, session, ""), prompt.clone()).await.ok();
    assert_eq!(sent["accepted"], true);
    let mut seen = vec![first];
    while !shown(&seen).contains("Echo: ") {
        seen.push(events.next().await);
    }
    let cursor = events.last_id.clone().unwrap();
    // The connection is lost in the middle of the answer, and the answer goes on.
    drop(events);
    world.agent.go_on();
    let mut events = world.follow(&chat(task, session, "/events"), Some(&cursor), true).await;
    while !shown(&seen).contains("Echo: hello, please wait") {
        let update = events.next().await;
        assert_eq!(update["after"], cursor, "{update}");
        seen.push(update);
        if shown(&seen).contains("Echo: hello, please wait") {
            break;
        }
        seen.push(events.next().await);
    }

    let delivery = world.get(chat(task, session, &format!("/delivery/{id}"))).await.ok();
    assert_eq!(delivery["status"], "accepted", "{delivery}");
    // The same prompt again, as after a lost reply, is not sent twice.
    world.post(chat(task, session, ""), prompt).await.ok();
    let page = world.get(chat(task, session, "?opening=1&summarizeCompleted=1")).await.ok();
    let text = shown(&[json!({ "page": page })]);
    assert_eq!(text.matches("Echo: ").count(), 1, "{text}");

    // A stranger's task does not lead to it, and neither does a wrong cursor.
    assert_eq!(world.get(chat(task + 1, session, "")).await.status, 404);
    let mut odd =
        world.window_request(&world.token, Method::GET, &chat(task, session, "/events"), None);
    odd.headers_mut().insert("last-event-id", "nonsense".parse().unwrap());
    assert_eq!(world.receive(odd).await.status, 400);
    for list in ["catalog", "slash"] {
        world.get(chat(task, session, &format!("/{list}?provider=claude"))).await.ok();
    }
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn closing_in_the_middle_of_a_turn_loses_nothing() {
    let mut world = World::new().await;
    let (task, session) = world.conversation("Crash").await;
    let mut events = world.follow(&chat(task, session, "/events"), None, false).await;
    world.post(chat(task, session, ""), say("one")).await.ok();
    let mut seen = vec![];
    while !shown(&seen).contains("Echo: one") {
        seen.push(events.next().await);
    }
    world.post(chat(task, session, ""), say("two, wait")).await.ok();
    while !shown(&seen).contains("two, wait") {
        seen.push(events.next().await);
    }
    world.restart().await;
    assert!(events.is_cut().await, "the reader must not take this for the end");

    let page = world.get(chat(task, session, "?opening=1")).await.ok();
    let text = shown(&[json!({ "page": page })]);
    assert!(text.contains("Echo: one") && text.contains("two, wait"), "{text}");
    let rows = world.get(format!("/api/desktop-workspace/tasks/{task}/sessions?view=roots"));
    assert_eq!(rows.await.ok()["items"][0]["status"], "failed", "it was interrupted");
    // And it goes on.
    let mut events = world.follow(&chat(task, session, "/events"), None, false).await;
    world.post(chat(task, session, ""), say("three")).await.ok();
    let mut seen = vec![];
    while !shown(&seen).contains("Echo: three") {
        seen.push(events.next().await);
    }
    let launches = world.agent.launches();
    assert!(launches.last().unwrap().saved.is_some(), "the same conversation is resumed");
    let mcp = launches.last().unwrap().mcp.clone().unwrap();
    assert!(mcp.url.starts_with("http://127.0.0.1:"), "{}", mcp.url);
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stream_ends_with_its_window_and_its_conversation() {
    let mut world = World::new().await;
    let (task, session) = world.conversation("Ends").await;
    let path = chat(task, session, "/events");
    let mut events = world.follow(&path, None, true).await;
    events.next().await;
    let mut end = world.native_request(Method::DELETE, "/api/desktop-client/sessions", None);
    end.headers_mut().insert("x-elevenex-client-token", world.token.parse().unwrap());
    assert_eq!(world.receive(end).await.status, 204);
    assert!(events.is_cut().await);

    world.token = world.open(json!({ "role": "workspace" })).await;
    let mut events = world.follow(&path, None, false).await;
    events.next().await;
    let archive = format!("/api/desktop-workspace/tasks/{task}/sessions/{session}/archive");
    world.post(archive, json!({ "confirmStop": true })).await.ok();
    assert!(!events.is_cut().await, "an archived conversation is over, not lost");
    assert_eq!(world.get(path).await.status, 410);
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn files_arrive_in_parts() {
    let mut world = World::new().await;
    let (task, session) = world.conversation("Files").await;
    let path = chat(task, session, "/attachments");
    let bytes: Vec<u8> = (0..700_000_u32).map(|n| n as u8).collect();
    let id = uuid();
    let piece = |offset: usize, end: usize| {
        json!({ "id": id, "name": "a picture.png", "size": bytes.len(), "offset": offset,
                "data": BASE64_STANDARD.encode(&bytes[offset..end]) })
    };
    let half = world.post(&path, piece(0, 500_000)).await.ok();
    assert_eq!((&half["offset"], &half["path"]), (&json!(500_000), &Value::Null));
    assert_eq!(world.post(&path, piece(400_000, 500_000)).await.status, 409);
    let whole = world.post(&path, piece(500_000, 700_000)).await.ok();
    let saved = whole["path"].as_str().unwrap();
    assert_eq!(std::fs::read(saved).unwrap(), bytes);
    assert!(saved.ends_with("a_picture.png"), "{saved}");

    let large =
        json!({ "id": uuid(), "name": "x", "size": 30_000_000, "offset": 0, "data": "AA==" });
    assert_eq!(world.post(&path, large).await.status, 413);
    let huge = json!({ "data": "A".repeat(2 << 20) });
    assert_eq!(world.post(&path, huge).await.status, 413);
    assert_eq!(world.post(chat(task, 999, "/attachments"), piece(0, 1)).await.status, 404);
    tokio::time::sleep(Duration::from_millis(1)).await;
    world.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_remote_window_gets_large_answers_compressed() {
    let mut world = World::new().await;
    let (task, session) = world.conversation("Gzip").await;
    let mut events = world.follow(&chat(task, session, "/events"), None, false).await;
    world.post(chat(task, session, ""), say(&"many words ".repeat(1000))).await.ok();
    let mut seen = vec![];
    while !shown(&seen).contains("Echo: many") {
        seen.push(events.next().await);
    }
    let path = chat(task, session, "?opening=1");
    // Both answers have to describe the same moment, so nothing may happen in between.
    let (plain, packed) = loop {
        let plain = world.get(&path).await;
        let mut request = world.window_request(&world.token, Method::GET, &path, None);
        request.headers_mut().insert("accept-encoding", "gzip".parse().unwrap());
        let packed = world.receive(request).await;
        if world.get(&path).await.body == plain.body {
            break (plain, packed);
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    };
    assert!(plain.headers.get("content-encoding").is_none());
    assert_eq!(packed.headers["content-encoding"], "gzip");
    assert!(packed.body.len() * 5 < plain.body.len());
    assert_eq!(crate::world::unpack(&packed.body), plain.body);
    world.close().await;
}
