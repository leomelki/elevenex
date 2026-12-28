//! How full the context is and what is left of the subscription. Everything
//! here comes from what Claude Code already knows; nothing asks a model.

use crate::record;
use base::Millis;
use harness::{ContextUsage, Json, PlanUsage, QuotaStatus, UsageWindow};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

/// Plan limits come over the network and change slowly.
const PLAN_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Default)]
pub struct Meter {
    limit: Option<u64>,
    context: Option<ContextUsage>,
    plan: Option<PlanUsage>,
    plan_asked: Option<Instant>,
}

impl Meter {
    pub fn context_request() -> Value {
        // The other form counts tokens with requests to the API.
        json!({ "subtype": "get_context_usage", "detail": "summary" })
    }
    pub fn plan_request() -> Value {
        // The rest of the answer would read every recent transcript.
        json!({ "subtype": "get_usage", "skip_behaviors": true })
    }
    /// Whether to ask again after a turn. Nothing is ever asked on a timer.
    pub fn plan_is_old(&mut self) -> bool {
        let old = self.plan_asked.is_none_or(|at| at.elapsed() >= PLAN_INTERVAL);
        if old {
            self.plan_asked = Some(Instant::now());
        }
        old
    }

    pub fn context_answer(&mut self, answer: &Json) -> Option<ContextUsage> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Answer {
            total_tokens: u64,
            max_tokens: u64,
        }
        let answer = answer.read::<Answer>().filter(|answer| answer.max_tokens > 0)?;
        self.limit = Some(answer.max_tokens);
        self.set_context(answer.total_tokens)
    }
    /// The counts that came with a reply in the running turn.
    pub fn replied(&mut self, usage: &record::Usage) -> Option<ContextUsage> {
        let input = usage.input_tokens?;
        let cached = [usage.cache_creation_input_tokens, usage.cache_read_input_tokens];
        let output = usage.output_tokens.unwrap_or(0);
        self.set_context(cached.into_iter().flatten().sum::<u64>() + input + output)
    }
    fn set_context(&mut self, tokens: u64) -> Option<ContextUsage> {
        let usage = ContextUsage { tokens, limit: self.limit? };
        (self.context.replace(usage) != Some(usage)).then_some(usage)
    }

    pub fn plan_answer(&mut self, answer: &Json) -> Option<PlanUsage> {
        let plan = plan(answer)?;
        self.plan = Some(plan.clone());
        Some(plan)
    }

    /// News about one limit, sent when it matters.
    pub fn limited(&mut self, info: &Json) -> Option<PlanUsage> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Info {
            status: String,
            resets_at: Option<i64>,
            rate_limit_type: Option<String>,
            /// 0 to 1, unlike in the full answer.
            utilization: Option<f64>,
        }
        let info = info.read::<Info>()?;
        let rejected = info.status == "rejected";
        let used = info.utilization.or(rejected.then_some(1.0))?;
        let id = info.rate_limit_type.unwrap_or_else(|| "plan".into());
        let window = UsageWindow {
            label: label(&id).to_owned(),
            id,
            remaining: remaining(used * 100.0),
            resets_at: info.resets_at.map(|seconds| Millis(seconds.saturating_mul(1000))),
        };
        let mut plan = self.plan.take().unwrap_or_else(|| PlanUsage {
            plan: None,
            status: QuotaStatus::Available,
            windows: vec![],
            at: Millis::now(),
        });
        match plan.windows.iter_mut().find(|known| known.id == window.id) {
            Some(known) => *known = window,
            None => plan.windows.push(window),
        }
        plan.status = match (rejected, status(&plan.windows)) {
            (true, _) => QuotaStatus::Exhausted,
            (false, QuotaStatus::Available) if info.status == "allowed_warning" => {
                QuotaStatus::Warning
            }
            (false, status) => status,
        };
        plan.at = Millis::now();
        self.plan = Some(plan.clone());
        Some(plan)
    }
}

