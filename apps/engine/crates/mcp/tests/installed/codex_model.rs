//! A model over the Responses API that makes given calls, one per request.

use crate::pi_model::request;
use serde_json::{Value, json};
use tokio::{
    io::AsyncWriteExt,
    net::{TcpListener, TcpStream},
};

pub async fn serve(calls: Vec<(&'static str, Value)>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(answer(stream, calls.clone()));
        }
    });
    url
}

async fn answer(mut stream: TcpStream, calls: Vec<(&'static str, Value)>) -> Option<()> {
    let (_, body) = request(&mut stream).await?;
    let input = body["input"].as_array().cloned().unwrap_or_default();
    let done = input.iter().filter(|item| item["type"] == "function_call_output").count();
    let item = match calls.into_iter().nth(done) {
        Some((tool, arguments)) => {
            let mut call = json!({ "type": "function_call", "id": format!("fc_{done}"),
                                   "call_id": format!("call_{done}"), "name": tool,
                                   "arguments": arguments.to_string() });
            // Tools of a server are offered as a namespace or under long names.
            let spaces = body["tools"].as_array().cloned().unwrap_or_default();
            let ours = |tool: &&Value| tool["name"].to_string().contains("elevenex");
            match spaces.iter().find(ours) {
                Some(space) if space["type"] == "namespace" => {
                    call["namespace"] = space["name"].clone();
                }
                _ => call["name"] = format!("mcp__elevenex__{tool}").into(),
            }
            call
        }
        None => json!({ "type": "message", "id": "m", "role": "assistant",
                        "content": [{ "type": "output_text", "text": "OK" }] }),
    };
    let usage = json!({ "input_tokens": 1, "output_tokens": 1, "total_tokens": 2 });
    let events = [
        json!({ "type": "response.created", "response": { "id": "r" } }),
        json!({ "type": "response.output_item.done", "output_index": 0, "item": item }),
        json!({ "type": "response.completed", "response": { "id": "r", "usage": usage } }),
    ];
    let mut text = String::from(
        "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n",
    );
    for event in events {
        let kind = event["type"].as_str()?;
        text.push_str(&format!("event: {kind}\ndata: {event}\n\n"));
    }
    stream.write_all(text.as_bytes()).await.ok()
}
