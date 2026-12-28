//! A stand-in for the Messages API, so that the real `claude` can be tested
//! without an account and without cost.

use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{collections::VecDeque, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};

/// What to answer to one request.
#[derive(Clone, Default)]
pub struct Reply {
    blocks: Vec<Value>,
    status: Option<u16>,
    /// Between pieces of text.
    pace: Duration,
    /// Fail while writing this block.
    fail_in: Option<usize>,
}

pub fn text(text: &str) -> Reply {
    Reply::default().text(text)
}
pub fn call(name: &str, input: Value) -> Reply {
    Reply::default().call(name, input)
}
pub fn status(status: u16) -> Reply {
    Reply { status: Some(status), ..Reply::default() }
}

impl Reply {
    pub fn text(mut self, text: &str) -> Self {
        self.blocks.push(json!({ "type": "text", "text": text }));
        self
    }
    pub fn thinking(mut self, text: &str) -> Self {
        self.blocks.push(json!({ "type": "thinking", "thinking": text, "signature": "c2ln" }));
        self
    }
    pub fn call(mut self, name: &str, input: Value) -> Self {
        let id = format!("toolu_{}", base::hex_token(12));
        self.blocks.push(json!({ "type": "tool_use", "id": id, "name": name, "input": input }));
        self
    }
    pub fn slowly(mut self) -> Self {
        self.pace = Duration::from_millis(60);
        self
    }
    pub fn failing_in(mut self, block: usize) -> Self {
        self.fail_in = Some(block);
        self
    }
}

#[derive(Clone)]
pub struct Api {
    pub url: String,
    replies: Arc<Mutex<VecDeque<Reply>>>,
    /// Answers to agents, recognized by "assignment" in their first message.
    agents: Arc<Mutex<VecDeque<Reply>>>,
    pub requests: Arc<Mutex<Vec<Value>>>,
}

impl Api {
    pub async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api = Self {
            url: format!("http://{}", listener.local_addr().unwrap()),
            replies: Arc::default(),
            agents: Arc::default(),
            requests: Arc::default(),
        };
        let server = api.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let server = server.clone();
                tokio::spawn(async move { server.serve(stream).await });
            }
        });
        api
    }
    pub fn answer(&self, replies: impl IntoIterator<Item = Reply>) {
        self.replies.lock().extend(replies);
    }
    pub fn answer_agents(&self, replies: impl IntoIterator<Item = Reply>) {
        self.agents.lock().extend(replies);
    }

    async fn serve(&self, stream: TcpStream) -> Option<()> {
        let mut stream = BufReader::new(stream);
        loop {
            let mut first = String::new();
            if stream.read_line(&mut first).await.ok()? == 0 {
                return None;
            }
            let mut length = 0;
            loop {
                let mut line = String::new();
                stream.read_line(&mut line).await.ok()?;
                let line = line.trim().to_ascii_lowercase();
                if line.is_empty() {
                    break;
                }
                if let Some(value) = line.strip_prefix("content-length:") {
                    length = value.trim().parse().ok()?;
                }
            }
            let mut body = vec![0; length];
            stream.read_exact(&mut body).await.ok()?;
            let body: Value = serde_json::from_slice(&body).unwrap_or_default();
            let messages = first.contains("/v1/messages") && !first.contains("count_tokens");
            if !messages {
                respond(&mut stream, 404, "{}").await?;
                continue;
            }
            self.requests.lock().push(body.clone());
            let agent = body["messages"][0].to_string().contains("assignment");
            let queue = if agent { &self.agents } else { &self.replies };
            let reply = queue.lock().pop_front().unwrap_or_else(|| text("OK"));
            match reply.status {
                Some(status) => {
                    let error = json!({ "type": "error", "error": {
                        "type": if status == 529 { "overloaded_error" } else { "invalid_request_error" },
                        "message": "made up",
                    } });
                    respond(&mut stream, status, &error.to_string()).await?;
                }
                None if body["stream"] == true => {
                    // Without a length the end of the reply is the end of the
                    // connection.
                    let head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\
                                connection: close\r\n\r\n";
                    stream.write_all(head.as_bytes()).await.ok()?;
                    return stream_reply(&mut stream, &body, reply).await;
                }
                None => {
                    let message = message(&body, &reply.blocks);
                    respond(&mut stream, 200, &message.to_string()).await?;
                }
            }
        }
    }
}

