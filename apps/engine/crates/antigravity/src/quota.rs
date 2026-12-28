//! What is known about the account's allowance.
//!
//! Antigravity meters each model separately. Over ACP it names the account's
//! tier and says when a model has run out. It does not offer what is left
//! except as text for people, so nothing is claimed about that.

use base::Millis;
use harness::{ModelQuota, Quota};
use tokio::sync::watch;

/// Shared by all conversations, which are told when it changes.
pub struct Quotas(watch::Sender<Option<ModelQuota>>);

impl Default for Quotas {
    fn default() -> Self {
        Self(watch::Sender::new(None))
    }
}

impl Quotas {
    pub fn watch(&self) -> watch::Receiver<Option<ModelQuota>> {
        self.0.subscribe()
    }
    fn change(&self, edit: impl FnOnce(&mut ModelQuota) -> bool) {
        self.0.send_if_modified(|quota| {
            let mut next = quota.clone().unwrap_or(ModelQuota {
                tier: None,
                models: vec![],
                at: Millis::now(),
            });
            let changed = edit(&mut next);
            if changed {
                next.at = Millis::now();
                *quota = Some(next);
            }
            changed
        });
    }
    pub fn tier(&self, tier: &str) {
        if !tier.is_empty() {
            self.change(|quota| {
                let same = quota.tier.as_deref() == Some(tier);
                quota.tier = Some(tier.to_owned());
                !same
            });
        }
    }
    pub fn exhausted(&self, model: &str, label: &str, resets_at: Option<Millis>) {
        self.change(|quota| {
            quota.models.retain(|known| known.model != model);
            quota.models.push(Quota {
                model: model.to_owned(),
                label: label.to_owned(),
                remaining: Some(0.0),
                exhausted: true,
                resets_at,
            });
            true
        });
    }
    /// A finished turn proves that the model is usable.
    pub fn usable(&self, model: &str) {
        // Checked first, because this is the common case.
        let known = self.0.borrow().as_ref().is_some_and(|q| q.models.iter().any(|m| m.model == model));
        if known {
            self.change(|quota| {
                quota.models.retain(|known| known.model != model);
                true
            });
        }
    }
}

/// Whether a failure means the model has run out, and until when if it says.
pub fn exhaustion(message: &str, now: Millis) -> Option<Option<Millis>> {
    let lower = message.to_ascii_lowercase();
    let phrases = ["exhausted your quota", "exhausted your capacity", "resource_exhausted"];
    if !phrases.iter().any(|phrase| lower.contains(phrase)) {
        return None;
    }
    let after = ["reset after ", "resets after ", "reset in ", "resets in "];
    let rest = after.iter().find_map(|phrase| Some(lower.split_once(phrase)?.1));
    Some(rest.and_then(duration).map(|wait| Millis(now.0 + wait)))
}

/// `2h3m4s` or `3d 3h 59m`, in milliseconds.
fn duration(text: &str) -> Option<i64> {
    let mut total = 0i64;
    let mut number = String::new();
    for c in text.chars() {
        match c {
            '0'..='9' => number.push(c),
            'd' | 'h' | 'm' | 's' if !number.is_empty() => {
                let unit = match c {
                    'd' => 86_400,
                    'h' => 3_600,
                    'm' => 60,
                    _ => 1,
                };
                let amount: i64 = std::mem::take(&mut number).parse().ok()?;
                total = total.checked_add(amount.checked_mul(unit * 1000)?)?;
            }
            ' ' if number.is_empty() => {}
            _ => break,
        }
    }
    (total > 0).then_some(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_exhaustion_and_its_end() {
        let now = Millis(1000);
        let read = |text: &str| exhaustion(text, now);
        assert_eq!(read("The model is overloaded."), None);
        assert_eq!(read("You have exhausted your quota on this model."), Some(None));
        let until = |seconds: i64| Some(Some(Millis(1000 + seconds * 1000)));
        assert_eq!(read("Exhausted your capacity. It will reset after 2h3m4s."), until(7384));
        assert_eq!(read("exhausted your quota; resets in 3d 3h 59m."), until(273_540));
        assert_eq!(read("exhausted your quota. Resets in a while"), Some(None));
    }

    #[test]
    fn announces_only_changes() {
        let quotas = Quotas::default();
        let mut watch = quotas.watch();
        quotas.usable("m");
        assert!(!watch.has_changed().unwrap());
        quotas.tier("Pro");
        quotas.exhausted("m", "M", None);
        let seen = watch.borrow_and_update().clone().unwrap();
        assert_eq!((seen.tier.as_deref(), seen.models.len()), (Some("Pro"), 1));
        quotas.tier("Pro");
        assert!(!watch.has_changed().unwrap());
        quotas.usable("m");
        assert!(watch.borrow_and_update().as_ref().unwrap().models.is_empty());
    }
}
