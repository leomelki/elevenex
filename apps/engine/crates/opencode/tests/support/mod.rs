//! A model that says what a test wants, over the API OpenCode expects.
// Each test program uses a part of this.
#![allow(dead_code)]

use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

pub enum Say {
    Think(&'static str),
    Text(String),
    Tool(&'static str, Value),
    Pause(u64),
    /// Close the connection without an answer.
    Break,
}

type Script = dyn Fn(&Value) -> Vec<Say> + Send + Sync;

/// Serve `script` until the test ends. Returns the base URL.
pub async fn model(script: impl Fn(&Value) -> Vec<Say> + Send + Sync + 'static) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let script: Arc<Script> = Arc::new(script);
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(answer(stream, script.clone()));
        }
    });
    format!("http://{address}/v1")
}

async fn answer(mut stream: TcpStream, script: Arc<Script>) {
    let Some((_, body)) = request(&mut stream).await else { return };
    let body: Value = serde_json::from_slice(&body).unwrap_or_default();
    let chunk = |delta: Value, finish: Option<&str>| {
        let data = json!({
            "id": "x", "object": "chat.completion.chunk", "created": 1, "model": "fake",
            "choices": [{ "index": 0, "delta": delta, "finish_reason": finish }],
            "usage": { "prompt_tokens": 1000, "completion_tokens": 30, "total_tokens": 1030 },
        });
        format!("data: {data}\n\n")
    };
    let head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n";
    let mut finish = "stop";
    let mut started = false;
    for say in script(&body) {
        let text = match say {
            Say::Break => return,
            Say::Pause(ms) => {
                tokio::time::sleep(Duration::from_millis(ms)).await;
                continue;
            }
            Say::Think(text) => chunk(json!({ "reasoning_content": text }), None),
            Say::Text(text) => chunk(json!({ "content": text }), None),
            Say::Tool(name, arguments) => {
                finish = "tool_calls";
                let id = format!("call_{}", base::hex_token(6));
                let function = json!({ "name": name, "arguments": arguments.to_string() });
                let call =
                    json!({ "index": 0, "id": id, "type": "function", "function": function });
                chunk(json!({ "tool_calls": [call] }), None)
            }
        };
        if !std::mem::replace(&mut started, true) {
            let _ = stream.write_all(head.as_bytes()).await;
        }
        if stream.write_all(text.as_bytes()).await.is_err() {
            return;
        }
    }
    let end = format!("{}data: [DONE]\n\n", chunk(json!({}), Some(finish)));
    let _ = stream.write_all(end.as_bytes()).await;
    let _ = stream.shutdown().await;
}

/// The request line and the body.
pub async fn request(stream: &mut TcpStream) -> Option<(String, Vec<u8>)> {
    let mut bytes = Vec::new();
    let end = loop {
        if let Some(end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
            break end + 4;
        }
        if stream.read_buf(&mut bytes).await.ok()? == 0 {
            return None;
        }
    };
    let head = String::from_utf8_lossy(&bytes[..end]).into_owned();
    let length = head.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().ok())?
    });
    while bytes.len() < end + length.unwrap_or(0) {
        if stream.read_buf(&mut bytes).await.ok()? == 0 {
            return None;
        }
    }
    let line = head.lines().next()?.rsplit_once(' ')?.0.to_owned();
    Some((line, bytes.split_off(end)))
}