fn plan(answer: &Json) -> Option<PlanUsage> {
    #[derive(Deserialize)]
    struct Answer {
        subscription_type: Option<String>,
        rate_limits_available: Option<bool>,
        rate_limits: Option<Value>,
    }
    #[derive(Deserialize)]
    struct Window {
        utilization: Option<f64>,
        utilization_precise: Option<f64>,
        resets_at: Option<String>,
    }
    let answer = answer.read::<Answer>().filter(|a| a.rate_limits_available == Some(true))?;
    let limits = answer.rate_limits?;
    let window = |id: String, label: String, value: &Value| {
        let window: Window = serde_json::from_value(value.clone()).ok()?;
        let used = window.utilization_precise.or(window.utilization)?;
        let resets_at = window.resets_at.as_deref().and_then(Millis::parse);
        Some(UsageWindow { id, label, remaining: remaining(used), resets_at })
    };
    const WINDOWS: [&str; 5] =
        ["five_hour", "seven_day", "seven_day_oauth_apps", "seven_day_sonnet", "seven_day_opus"];
    let mut windows: Vec<UsageWindow> = WINDOWS
        .into_iter()
        .filter_map(|id| window(id.to_owned(), label(id).to_owned(), &limits[id]))
        .collect();
    for value in limits["model_scoped"].as_array().into_iter().flatten().take(8) {
        let name = value["display_name"].as_str().unwrap_or_default().trim();
        if !name.is_empty() {
            windows.extend(window(format!("model:{name}"), format!("Weekly {name} limit"), value));
        }
    }
    if windows.is_empty() {
        return None;
    }
    let plan = answer.subscription_type.map(|name| {
        let mut letters = name.chars();
        let first = letters.next().map(|letter| letter.to_uppercase().to_string());
        first.unwrap_or_default() + letters.as_str()
    });
    Some(PlanUsage { plan, status: status(&windows), windows, at: Millis::now() })
}

fn status(windows: &[UsageWindow]) -> QuotaStatus {
    let lowest = windows.iter().map(|window| window.remaining).fold(100.0, f64::min);
    match lowest {
        left if left <= 0.0 => QuotaStatus::Exhausted,
        left if left <= 20.0 => QuotaStatus::Warning,
        _ => QuotaStatus::Available,
    }
}
fn remaining(used: f64) -> f64 {
    (100.0 - used).clamp(0.0, 100.0)
}
fn label(id: &str) -> &'static str {
    match id {
        "five_hour" => "5-hour limit",
        "seven_day" => "Weekly limit",
        "seven_day_oauth_apps" => "Weekly app limit",
        "seven_day_sonnet" => "Weekly Sonnet limit",
        "seven_day_opus" => "Weekly Opus limit",
        "overage" | "seven_day_overage_included" => "Extra usage",
        _ => "Plan limit",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn json(value: Value) -> Json {
        Json::from_value(&value)
    }

    #[test]
    fn merges_news_about_one_limit_into_the_full_answer() {
        let mut meter = Meter::default();
        let full = json(json!({
            "subscription_type": "max", "rate_limits_available": true,
            "rate_limits": {
                "five_hour": { "utilization": 26, "utilization_precise": 25.5,
                               "resets_at": "2026-01-31T09:30:00Z" },
                "seven_day": { "utilization": 31, "resets_at": null },
                "seven_day_opus": null,
                "model_scoped": [{ "display_name": "Fable", "utilization": 85, "resets_at": null }],
            },
        }));
        let plan = meter.plan_answer(&full).unwrap();
        let left: Vec<_> = plan.windows.iter().map(|w| (w.id.as_str(), w.remaining)).collect();
        assert_eq!(left, [("five_hour", 74.5), ("seven_day", 69.0), ("model:Fable", 15.0)]);
        assert_eq!((plan.plan.as_deref(), plan.status), (Some("Max"), QuotaStatus::Warning));
        assert_eq!(plan.windows[0].resets_at, Some(Millis(1_769_851_800_000)));

        let news = json(json!({ "status": "rejected", "rateLimitType": "five_hour",
                                "resetsAt": 1_769_851_900 }));
        let plan = meter.limited(&news).unwrap();
        assert_eq!((plan.windows.len(), plan.windows[0].remaining), (3, 0.0));
        assert_eq!((plan.plan.as_deref(), plan.status), (Some("Max"), QuotaStatus::Exhausted));
    }

    #[test]
    fn counts_context_only_once_the_limit_is_known() {
        let mut meter = Meter::default();
        let usage = record::Usage {
            input_tokens: Some(10),
            cache_creation_input_tokens: Some(5),
            cache_read_input_tokens: Some(1000),
            output_tokens: Some(20),
        };
        assert_eq!(meter.replied(&usage), None);
        let answer = json(json!({ "totalTokens": 900, "maxTokens": 200_000 }));
        let first = ContextUsage { tokens: 900, limit: 200_000 };
        assert_eq!(meter.context_answer(&answer), Some(first));
        assert_eq!(meter.replied(&usage), Some(ContextUsage { tokens: 1035, limit: 200_000 }));
        assert_eq!(meter.replied(&usage), None, "unchanged is not news");
    }

    #[test]
    fn asks_for_plan_limits_at_most_once_a_minute() {
        let mut meter = Meter::default();
        assert!(meter.plan_is_old());
        assert!(!meter.plan_is_old());
    }
}
