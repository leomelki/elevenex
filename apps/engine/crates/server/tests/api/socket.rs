//! Just enough of a WebSocket client to talk to a terminal or a browser.

use crate::world::{KEY, World};
use serde_json::Value;
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};

pub struct Socket(TcpStream);

impl World {
    /// The status line if the server does not agree.
    pub async fn connect(&self, path: &str, key: Option<&str>) -> Result<Socket, String> {
        let address = self.base.strip_prefix("http://").unwrap();
        let mut stream = TcpStream::connect(address).await.unwrap();
        let key = key.map_or(String::new(), |key| format!("x-elevenex-key: {key}\r\n"));
        let request = format!(
            "GET {path} HTTP/1.1\r\nhost: {address}\r\nupgrade: websocket\r\nconnection: upgrade\r\n\
             sec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n{key}\r\n"
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            head.push(stream.read_u8().await.unwrap());
        }
        let head = String::from_utf8(head).unwrap();
        let status = head.lines().next().unwrap();
        if status.contains("101") { Ok(Socket(stream)) } else { Err(status.to_owned()) }
    }
    pub async fn terminal(&self, task: i64, id: i64, rest: &str) -> Socket {
        let path = format!("/api/desktop-workspace/tasks/{task}/terminals/{id}/view?{rest}");
        self.connect(&path, Some(KEY)).await.unwrap()
    }
}

impl Socket {
    pub async fn say(&mut self, message: Value) {
        let text = message.to_string();
        assert!(text.len() < 126, "longer than this client knows");
        let mut frame = vec![0x81, 0x80 | text.len() as u8, 0, 0, 0, 0];
        frame.extend_from_slice(text.as_bytes());
        self.0.write_all(&frame).await.unwrap();
    }

    /// The next message of the terminal, and the output it carries. `None` when
    /// the server says goodbye.
    pub async fn hear(&mut self) -> Option<(Value, Vec<u8>)> {
        tokio::time::timeout(Duration::from_secs(20), self.next()).await.expect("20 silent seconds")
    }

    async fn next(&mut self) -> Option<(Value, Vec<u8>)> {
        loop {
            let kind = self.0.read_u8().await.ok()? & 0x0f;
            let length = match self.0.read_u8().await.ok()? {
                126 => usize::from(self.0.read_u16().await.ok()?),
                127 => self.0.read_u64().await.ok()? as usize,
                length => usize::from(length),
            };
            let mut body = vec![0; length];
            self.0.read_exact(&mut body).await.ok()?;
            match kind {
                2 => {
                    let head = u32::from_le_bytes(body[..4].try_into().unwrap()) as usize;
                    // A picture of an app has no message in front.
                    let Some(message) = body[4..].get(..head) else {
                        return Some((Value::Null, body));
                    };
                    let message = serde_json::from_slice(message).unwrap();
                    return Some((message, body[4 + head..].to_vec()));
                }
                1 => {
                    let text = String::from_utf8(body).unwrap();
                    let message = serde_json::from_str(&text).unwrap_or(Value::String(text));
                    return Some((message, vec![]));
                }
                8 => return None,
                9 | 10 => {}
                other => panic!("an unexpected kind of message: {other}"),
            }
        }
    }
}
