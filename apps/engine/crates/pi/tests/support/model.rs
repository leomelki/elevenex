//! A model provider that says what the prompt tells it to, so that the real Pi
//! can be tested without an account.
//!
//! A prompt containing `SAY:[[…], […]]:END` lists one reply per request. A
//! reply is a list of `{"text"}`, `{"call": [name, arguments]}`, `{"pause": ms}`
//! or `{"status": code}`. Any other prompt is answered with "OK".

use serde_json::{Value, json};
use std::{path::Path, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

/// Listen, and write Pi's configuration for it into `home`.
pub async fn serve(home: &Path) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let model = |id: &str, reasoning: bool| {
        json!({ "id": id, "name": id, "reasoning": reasoning, "input": ["text", "image"],
                "contextWindow": 100_000, "maxTokens": 4096,
                "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 } })
    };
    let provider = json!({ "baseUrl": url, "api": "openai-completions", "apiKey": "k",
                           "models": [model("small", false), model("think", true)] });
    let models = json!({ "providers": { "fake": provider } });
    std::fs::write(home.join("models.json"), models.to_string()).unwrap();
    let settings = json!({ "defaultProvider": "fake", "defaultModel": "small",
                           "retry": { "enabled": true, "maxRetries": 1, "baseDelayMs": 50 } });
    std::fs::write(home.join("settings.json"), settings.to_string()).unwrap();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(answer(stream));
        }
    });
    url
}

/// Name the same server as the person's own model server. Pi fetches the list of
/// its models by itself at each start, a moment after it can be asked something.
pub fn add_own_server(home: &Path, url: &str) {
    let server = json!({ "LLAMA_BASE_URL": url.trim_end_matches("/v1") });
    let auth = json!({ "llama.cpp": { "type": "api_key", "key": "k", "env": server } });
    std::fs::write(home.join("auth.json"), auth.to_string()).unwrap();
}

/// Read one request's body. Enough HTTP for the clients under test.
pub async fn request(stream: &mut TcpStream) -> Option<(String, Value)> {
    let mut bytes = Vec::new();
    let mut chunk = vec![0; 16 * 1024];
    loop {
        let read = stream.read(&mut chunk).await.ok().filter(|read| *read > 0)?;
        bytes.extend_from_slice(&chunk[..read]);
        let Some(split) = bytes.windows(4).position(|part| part == b"\r\n\r\n") else { continue };
        let head = String::from_utf8_lossy(&bytes[..split]).to_ascii_lowercase();
        let length = head.lines().find_map(|line| line.strip_prefix("content-length: "));
        let length: usize = length.map_or(0, |length| length.trim().parse().unwrap());
        if bytes.len() >= split + 4 + length {
            let body = serde_json::from_slice(&bytes[split + 4..split + 4 + length]);
            return Some((head, body.unwrap_or_default()));
        }
    }
}

fn text(message: &Value) -> String {
    match &message["content"] {
        Value::String(text) => text.clone(),
        parts => {
            parts.as_array().into_iter().flatten().filter_map(|p| p["text"].as_str()).collect()
        }
    }
}

async fn answer(mut stream: TcpStream) {
    let Some((head, body)) = request(&mut stream).await else { return };
    if head.starts_with("get ") {
        let model = json!({ "id": "own", "object": "model", "status": { "value": "loaded" } });
        let list = json!({ "object": "list", "data": [model] }).to_string();
        let head = format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\n", list.len());
        let head = format!("{head}content-type: application/json\r\nconnection: close\r\n\r\n");
        let _ = stream.write_all(format!("{head}{list}").as_bytes()).await;
        return;
    }
    let messages = body["messages"].as_array().cloned().unwrap_or_default();
    let last = messages.iter().rposition(|message| message["role"] == "user").unwrap_or(0);
    let prompt = messages.get(last).map(text).unwrap_or_default();
    let asked = messages.iter().skip(last).filter(|m| m["role"] == "assistant").count();
    let script = prompt.split_once("SAY:").and_then(|(_, rest)| rest.split_once(":END"));
    let script: Value = script.map(|(s, _)| serde_json::from_str(s).unwrap()).unwrap_or_default();
    let reply = script.get(asked).cloned().unwrap_or_else(|| json!([{ "text": "OK" }]));
    let reply = reply.as_array().cloned().unwrap();
    if let Some(status) = reply[0]["status"].as_u64() {
        let body = json!({ "error": { "message": "Down for a moment" } }).to_string();
        let head = format!("HTTP/1.1 {status} X\r\ncontent-length: {}\r\n", body.len());
        let head = format!("{head}content-type: application/json\r\nconnection: close\r\n\r\n");
        let _ = stream.write_all(format!("{head}{body}").as_bytes()).await;
        return;
    }
    let head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n";
    let _ = stream.write_all(head.as_bytes()).await;
    let id = base::uuid();
    let chunk = |delta: Value, finish: Value| {
        let choice = json!({ "index": 0, "delta": delta, "finish_reason": finish });
        let chunk = json!({ "id": id, "object": "chat.completion.chunk", "created": 1,
                            "model": body["model"], "choices": [choice] });
        format!("data: {chunk}\n\n")
    };
    let mut calls = 0;
    for part in reply {
        if let Some(pause) = part["pause"].as_u64() {
            tokio::time::sleep(Duration::from_millis(pause)).await;
            continue;
        }
        let delta = match part.get("call") {
            Some(call) => {
                calls += 1;
                let function = json!({ "name": call[0], "arguments": call[1].to_string() });
                json!({ "tool_calls": [{ "index": calls - 1, "id": format!("call_{calls}"),
                                         "type": "function", "function": function }] })
            }
            None => json!({ "content": part["text"] }),
        };
        if stream.write_all(chunk(delta, Value::Null).as_bytes()).await.is_err() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let finish = if calls > 0 { "tool_calls" } else { "stop" };
    let usage = json!({ "prompt_tokens": 1000, "completion_tokens": 10, "total_tokens": 1010 });
    let last = json!({ "id": id, "object": "chat.completion.chunk", "created": 1,
                       "model": body["model"], "choices": [], "usage": usage });
    let end = chunk(json!({}), finish.into());
    let _ = stream.write_all(format!("{end}data: {last}\n\ndata: [DONE]\n\n").as_bytes()).await;
}
