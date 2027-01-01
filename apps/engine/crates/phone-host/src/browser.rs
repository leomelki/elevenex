use super::{validate::*, *};
use std::collections::{HashMap, HashSet};
mod chooser;
mod download;
mod input;

// Project exactly the state used by the phone. No authenticator, file picker,
// desktop job, source snapshot or private browser session leaves the engine.
pub fn state(v: &mut Value, task: u64, scope: &str) -> Result<()> {
    project(
        v,
        "taskId revision privacy tabs active ports agentRequests attention picking picked phoneChooser phoneDownload",
    )?;
    if let Some(version) = v.get("phoneChooser") {
        check(version == 1)?;
    }
    if v["phoneDownload"] != 1 {
        v.as_object_mut().ok_or(Invalid)?.remove("phoneDownload");
    }
    check(v["taskId"] == task && v["privacy"] == "content-withheld")?;
    count(&v["revision"])?;
    v["scopeId"] = json!(scope);
    v["videoStream"] = json!("h264");
    v["picking"] = json!(flag(&v["picking"])? || !v["picked"].is_null());
    v["picked"] = Value::Null;
    let mut tabs = HashSet::new();
    for tab in list(&mut v["tabs"], 12)? {
        project(
            tab,
            "id url title driver agentSessionId generation displayEpoch loading ready canGoBack canGoForward error waiting workflows",
        )?;
        check(tabs.insert(id(&tab["id"])?.to_owned()))?;
        text(&tab["title"], 200)?;
        if tab["url"] != "" {
            input::url(&tab["url"])?;
        }
        one(&tab["driver"], "you agent needs")?;
        positive(&tab["generation"])?;
        if !tab["agentSessionId"].is_null() {
            positive(&tab["agentSessionId"])?;
        }
        if let Some(n) = tab.get("displayEpoch") {
            positive(n)?;
        }
        if !tab["error"].is_null() {
            text(&tab["error"], 400)?;
        }
        if tab.get("canGoForward").is_none() {
            tab["canGoForward"] = json!(false);
        }
        for key in ["loading", "ready", "canGoBack", "canGoForward", "waiting"] {
            flag(&tab[key])?;
        }
        if let Some(workflows) = tab.get_mut("workflows") {
            let mut workflow_ids = HashSet::new();
            for w in list(workflows, 4)? {
                check(workflow_ids.insert(id(&w["id"])?.to_owned()))?;
                match w["kind"].as_str() {
                    Some("dialog") => {
                        project(w, "kind id type message defaultValue")?;
                        one(&w["type"], "alert confirm beforeunload prompt")?;
                        text(&w["message"], 4000)?;
                        text(&w["defaultValue"], 4096)?;
                    }
                    Some("upload") => {
                        project(w, "kind id multiple")?;
                        flag(&w["multiple"])?;
                    }
                    Some("download") => {
                        project(w, "kind id name status")?;
                        text(&w["name"], 200)?;
                        one(&w["status"], "ready receiving")?;
                    }
                    _ => return Err(Invalid),
                }
            }
        }
    }
    if v.get("active") != Some(&Value::Null) {
        check(tabs.contains(id(&v["active"])?))?;
    }
    for p in list(&mut v["ports"], 32)? {
        integer(p, 1, 65535)?;
    }
    if let Some(a) = v.get_mut("attention") {
        project(a, "message")?;
        text(&a["message"], 400)?;
    }
    if let Some(requests) = v.get_mut("agentRequests") {
        let mut seen = HashSet::new();
        for r in list(requests, 4)? {
            project(r, "id tabId sessionId message kind status")?;
            check(
                r["status"] == "pending"
                    && seen.insert(id(&r["id"])?.to_owned())
                    && tabs.contains(id(&r["tabId"])?),
            )?;
            positive(&r["sessionId"])?;
            text(&r["message"], 2000)?;
            one(&r["kind"], "action element")?;
        }
    }
    Ok(())
}

