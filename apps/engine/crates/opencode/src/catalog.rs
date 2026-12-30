//! From the server's list of models to the choices a person has.

use crate::model::Models;
use harness::{Catalog, Model};
use rustc_hash::FxHashMap;
use std::cmp::Reverse;

const NOTHING_CONNECTED: &str =
    "No model provider is connected. Run `opencode auth login` in a terminal, then try again.";

pub struct Entry {
    /// Its efforts may be in any order.
    pub model: Model,
    pub family: String,
    /// Sorts by age, whatever the format.
    pub released: String,
    pub context: f64,
}

#[derive(Default)]
pub struct Builder(Vec<Entry>);

impl Builder {
    pub fn add(&mut self, mut entry: Entry) {
        if let Some(efforts) = &mut entry.model.efforts {
            efforts.sort_by_key(|effort| rank(effort));
        }
        self.0.push(entry);
    }

    /// `default` and `small` are what the person configured.
    pub fn finish(self, default: Option<String>, small: Option<String>) -> Models {
        let entries = self.0;
        let known = |id: &String| entries.iter().any(|entry| entry.model.id == *id);
        let default = default.filter(known);
        let small = small.filter(known).or_else(|| smallest(&entries, default.as_deref()));
        #[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss, reason = "saturates")]
        let limits: FxHashMap<_, _> =
            entries.iter().map(|entry| (entry.model.id.clone(), entry.context as u64)).collect();
        let catalog = Catalog {
            unavailable: entries.is_empty().then(|| NOTHING_CONNECTED.to_owned()),
            models: entries.into_iter().map(|entry| entry.model).collect(),
            default_model: default,
            default_effort: None,
        };
        Models { catalog, limits, small }
    }
}

/// Lowest first. Providers invent names; unknown ones keep their order last.
fn rank(effort: &str) -> usize {
    const KNOWN: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    KNOWN.iter().position(|known| *known == effort).unwrap_or(KNOWN.len())
}

/// The newest model of a cheap family, from the provider in use.
fn smallest(entries: &[Entry], default: Option<&str>) -> Option<String> {
    let provider = default.or(entries.first().map(|entry| entry.model.id.as_str()))?;
    let provider = provider.split_once('/')?.0;
    let own = |entry: &&Entry| {
        entry.model.id.split_once('/').is_some_and(|(candidate, _)| candidate == provider)
    };
    // The first three are what OpenCode itself uses for titles.
    ["gemini-flash", "gpt-nano", "claude-haiku", "nano", "haiku", "flash", "mini"]
        .iter()
        .find_map(|family| {
            let of_family = |entry: &&Entry| entry.family.contains(family);
            entries.iter().filter(own).filter(of_family).min_by_key(|e| Reverse(e.released.clone()))
        })
        .map(|entry| entry.model.id.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, family: &str, released: &str) -> Entry {
        let efforts = Some(["max", "odd", "low", "none"].map(str::to_owned).to_vec());
        let model = Model { id: id.into(), efforts, ..Model::default() };
        Entry { model, family: family.into(), released: released.into(), context: 1000.0 }
    }

    #[test]
    fn picks_a_small_model_from_the_provider_in_use() {
        let build = |default: Option<&str>, small: Option<&str>| {
            let mut found = Builder::default();
            found.add(entry("a/big", "gpt", "2026-05-01"));
            found.add(entry("a/nano-old", "gpt-nano", "2025-01-01"));
            found.add(entry("a/nano", "gpt-nano", "2026-01-01"));
            found.add(entry("b/haiku", "claude-haiku", "2026-01-01"));
            found.finish(default.map(str::to_owned), small.map(str::to_owned))
        };
        let models = build(Some("b/haiku"), None);
        assert_eq!(models.small.as_deref(), Some("b/haiku"));
        assert_eq!(
            models.catalog.models[0].efforts.as_ref().unwrap(),
            &["none", "low", "max", "odd"]
        );
        assert_eq!(build(None, None).small.as_deref(), Some("a/nano"));
        assert_eq!(build(None, Some("a/big")).small.as_deref(), Some("a/big"));
        assert_eq!(build(Some("gone/x"), None).catalog.default_model, None);
        assert!(Builder::default().finish(None, None).catalog.unavailable.is_some());
    }
}
