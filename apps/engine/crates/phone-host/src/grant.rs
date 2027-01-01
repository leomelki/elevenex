//! Each scope owns its grants, including one overlapping renewal for in-flight work.
use super::*;
use jiff::{Timestamp, fmt::rfc2822};
use tokio::time::{Instant, sleep_until};

const SESSIONS: &str = "/api/desktop-client/sessions";
const AHEAD: Duration = Duration::from_secs(240);
struct Grant {
    token: String,
    deadline: Instant,
    expires: i64,
}
pub(super) struct Scope {
    pub id: String,
    pub end: CancellationToken,
    current: Mutex<Option<Grant>>,
    panels: Mutex<std::collections::HashMap<u64, std::sync::Weak<CancellationToken>>>,
}
impl Scope {
    // At most the live task viewers. Revoke a previous selection locally,
    // even if its engine close frame is delayed behind a download reply.
    pub fn panel(&self, task: u64) -> Arc<CancellationToken> {
        let current = Arc::new(self.end.child_token());
        let mut panels = self.panels.lock();
        panels.retain(|_, token| token.strong_count() > 0);
        if let Some(previous) =
            panels.insert(task, Arc::downgrade(&current)).and_then(|token| token.upgrade())
        {
            previous.cancel();
        }
        current
    }
}
impl State {
    pub fn require(&self, id: &str) -> Result<Arc<Scope>> {
        self.scope
            .lock()
            .as_ref()
            .filter(|s| s.id == id && !s.end.is_cancelled() && s.current.lock().is_some())
            .cloned()
            .ok_or(Stale)
    }
    pub async fn open(&self) -> Result<Value> {
        let now = Instant::now();
        let scope = Arc::new(Scope {
            id: uuid().map_err(|_| Unavailable)?,
            end: self.stop.child_token(),
            current: Mutex::default(),
            panels: Mutex::default(),
        });
        {
            let mut recent = self.openings.lock();
            recent.retain(|t| now.saturating_duration_since(*t) < Duration::from_secs(10));
            if recent.len() >= 8 {
                return Err(Busy);
            }
            recent.push(now);
            let mut active = self.scope.lock();
            if self.retiring.load(Ordering::Acquire) || self.stop.is_cancelled() {
                return Err(Stale);
            }
            if let Some(old) = active.replace(scope.clone()) {
                old.end.cancel();
            }
        }
        let guard = scope.end.clone().drop_guard();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let engine = self.engine.clone();
        let owned = scope.clone();
        self.engine.jobs.spawn(async move {
            let _retire = owned.end.clone().drop_guard();
            owned.manage(engine, tx).await;
        });
        tokio::select! {
            biased;
            result = rx => result.map_err(|_|Unavailable)??,
            _ = scope.end.cancelled() => return Err(Stale),
        }
        self.require(&scope.id)?;
        guard.disarm();
        let mut lease = json!({"machineId":self.machine,"name":self.name,
            "scope":{"id":scope.id,"backendSha":self.sha,"environment":{"kind":"remote","hostId":self.machine}}});
        if self.exports.enabled() {
            lease["phoneExports"] = json!(1);
        }
        Ok(lease)
    }
}
impl Scope {
    pub fn token(&self) -> Result<String> {
        if self.end.is_cancelled() {
            return Err(Stale);
        }
        self.current
            .lock()
            .as_ref()
            .filter(|g| {
                g.deadline > Instant::now() + Duration::from_secs(200)
                    && g.expires > Timestamp::now().as_millisecond() + 200_000
            })
            .map(|g| g.token.clone())
            .ok_or(Unavailable)
    }
    pub fn denied(&self, token: &str) -> Failure {
        let current = self.current.lock();
        if current.as_ref().is_some_and(|g| g.token == token) {
            self.end.cancel();
            return Stale;
        }
        // A late refusal of a superseded grant cannot invalidate its successor.
        Unavailable
    }
    async fn manage(
        &self,
        engine: engine::Engine,
        ready: tokio::sync::oneshot::Sender<Result<()>>,
    ) {
        let mut previous: Option<String> = None;
        let mut ready = Some(ready);
        let expires = Instant::now() + Duration::from_secs(2 * 60 * 60);
        loop {
            if self.end.is_cancelled() {
                break;
            }
            // Finish a bounded exchange even if the opening request was dropped,
            // so that a late credential is also revoked.
            let issue = timeout(Duration::from_secs(30), self.issue(&engine));
            tokio::pin!(issue);
            let issued = tokio::select! {
                result = &mut issue => result,
                _ = self.end.cancelled() => match timeout(Duration::from_secs(1),&mut issue).await {
                    Ok(result) => result,
                    Err(_) => break,
                },
            };
            let Ok(Ok(grant)) = issued else {
                if let Some(ready) = ready.take() {
                    let _ = ready.send(Err(Unavailable));
                }
                break;
            };
            let next = grant.deadline - AHEAD;
            let old = self.current.lock().replace(grant);
            if let Some(ready) = ready.take() {
                let _ = ready.send(Ok(()));
            }
            if let Some(retired) = previous.take() {
                engine.cleanup(SESSIONS, Some(&retired)).await;
            }
            previous = old.map(|g| g.token);
            tokio::select! {
                _=self.end.cancelled()=>break,
                _=sleep_until(expires)=>break,
                _=sleep_until(next)=>{}
            }
        }
        self.end.cancel();
        let current = self.current.lock().take();
        let revoke = |token: String| {
            let engine = engine.clone();
            async move { engine.cleanup(SESSIONS, Some(&token)).await }
        };
        if let Some(g) = current {
            engine.jobs.spawn(revoke(g.token));
        }
        if let Some(token) = previous {
            engine.jobs.spawn(revoke(token));
        }
    }
    async fn issue(&self, engine: &engine::Engine) -> Result<Grant> {
        let now = Instant::now();
        let local = Timestamp::now().as_millisecond();
        let answer = engine
            .request(
                Request::post(SESSIONS).header("accept", "application/json"),
                Some(json!({"role":"workspace","scopeId":self.id})),
            )
            .await?;
        if answer.response.status() != 200 {
            return Err(Unavailable);
        }
        let date = answer.response.headers().get("date").map(|v| {
            rfc2822::DateTimeParser::new().parse_timestamp(v.as_bytes()).map(|d| d.as_millisecond())
        });
        let body = answer.json(4096).await?;
        let token =
            body["token"].as_str().filter(|s| validate::hex(s, 64)).ok_or(Unavailable)?.to_owned();
        let remaining = date
            .transpose()
            .ok()
            .and_then(|d| body["expiresAt"].as_i64()?.checked_sub(d.unwrap_or(local)))
            .filter(|&n| (241_001..=901_000).contains(&n));
        let Some(ms) = remaining else {
            engine.cleanup(SESSIONS, Some(&token)).await;
            return Err(Unavailable);
        };
        let deadline = now + Duration::from_millis(ms as u64 - 1000);
        if deadline <= Instant::now() + AHEAD {
            engine.cleanup(SESSIONS, Some(&token)).await;
            return Err(Unavailable);
        }
        Ok(Grant { token, deadline, expires: local + ms - 1000 })
    }
}
