//! A Gemini API that says what the prompt tells it to, so that the real `agy`
//! can be tested without an account.
//!
//! A prompt containing `SAY:[[…], […]]:END` lists one reply per request. A
//! reply is a list of `{"text"}`, `{"think"}`, `{"call": [name, arguments]}`,
//! `{"pause": ms}` or `{"status": code, "message"}`. Anything else gets "OK".

use base::Millis;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{ffi::OsString, path::Path, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

/// The requests for replies, in order.
pub type Asked = Arc<Mutex<Vec<Value>>>;

/// Listen, and configure `agy` for it in this home. Returns what to add to its
/// environment as well.
pub async fn serve(home: &Path) -> (Vec<(&'static str, OsString)>, Asked) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let folder = home.join(".gemini/antigravity-cli");
    std::fs::create_dir_all(&folder).unwrap();
    // Without this it would use the person's own sign-in.
    std::fs::write(folder.join("settings.json"), r#"{ "modelProvider": "gemini" }"#).unwrap();
    let asked = Asked::default();
    let requests = asked.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(answer(stream, requests.clone()));
        }
    });
    let own = [
        ("GEMINI_API_KEY", "k".into()),
        ("GOOGLE_GEMINI_BASE_URL", url.into()),
        ("AGY_CLI_DISABLE_AUTO_UPDATE", "1".into()),
    ];
    (own.into(), asked)
}

/// Read one request's body. Enough HTTP for the clients under test.
pub async fn request(stream: &mut TcpStream) -> Option<(String, Value)> {
    let mut bytes = Vec::new();
    let mut chunk = vec![0; 16 * 1024];
    let chunked = |head: &str| head.contains("transfer-encoding: chunked");
    loop {
        let read = stream.read(&mut chunk).await.ok().filter(|read| *read > 0)?;
        bytes.extend_from_slice(&chunk[..read]);
        let Some(split) = bytes.windows(4).position(|part| part == b"\r\n\r\n") else { continue };
        let head = String::from_utf8_lossy(&bytes[..split]).to_ascii_lowercase();
        let body = &bytes[split + 4..];
        if chunked(&head) {
            if body.ends_with(b"0\r\n\r\n") {
                return Some((head, serde_json::from_slice(&dechunk(body)).unwrap_or_default()));
            }
            continue;
        }
        let length = head.lines().find_map(|line| line.strip_prefix("content-length: "));
        let length: usize = length.map_or(0, |length| length.trim().parse().unwrap());
        if body.len() >= length {
            return Some((head, serde_json::from_slice(&body[..length]).unwrap_or_default()));
        }
    }
}
fn dechunk(mut body: &[u8]) -> Vec<u8> {
    let mut whole = Vec::new();
    while let Some(line) = body.windows(2).position(|part| part == b"\r\n") {
        let size = usize::from_str_radix(std::str::from_utf8(&body[..line]).unwrap().trim(), 16);
        let size = size.unwrap();
        if size == 0 {
            break;
        }
        whole.extend_from_slice(&body[line + 2..line + 2 + size]);
        body = &body[line + 2 + size + 2..];
    }
    whole
}

fn text(content: &Value) -> String {
    let parts = content["parts"].as_array().into_iter().flatten();
    parts.filter_map(|part| part["text"].as_str()).collect::<Vec<_>>().join("\n")
}
fn is_result(content: &Value) -> bool {
    content["parts"].as_array().into_iter().flatten().any(|p| !p["functionResponse"].is_null())
}

fn choose(body: &Value) -> Vec<Value> {
    let contents = body["contents"].as_array().cloned().unwrap_or_default();
    let last =
        contents.iter().rposition(|content| content["role"] == "user" && !is_result(content));
    let last = last.unwrap_or(0);
    let prompt = contents.get(last).map(text).unwrap_or_default();
    if prompt.starts_with("<message>") {
        return vec![json!({ "text": "A title" })];
    }
    let asked = contents.iter().skip(last).filter(|content| is_result(content)).count();
    // The subagent in these tests runs one command.
    if prompt.contains("content=KID") && asked == 0 {
        let run =
            json!({ "CommandLine": "echo kid", "WaitMsBeforeAsync": 5000, "toolSummary": "Echo" });
        return vec![json!({ "text": "Working." }), json!({ "call": ["run_command", run] })];
    }
    let script = prompt.split_once("SAY:").and_then(|(_, rest)| rest.split_once(":END"));
    let script: Value = script.map(|(s, _)| serde_json::from_str(s).unwrap()).unwrap_or_default();
    let reply = script.get(asked).cloned().unwrap_or_else(|| json!([{ "text": "OK" }]));
    let mut parts = reply.as_array().cloned().unwrap();
    // Follow the client's offered tools. Older clients expose one wrapper,
    // newer ones expose named MCP functions with an extra display summary.
    for part in &mut parts {
        let Some(call) = part.get_mut("call") else { continue };
        if call[0] != "call_mcp_tool" {
            continue;
        }
        let server = call[1]["ServerName"].as_str().unwrap();
        let tool = call[1]["ToolName"].as_str().unwrap();
        let name = format!("mcp_{server}_{tool}");
        let direct = body["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|group| group["functionDeclarations"].as_array().into_iter().flatten())
            .any(|declaration| declaration["name"] == name);
        if direct {
            let mut input = call[1]["Arguments"].take();
            input["toolSummary"] = json!("Check workspace");
            *call = json!([name, input]);
        }
    }
    parts
}

async fn answer(mut stream: TcpStream, asked: Asked) {
    let Some((head, body)) = Box::pin(request(&mut stream)).await else { return };
    if !head.contains("generatecontent") {
        let text = r#"{ "totalTokens": 10 }"#;
        let head = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}",
            text.len()
        );
        let _ =
            stream.write_all(format!("{head}\r\nconnection: close\r\n\r\n{text}").as_bytes()).await;
        return;
    }
    let reply = choose(&body);
    asked.lock().push(body);
    if let Some(status) = reply[0]["status"].as_u64() {
        let error =
            json!({ "code": status, "message": reply[0]["message"], "status": "INVALID_ARGUMENT" });
        let text = json!({ "error": error }).to_string();
        let head = format!(
            "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}",
            text.len()
        );
        let _ =
            stream.write_all(format!("{head}\r\nconnection: close\r\n\r\n{text}").as_bytes()).await;
        return;
    }
    let head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n";
    let _ = stream.write_all(head.as_bytes()).await;
    let count = reply.len();
    for (index, part) in reply.into_iter().enumerate() {
        if let Some(pause) = part["pause"].as_u64() {
            tokio::time::sleep(Duration::from_millis(pause)).await;
            continue;
        }
        let part = match (part.get("call"), part.get("think")) {
            (Some(call), _) => json!({ "functionCall": { "name": call[0], "args": call[1] } }),
            (_, Some(text)) => json!({ "text": text, "thought": true }),
            _ => json!({ "text": part["text"] }),
        };
        let mut candidate = json!({ "content": { "role": "model", "parts": [part] } });
        if index + 1 == count {
            candidate["finishReason"] = "STOP".into();
        }
        let usage = json!({ "promptTokenCount": 1000, "candidatesTokenCount": 20, "totalTokenCount": 1020 });
        let chunk = json!({ "candidates": [candidate], "usageMetadata": usage, "createTime": Millis::now() });
        if stream.write_all(format!("data: {chunk}\n\n").as_bytes()).await.is_err() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}