fn message(request: &Value, blocks: &[Value]) -> Value {
    json!({
        "id": format!("msg_{}", base::hex_token(12)), "type": "message", "role": "assistant",
        "model": request["model"], "content": blocks, "stop_reason": null, "stop_sequence": null,
        "usage": { "input_tokens": 10, "cache_creation_input_tokens": 5,
                   "cache_read_input_tokens": 1000, "output_tokens": 1 },
    })
}

async fn respond(stream: &mut BufReader<TcpStream>, status: u16, body: &str) -> Option<()> {
    let length = body.len();
    let response = format!(
        "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {length}\r\n\r\n\
         {body}"
    );
    stream.write_all(response.as_bytes()).await.ok()
}

async fn stream_reply(
    stream: &mut BufReader<TcpStream>,
    request: &Value,
    reply: Reply,
) -> Option<()> {
    let mut events = vec![json!({ "type": "message_start", "message": message(request, &[]) })];
    for (index, block) in reply.blocks.iter().enumerate() {
        let (mut empty, kind) = (block.clone(), block["type"].as_str()?);
        let pieces = |text: &Value| -> Vec<String> {
            let letters: Vec<char> = text.as_str().unwrap_or_default().chars().collect();
            letters.chunks(8).map(|piece| piece.iter().collect()).collect()
        };
        let deltas: Vec<Value> = match kind {
            "text" => {
                empty["text"] = json!("");
                let text = pieces(&block["text"]).into_iter();
                text.map(|piece| json!({ "type": "text_delta", "text": piece })).collect()
            }
            "thinking" => {
                empty["thinking"] = json!("");
                empty["signature"] = json!("");
                let text = pieces(&block["thinking"]).into_iter();
                text.map(|piece| json!({ "type": "thinking_delta", "thinking": piece }))
                    .chain([json!({ "type": "signature_delta", "signature": "c2ln" })])
                    .collect()
            }
            _ => {
                empty["input"] = json!({});
                let input = block["input"].to_string();
                vec![json!({ "type": "input_json_delta", "partial_json": input })]
            }
        };
        events
            .push(json!({ "type": "content_block_start", "index": index, "content_block": empty }));
        for delta in deltas {
            events.push(json!({ "type": "content_block_delta", "index": index, "delta": delta }));
        }
        if reply.fail_in == Some(index) {
            let error = json!({ "type": "overloaded_error", "message": "Overloaded" });
            events.push(json!({ "type": "error", "error": error }));
            break;
        }
        events.push(json!({ "type": "content_block_stop", "index": index }));
    }
    if reply.fail_in.is_none() {
        let calls = reply.blocks.iter().any(|block| block["type"] == "tool_use");
        let reason = if calls { "tool_use" } else { "end_turn" };
        events.push(json!({
            "type": "message_delta", "delta": { "stop_reason": reason, "stop_sequence": null },
            "usage": { "input_tokens": 10, "cache_creation_input_tokens": 5,
                       "cache_read_input_tokens": 1000, "output_tokens": 20 },
        }));
        events.push(json!({ "type": "message_stop" }));
    }
    for event in events {
        let kind = event["type"].as_str()?;
        stream.write_all(format!("event: {kind}\ndata: {event}\n\n").as_bytes()).await.ok()?;
        if kind == "content_block_delta" {
            stream.flush().await.ok()?;
            tokio::time::sleep(reply.pace).await;
        }
    }
    stream.shutdown().await.ok()
}
