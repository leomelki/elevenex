//! Just enough HTTP around the tools for the clients under test.

use base::SessionId;
use mcp::{Reply, Tools};
use serde_json::Value;
use std::sync::{Arc, Mutex};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};

pub const TOKEN: &str = "very-secret";

pub struct Listener {
    pub url: String,
    seen: Arc<Mutex<Vec<Value>>>,
}

impl Listener {
    pub async fn start(tools: Tools, me: SessionId) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/mcp", listener.local_addr().unwrap());
        let seen: Arc<Mutex<Vec<Value>>> = Arc::default();
        let log = seen.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let (tools, log) = (tools.clone(), log.clone());
                tokio::spawn(async move { serve(stream, tools, me, log).await });
            }
        });
        Self { url, seen }
    }

    /// The first message of the client, without what differs between runs.
    pub fn hello(&self) -> String {
        let seen = self.seen.lock().unwrap();
        let hello = seen.iter().find(|message| message["method"] == "initialize");
        hello.map(Value::to_string).unwrap_or_default()
    }
}

async fn serve(
    stream: TcpStream,
    tools: Tools,
    me: SessionId,
    log: Arc<Mutex<Vec<Value>>>,
) -> Option<()> {
    let mut stream = BufReader::new(stream);
    loop {
        let (mut head, mut length, mut chunked) = (String::new(), 0, false);
        loop {
            let from = head.len();
            if stream.read_line(&mut head).await.ok()? == 0 {
                return None;
            }
            let line = head[from..].trim().to_ascii_lowercase();
            if line.is_empty() {
                break;
            }
            if let Some(value) = line.strip_prefix("content-length:") {
                length = value.trim().parse().ok()?;
            }
            chunked |= line.starts_with("transfer-encoding:") && line.contains("chunked");
        }
        let mut body = vec![0; length];
        stream.read_exact(&mut body).await.ok()?;
        while chunked {
            let mut size = String::new();
            stream.read_line(&mut size).await.ok()?;
            let size = usize::from_str_radix(size.trim(), 16).ok()?;
            let mut chunk = vec![0; size + 2];
            stream.read_exact(&mut chunk).await.ok()?;
            body.extend_from_slice(&chunk[..size]);
            chunked = size > 0;
        }
        let small = head.to_ascii_lowercase();
        if !small.contains(&format!("authorization: bearer {TOKEN}")) {
            respond(&mut stream, "401 Unauthorized", "").await?;
            continue;
        }
        if !small.starts_with("post ") {
            respond(&mut stream, "405 Method Not Allowed", "").await?;
            continue;
        }
        log.lock().unwrap().push(serde_json::from_slice(&body).unwrap_or_default());
        match tools.handle(me, &body).await {
            Reply::Accepted => respond(&mut stream, "202 Accepted", "").await?,
            Reply::Message(message) => respond(&mut stream, "200 OK", &message).await?,
            Reply::Stream(mut events) => {
                let head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\
                            cache-control: no-cache\r\nconnection: close\r\n\r\n";
                stream.write_all(head.as_bytes()).await.ok()?;
                while let Some(event) = events.next().await {
                    stream.write_all(&event).await.ok()?;
                    stream.flush().await.ok()?;
                }
                return None;
            }
        }
    }
}

async fn respond(stream: &mut BufReader<TcpStream>, status: &str, body: &str) -> Option<()> {
    let length = body.len();
    let response = format!(
        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {length}\r\n\r\n{body}"
    );
    stream.write_all(response.as_bytes()).await.ok()
}
