//! What Codex tells every client about the account: how much of the plan is
//! left, and when models or skills may have changed.

use crate::link::Link;
use base::Millis;
use harness::{PlanUsage, QuotaStatus, UsageWindow};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::BTreeMap,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};
use tokio::sync::watch;

/// Codex pushes usage while a turn runs. A read is only for what happened
/// elsewhere, so it is not repeated more often than this.
const FRESH: Duration = Duration::from_secs(60);

#[derive(Default)]
pub struct Account {
    plan: watch::Sender<Option<PlanUsage>>,
    limits: Mutex<Limits>,
    models: AtomicU64,
    skills: AtomicU64,
}
#[derive(Default)]
struct Limits {
    /// By metered limit. `codex` is the ordinary one.
    buckets: BTreeMap<String, Bucket>,
    asked: Option<Instant>,
}

/// One rolling limit as Codex reports it, complete or in part.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Bucket {
    limit_id: Option<String>,
    limit_name: Option<String>,
    primary: Option<Window>,
    secondary: Option<Window>,
    plan_type: Option<String>,
    rate_limit_reached_type: Option<String>,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Window {
    used_percent: f64,
    window_duration_mins: Option<u64>,
    /// Seconds.
    resets_at: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    rate_limits: Bucket,
    rate_limits_by_limit_id: Option<BTreeMap<String, Bucket>>,
}

impl Account {
    pub fn plan(&self) -> watch::Receiver<Option<PlanUsage>> {
        self.plan.subscribe()
    }
    /// Changes when a cached model list is no longer good.
    pub fn models(&self) -> u64 {
        self.models.load(Ordering::Acquire)
    }
    pub fn skills(&self) -> u64 {
        self.skills.load(Ordering::Acquire)
    }

    pub fn notified(&self, method: &str, params: &[u8]) {
        match method {
            "account/rateLimits/updated" => match serde_json::from_slice::<Snapshot>(params) {
                Ok(update) => self.observe(|limits| limits.merge(update.rate_limits)),
                Err(error) => tracing::warn!(%error, "unreadable Codex usage"),
            },
            "account/updated" => {
                #[derive(Deserialize)]
                struct Update {
                    reason: Option<String>,
                }
                // With a reason it is news about the account already in use.
                let update = serde_json::from_slice::<Update>(params);
                if update.is_ok_and(|update| update.reason.is_none()) {
                    *self.limits.lock() = Limits::default();
                    self.plan.send_replace(None);
                    self.models.fetch_add(1, Ordering::AcqRel);
                }
            }
            "skills/changed" => {
                self.skills.fetch_add(1, Ordering::AcqRel);
            }
            "warning" | "configWarning" | "guardianWarning" | "deprecationNotice" => {
                tracing::debug!(method, params = %String::from_utf8_lossy(params), "Codex");
            }
            _ => {}
        }
    }

    /// Ask for current usage, unless that happened moments ago. Accounts
    /// without a plan have none, which is not a failure.
    pub async fn refresh(&self, link: &Link) {
        {
            let mut limits = self.limits.lock();
            if limits.asked.is_some_and(|asked| asked.elapsed() < FRESH) {
                return;
            }
            limits.asked = Some(Instant::now());
        }
        let params = json!({ "excludeResetCreditDetails": true });
        match link.call::<Snapshot>("account/rateLimits/read", params).await {
            Ok(snapshot) => self.observe(|limits| {
                limits.buckets.clear();
                for bucket in snapshot.rate_limits_by_limit_id.into_iter().flatten() {
                    limits.merge(bucket.1);
                }
                limits.merge(snapshot.rate_limits);
            }),
            Err(error) => tracing::debug!(?error, "no Codex plan usage"),
        }
    }

    fn observe(&self, change: impl FnOnce(&mut Limits)) {
        let usage = {
            let mut limits = self.limits.lock();
            change(&mut limits);
            limits.usage()
        };
        self.plan.send_replace(usage);
    }
}

impl Limits {
    /// Updates are sparse: what they leave out has not changed. Being out of
    /// quota is the exception, because the end of it is only seen by absence.
    fn merge(&mut self, update: Bucket) {
        let id = update.limit_id.clone().unwrap_or_else(|| "codex".to_owned());
        let known = self.buckets.entry(id).or_default();
        *known = Bucket {
            limit_id: update.limit_id.or(known.limit_id.take()),
            limit_name: update.limit_name.or(known.limit_name.take()),
            primary: update.primary.or(known.primary.take()),
            secondary: update.secondary.or(known.secondary.take()),
            plan_type: update.plan_type.or(known.plan_type.take()),
            rate_limit_reached_type: update.rate_limit_reached_type,
        };
    }

