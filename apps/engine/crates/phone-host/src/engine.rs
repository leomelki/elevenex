//! One HTTP exchange per greeted stream. No pool, retries, redirects or inherited headers.
use super::*;
use bytes::Bytes;
use http::{Method, request::Builder};
use http_body_util::{BodyExt, Full, Limited};
use hyper::client::conn::http1;
use tokio_util::sync::DropGuard;

#[derive(Clone)]
pub(super) struct Engine {
    pub opener: Opener,
    pub jobs: TaskTracker,
}
pub(super) struct Answer {
    pub response: Response<Incoming>,
    // Dropping an unread response must tear down the driver even for a silent engine.
    pub driver: DropGuard,
}
impl Answer {
    pub fn content(&self, kind: &str) -> bool {
        let headers = self.response.headers();
        !headers.contains_key("content-encoding")
            && headers.get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|s| {
                s.split(';').next().is_some_and(|s| s.trim().eq_ignore_ascii_case(kind))
            })
    }
    pub async fn json(self, limit: usize) -> Result<Value> {
        if !self.content("application/json") {
            return Err(Unavailable);
        }
        let bytes = Limited::new(self.response.into_body(), limit)
            .collect()
            .await
            .map_err(|_| Unavailable)?
            .to_bytes();
        serde_json::from_slice(&bytes).map_err(|_| Unavailable)
    }
}
impl Engine {
    pub async fn request(&self, mut req: Builder, body: Option<Value>) -> Result<Answer> {
        let bytes = if let Some(value) = body {
            req = req.header("content-type", "application/json");
            Bytes::from(serde_json::to_vec(&value).map_err(|_| Invalid)?)
        } else {
            Bytes::new()
        };
        let request = req
            .header("host", "engine")
            .header("connection", "close")
            .header("accept-encoding", "identity")
            .body(Full::new(bytes))
            .map_err(|_| Invalid)?;
        let stream = (self.opener)().await.map_err(|_| Unavailable)?;
        let (mut client, driver) =
            http1::handshake(TokioIo::new(stream)).await.map_err(|_| Unavailable)?;
        let cancel = CancellationToken::new();
        let guard = cancel.clone().drop_guard();
        self.jobs.spawn(async move {
            tokio::select! {_=cancel.cancelled()=>{},_=driver=>{}}
        });
        let response = client.send_request(request).await.map_err(|_| Unavailable)?;
        Ok(Answer { response, driver: guard })
    }
    pub async fn cleanup(&self, path: &str, token: Option<&str>) {
        let mut req = Request::builder().method(Method::DELETE).uri(path);
        if let Some(token) = token {
            req = req.header("x-elevenex-client-token", token);
        }
        let _ = timeout(Duration::from_secs(5), self.request(req, None)).await;
    }
}
