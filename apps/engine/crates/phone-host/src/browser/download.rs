//! Only the live panel socket can turn an inspection into a native reservation.
//! Neither the upstream token nor a read response is a WebView message.
use super::*;
use base64::{Engine, prelude::BASE64_STANDARD};
use serde::Deserialize;
use tokio::time::Instant;

const CHUNK: usize = 48 * 1024;
const PARTS: u64 = DownloadSelection::LIMIT.div_ceil(CHUNK) as u64;

// The host has already projected a basename. Reject a divergent projection
// instead of renaming it here and potentially concealing its suffix.
fn basename(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or_default().trim_end().to_ascii_lowercase();
    !name.is_empty()
        && !name.starts_with(['.', ' '])
        && !name.ends_with(['.', ' '])
        && !name.contains("  ")
        && !matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        && !(stem.len() == 4
            && (stem.starts_with("com") || stem.starts_with("lpt"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
        && !name.chars().any(|c| {
            c.is_control()
                || (c != ' ' && c.is_whitespace())
                || matches!(c, '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*' |
                '∕' | '⁄' | '／' | '＼' | '\u{061c}' | '\u{200b}'..='\u{200f}' |
                '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
        })
}

#[derive(Clone, PartialEq)]
struct Target {
    tab: String,
    generation: u64,
    request: String,
    name: String,
    url: String,
    display: Option<u64>,
    waiting: bool,
    agent: Option<u64>,
}

impl Target {
    fn active(state: &Value, index: usize) -> Option<Self> {
        if state["phoneDownload"] != 1 || state["picking"] != false {
            return None;
        }
        let tab = state["tabs"].as_array()?.iter().find(|t| t["id"] == state["active"])?;
        let item = &tab["workflows"][index];
        if tab["driver"] != "you"
            || tab["ready"] != true
            || tab["loading"] != false
            || !tab["error"].is_null()
            || item["kind"] != "download"
            || item["status"] != "ready"
        {
            return None;
        }
        Some(Self {
            tab: tab["id"].as_str()?.into(),
            generation: tab["generation"].as_u64()?,
            request: item["id"].as_str()?.into(),
            name: item["name"].as_str()?.into(),
            url: tab["url"].as_str()?.into(),
            display: tab["displayEpoch"].as_u64(),
            waiting: tab["waiting"].as_bool()?,
            agent: tab["agentSessionId"].as_u64(),
        })
    }

    fn body(&self) -> Value {
        json!({"tabId":self.tab,"requestId":self.request,"generation":self.generation})
    }
}

struct Review {
    id: String,
    token: String,
    origin: Option<String>,
    size: usize,
    until: Instant,
}
struct Reading {
    selection: DownloadSelection,
    bytes: Vec<u8>,
    next: u64,
}
#[derive(Default)]
pub(super) struct Downloads {
    layout: Option<u64>,
    sequence: Option<u64>,
    presented: bool,
    revision: u64,
    available: Vec<Target>,
    target: Option<Target>,
    inspection: Option<u64>,
    abandoned: Option<u64>,
    review: Option<Review>,
    reading: Option<Reading>,
    // Retain this guard after offer until native completion or viewer loss.
    viewer: Option<tokio_util::sync::DropGuard>,
    done: Option<CancellationToken>,
    outgoing: Option<Value>,
    deadline: Option<Instant>,
}

impl Downloads {
    fn retire(&mut self) {
        self.target = None;
        self.viewer = None;
        self.reading = None;
        self.done = None;
        if self.inspection.is_some() {
            self.abandoned = self.inspection.take();
        }
        self.review = None;
        self.outgoing = None;
        self.deadline = None;
    }

    pub(super) fn hide(&mut self) {
        self.retire();
        self.presented = false;
        self.layout = None;
    }

    pub(super) fn observe(&mut self, state: &Value, layout: Option<u64>) -> Result<()> {
        let revision = count(&state["revision"])?;
        if revision < self.revision {
            self.hide();
            return Ok(());
        }
        self.revision = revision;
        if layout.is_some() && self.layout == layout {
            self.presented = true;
        }
        self.available = (0..4).filter_map(|index| Target::active(state, index)).collect();
        if self.target.as_ref().is_some_and(|target| !self.available.contains(target)) {
            self.retire();
        }
        Ok(())
    }

    fn inspect(&mut self, n: u64, body: &Value) -> Result<Value> {
        let target =
            self.available.iter().find(|t| body["requestId"] == t.request).ok_or(Forbidden)?;
        check(
            self.presented
                && self.inspection.is_none()
                && self.viewer.is_none()
                && *body == target.body(),
        )?;
        self.review = None;
        self.target = Some(target.clone());
        self.inspection = Some(n);
        self.deadline = Some(Instant::now() + Duration::from_secs(30));
        let mut body = target.body();
        body["part"] = json!({"kind":"inspect"});
        Ok(json!({"id":n,"method":"download","body":body}))
    }

    fn select(
        &mut self,
        n: u64,
        body: &Value,
        end: CancellationToken,
        reserve: impl FnOnce(&str, CancellationToken) -> Option<DownloadSelection>,
    ) -> Result<Value> {
        keys(body, "reviewId operation")?;
        let review = self.review.as_ref().ok_or(Forbidden)?;
        let operation = id(&body["operation"])?;
        check(
            self.presented
                && self.target.is_some()
                && self.viewer.is_none()
                && id(&body["reviewId"])? == review.id
                && review.size > 0,
        )?;
        if Instant::now() >= review.until {
            self.retire();
            return Ok(json!({"id":n,"result":{"requestId":operation,"status":"expired"}}));
        }
        let Some(selection) = reserve(operation, end.clone()) else {
            self.retire();
            return Ok(json!({"id":n,"result":{"requestId":operation,"status":"failed"}}));
        };
        self.viewer = Some(end.drop_guard());
        self.done = Some(selection.done());
        self.reading = Some(Reading { selection, bytes: Vec::with_capacity(review.size), next: n });
        self.queue_read()?;
        Ok(json!({"id":n,"result":{"requestId":operation,"status":"preparing"}}))
    }

    fn queue_read(&mut self) -> Result<()> {
        let read = self.reading.as_ref().ok_or(Invalid)?;
        let mut body = self.target.as_ref().ok_or(Invalid)?.body();
        body["token"] = json!(self.review.as_ref().ok_or(Invalid)?.token);
        body["part"] = json!({"kind":"read","offset":read.bytes.len()});
        self.outgoing = Some(json!({"id":read.next,"method":"download","body":body}));
        self.deadline = Some(Instant::now() + Duration::from_secs(30));
        Ok(())
    }

    fn receipt(&mut self, raw: &str, n: u64) -> Result<Option<Value>> {
        let inspecting = self.inspection.take() == Some(n);
        let receipt: Receipt = serde_json::from_str(raw).map_err(|_| Invalid)?;
        self.deadline = None;
        let result = match receipt {
            Receipt::Failure { id, failed } if id == n && failed => {
                self.retire();
                return Ok(inspecting.then(|| json!({"id":n,"failed":true})));
            }
            Receipt::Success { id, result } if id == n => result,
            _ => return Err(Invalid),
        };
        let target = self.target.as_ref().ok_or(Invalid)?;
        if inspecting {
            let Part::Inspect { token, name, origin, size } = result else { return Err(Invalid) };
            check(
                validate::uuid(&token)
                    && size <= DownloadSelection::LIMIT
                    && name == target.name
                    && basename(&name),
            )?;
            if !origin.is_null() {
                chooser::origin(&origin)?;
                check(exports::site(origin.as_str().ok_or(Invalid)?))?;
            }
            let review = Review {
                id: crate::uuid().map_err(|_| Unavailable)?,
                token,
                size,
                origin: origin.as_str().map(String::from),
                until: Instant::now() + Duration::from_secs(120),
            };
            let reply = json!({"id":n,"result":{"reviewId":review.id,"name":name,"origin":origin,"size":size}});
            self.review = Some(review);
            return Ok(Some(reply));
        }

        let Part::Read { token, offset, size, data } = result else { return Err(Invalid) };
        let review = self.review.as_ref().ok_or(Invalid)?;
        let read = self.reading.as_mut().ok_or(Invalid)?;
        check(
            n == read.next
                && token == review.token
                && offset == read.bytes.len()
                && size == review.size
                && offset < size,
        )?;
        let length = CHUNK.min(size - offset);
        check(data.len() == length.div_ceil(3) * 4)?;
        let chunk = BASE64_STANDARD.decode(data).map_err(|_| Invalid)?;
        check(chunk.len() == length)?;
        read.bytes.extend_from_slice(&chunk);
        if read.bytes.len() < size {
            read.next += 1;
            self.queue_read()?;
        } else {
            let read = self.reading.take().ok_or(Invalid)?;
            let offered = read.selection.offer_verified(VerifiedDownload {
                label: target.name.clone(),
                origin: review.origin.clone(),
                bytes: read.bytes.into_boxed_slice(),
            });
            if !offered {
                self.retire();
            }
        }
        Ok(None)
    }
}

// Parse the original envelope again for private receipts. A Value alone
// collapses duplicate JSON keys, including offsets and transaction IDs.
#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Receipt {
    Success { id: u64, result: Part },
    Failure { id: u64, failed: bool },
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Part {
    Inspect { token: String, name: String, origin: Value, size: usize },
    Read { token: String, offset: usize, size: usize, data: String },
}

impl Browser {
    pub(crate) fn phone_message(
        &mut self,
        v: Value,
        state: &State,
        scope: &str,
        task: u64,
    ) -> Result<(bool, Value)> {
        let n = integer(&v["id"], self.last + 1, SAFE)?;
        let method = text(&v["method"], 16)?;
        let b = &v["body"];
        if matches!(method, "inspectDownload" | "saveDownload" | "dismissDownload") {
            keys(&v, "id method body")?;
            check(
                !self.panel.is_cancelled() && state.exports.enabled() && self.pending.len() < 32,
            )?;
            state.require(scope)?;
            self.last = n;
            let d = &mut self.downloads;
            if method == "inspectDownload" {
                check(!self.pending.values().any(|(method, _)| {
                    matches!(method.as_str(), "layout" | "command" | "chooser")
                }))?;
                return Ok((true, d.inspect(n, b)?));
            }
            if method == "dismissDownload" {
                keys(b, "reviewId")?;
                let review_id = id(&b["reviewId"])?;
                if d.review.as_ref().is_some_and(|r| review_id == r.id) {
                    d.retire();
                }
                return Ok((false, json!({"id":n,"result":null})));
            }
            // Reserve enough increasing wire IDs for all 48 KiB reads. No
            // concurrent WebView request can consume a private receipt.
            check(n <= SAFE - (PARTS - 1))?;
            self.last += PARTS - 1;
            let reply = d.select(n, b, self.panel.child_token(), |operation, end| {
                state.select_download(scope, task, operation, end)
            })?;
            return Ok((false, reply));
        }
        self.request(&v)?;
        let d = &mut self.downloads;
        if method == "layout" {
            d.hide();
            let sequence = count(&b["sequence"])?;
            if d.sequence.is_none_or(|old| sequence > old) && b.get("tabId").is_none() {
                d.sequence = Some(sequence);
                if b["visible"] == true && b["interactive"] == true {
                    d.layout = Some(n);
                }
            }
        } else if !matches!(method, "state" | "video" | "frame" | "cancel") {
            d.retire();
        }
        check(d.reading.is_none())?;
        Ok((true, v))
    }

    pub(crate) fn engine_message(
        &mut self,
        raw: &str,
        task: u64,
        scope: &str,
    ) -> Result<Option<Value>> {
        let v: Value = serde_json::from_str(raw).map_err(|_| Invalid)?;
        let d = &mut self.downloads;
        if let Some(n) = v["id"].as_u64()
            && (d.inspection == Some(n) || d.reading.as_ref().is_some_and(|r| r.next == n))
        {
            return d.receipt(raw, n);
        }
        if matches!(v["result"]["kind"].as_str(), Some("inspect" | "read")) {
            // A revoked read may have been in flight. Drop its late receipt.
            if d.inspection.is_none() && d.reading.is_none() {
                return Ok(None);
            }
            return Err(Invalid);
        }
        self.response(v, task, scope)
    }

    pub(crate) fn abandoned_inspection(&mut self) -> Option<u64> {
        self.downloads.abandoned.take()
    }

    pub(crate) fn next_read(&mut self) -> Option<Value> {
        if self.downloads.done.as_ref().is_some_and(CancellationToken::is_cancelled) {
            self.downloads.retire();
        }
        self.downloads.outgoing.take()
    }

    pub(crate) async fn interrupted(&self) -> bool {
        let d = &self.downloads;
        let timeout = async {
            match d.deadline {
                Some(at) => tokio::time::sleep_until(at).await,
                None => std::future::pending().await,
            }
        };
        let completed = async {
            if let Some(read) = &d.reading {
                return read.selection.cancelled().await;
            }
            match &d.done {
                Some(done) => done.cancelled().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = self.panel.cancelled() => true,
            _ = completed => false,
            _ = timeout => true,
        }
    }
    pub(crate) fn finish_download(&mut self) {
        self.downloads.retire();
    }
}