    fn usage(&self) -> Option<PlanUsage> {
        let mut windows = Vec::new();
        for (id, bucket) in &self.buckets {
            let named = [("primary", &bucket.primary), ("secondary", &bucket.secondary)];
            for (name, window) in named {
                let Some(window) = window else { continue };
                let length = duration(window.window_duration_mins);
                windows.push(UsageWindow {
                    id: format!("{id}:{name}"),
                    label: match &bucket.limit_name {
                        Some(limit) => format!("{limit}, {}", length.to_lowercase()),
                        None => length,
                    },
                    remaining: (100.0 - window.used_percent).clamp(0.0, 100.0),
                    resets_at: window.resets_at.map(|at| Millis(at.saturating_mul(1000))),
                });
            }
        }
        if windows.is_empty() {
            return None;
        }
        // The ordinary limit decides. Others belong to single models.
        let main = self.buckets.get("codex").or_else(|| self.buckets.values().next())?;
        let used = [&main.primary, &main.secondary]
            .into_iter()
            .flatten()
            .map(|window| window.used_percent)
            .fold(0.0, f64::max);
        let status = if main.rate_limit_reached_type.is_some() || used >= 100.0 {
            QuotaStatus::Exhausted
        } else if used >= 90.0 {
            QuotaStatus::Warning
        } else {
            QuotaStatus::Available
        };
        Some(PlanUsage {
            plan: main.plan_type.as_deref().and_then(plan_name),
            status,
            windows,
            at: Millis::now(),
        })
    }
}

fn duration(minutes: Option<u64>) -> String {
    match minutes {
        None => "Limit".into(),
        Some(300) => "5 hours".into(),
        Some(1440) => "Daily".into(),
        Some(10_080) => "Weekly".into(),
        Some(minutes @ 40_000..=45_000) if minutes % 1440 == 0 => "Monthly".into(),
        Some(minutes) if minutes % 1440 == 0 => format!("{} days", minutes / 1440),
        Some(minutes) if minutes % 60 == 0 => format!("{} hours", minutes / 60),
        Some(minutes) => format!("{minutes} minutes"),
    }
}

fn plan_name(id: &str) -> Option<String> {
    let name = match id {
        "unknown" => return None,
        "prolite" => "Pro Lite",
        "promax" => "Pro Max",
        "sci" | "sci_plus" => "Science",
        _ if id.contains("business") => "Business",
        _ if id.starts_with("ent") => "Enterprise",
        _ if id.starts_with("edu") => "Edu",
        _ => {
            let mut letters = id.chars();
            let first = letters.next()?.to_uppercase();
            return Some(first.chain(letters).collect());
        }
    };
    Some(name.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_sparse_updates_and_notices_recovery() {
        let account = Account::default();
        let plan = account.plan();
        let send = |json: serde_json::Value| {
            account.notified("account/rateLimits/updated", json.to_string().as_bytes());
        };
        send(json!({ "rateLimits": {
            "limitId": "codex", "planType": "pro", "rateLimitReachedType": "rate_limit_reached",
            "primary": { "usedPercent": 100, "windowDurationMins": 300, "resetsAt": 5 },
            "secondary": { "usedPercent": 40, "windowDurationMins": 10080, "resetsAt": 9 },
        } }));
        assert_eq!(plan.borrow().as_ref().unwrap().status, QuotaStatus::Exhausted);
        send(json!({ "rateLimits": {
            "limitId": "codex", "primary": { "usedPercent": 2, "windowDurationMins": 300 },
        } }));
        let usage = plan.borrow().clone().unwrap();
        assert_eq!((usage.status, usage.plan.as_deref()), (QuotaStatus::Available, Some("Pro")));
        let shown: Vec<_> = usage.windows.iter().map(|w| (w.label.as_str(), w.remaining)).collect();
        assert_eq!(shown, [("5 hours", 98.0), ("Weekly", 60.0)]);

        account.notified("account/updated", br#"{"reason":"workspaceRoutingReady"}"#);
        assert!(plan.borrow().is_some(), "the same account");
        account.notified("account/updated", br#"{"reason":null}"#);
        assert!(plan.borrow().is_none(), "someone else's usage is not shown");
        assert_eq!(account.models(), 1);
    }
}