#[derive(Default)]
pub struct Browser {
    pub(crate) panel: Arc<CancellationToken>,
    downloads: download::Downloads,
    last: u64,
    pending: HashMap<u64, (String, Option<chooser::Receipt>)>,
    videos: HashMap<String, (String, u64)>,
}
impl Browser {
    pub fn request(&mut self, v: &Value) -> Result<()> {
        keys(v, "id method body")?;
        let n = integer(&v["id"], self.last + 1, SAFE)?;
        let method = text(&v["method"], 16)?;
        let b = &v["body"];
        let mut receipt = None;
        match method {
            "chooser" => receipt = Some(chooser::request(b)?),
            "state" => check(v.get("body").is_none())?,
            "cancel" => {
                let previous = positive(b)?;
                if self.pending.get(&previous).is_some_and(|(m, _)| m == "frame") {
                    self.pending.remove(&previous);
                }
            }
            "video" => {
                keys(b, "tabId subscription action sequence maxInFlight oneWay")?;
                let tab = id(&b["tabId"])?;
                let sub = id(&b["subscription"])?;
                count(&b["sequence"])?;
                if let Some(n) = b.get("maxInFlight") {
                    integer(n, 3, 8)?;
                }
                check(b.get("oneWay").is_none_or(|n| n == true))?;
                match one(&b["action"], "start stop ack")? {
                    "start" => {
                        check(self.videos.len() < 12 || self.videos.contains_key(tab))?;
                        self.videos.insert(tab.into(), (sub.into(), n));
                    }
                    "stop" if self.videos.get(tab).is_some_and(|(active, _)| active == sub) => {
                        self.videos.remove(tab);
                    }
                    _ => {}
                }
            }
            _ => input::validate(method, b)?,
        }
        self.last = n;
        check(self.pending.len() < 32)?;
        if method != "video" || b["oneWay"] != true {
            self.pending.insert(n, (method.into(), receipt));
        }
        Ok(())
    }
    pub fn response(&mut self, mut v: Value, task: u64, scope: &str) -> Result<Option<Value>> {
        if v["event"] == "state" {
            project(&mut v, "event state")?;
            state(&mut v["state"], task, scope)?;
            self.downloads.observe(&v["state"], None)?;
            return Ok(Some(v));
        }
        if v["event"] == "video-ended" {
            let sub = id(&v["subscription"])?;
            let before = self.videos.len();
            self.videos.retain(|_, (s, _)| s != sub);
            return Ok((before != self.videos.len())
                .then(|| json!({"event":"video-ended","subscription":sub})));
        }
        let n = positive(&v["id"])?;
        if v["failed"] == true {
            self.videos.retain(|_, (_, i)| *i != n);
        }
        let Some((method, receipt)) = self.pending.remove(&n) else { return Ok(None) };
        if v["failed"] == true {
            if method == "layout" {
                self.downloads.hide();
            }
            return Ok(Some(json!({"id":n,"failed":true})));
        }
        if let Some(receipt) = receipt {
            receipt.validate(&v)?;
            return Ok(Some(v));
        }
        project(&mut v, "id result")?;
        let result = v.get_mut("result").ok_or(Invalid)?;
        match method.as_str() {
            "state" | "command" | "layout" => {
                state(result, task, scope)?;
                self.downloads.observe(result, (method == "layout").then_some(n))?;
            }
            "input" => {
                project(result, "generation revision clipboard")?;
                positive(&result["generation"])?;
                count(&result["revision"])?;
                if let Some(s) = result.get("clipboard") {
                    text(s, 65536)?;
                }
            }
            _ => check(result.is_null())?,
        }
        Ok(Some(v))
    }
    pub fn picture(&mut self, bytes: &[u8]) -> Result<bool> {
        let len =
            u32::from_be_bytes(bytes.get(..4).ok_or(Invalid)?.try_into().map_err(|_| Invalid)?)
                as usize;
        check(len <= 1024 && len + 4 < bytes.len() && bytes.len() - len - 4 <= 3_000_000)?;
        let v: Value = serde_json::from_slice(&bytes[4..len + 4]).map_err(|_| Invalid)?;
        positive(&v["sequence"])?;
        integer(&v["width"], 1, 2560)?;
        integer(&v["height"], 1, 1600)?;
        if let Some(n) = v.get("displayEpoch") {
            positive(n)?;
        }
        if v["event"] == "video" {
            keys(&v, "event tabId subscription sequence width height displayEpoch video")?;
            let video = &v["video"];
            keys(video, "epoch timestamp codec key")?;
            id(&video["epoch"])?;
            count(&video["timestamp"])?;
            flag(&video["key"])?;
            check(video["codec"] == "avc1.42E02A")?;
            let sub = id(&v["subscription"])?;
            return Ok(self.videos.get(id(&v["tabId"])?).is_some_and(|(s, _)| s == sub));
        }
        keys(&v, "id sequence width height displayEpoch")?;
        let n = positive(&v["id"])?;
        if !self.pending.get(&n).is_some_and(|(m, _)| m == "frame") {
            return Ok(false);
        }
        self.pending.remove(&n);
        Ok(true)
    }
}
