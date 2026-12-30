//! Looking up a few fields of a tool's input or output without building a tree
//! of the rest, which may be a whole file.

use rustc_hash::FxHashMap;
use serde_json::value::RawValue;

#[derive(Default)]
pub struct Fields<'a>(FxHashMap<String, &'a RawValue>);

impl<'a> Fields<'a> {
    /// Empty for anything but an object.
    pub fn of(json: &'a str) -> Self {
        Self(serde_json::from_str(json).unwrap_or_default())
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn has(&self, key: &str) -> bool {
        self.0.contains_key(key)
    }
    /// The first of these that is a string with something in it.
    pub fn text(&self, keys: &[&str]) -> Option<String> {
        keys.iter().filter_map(|key| self.0.get(*key)).find_map(|raw| string(raw))
    }
    pub fn number(&self, keys: &[&str]) -> Option<i64> {
        let mut raws = keys.iter().filter_map(|key| self.0.get(*key));
        raws.find_map(|raw| raw.get().parse().ok())
    }
    pub fn is_true(&self, key: &str) -> bool {
        self.0.get(key).is_some_and(|raw| raw.get() == "true")
    }
    pub fn list(&self, keys: &[&str]) -> Vec<&'a RawValue> {
        let mut raws = keys.iter().filter_map(|key| self.0.get(*key));
        raws.find_map(|raw| serde_json::from_str(raw.get()).ok()).unwrap_or_default()
    }
    /// The strings in the first of these lists that exists.
    pub fn texts(&self, keys: &[&str]) -> Vec<String> {
        self.list(keys).into_iter().filter_map(string).collect()
    }
    pub fn object(&self, key: &str) -> Fields<'a> {
        self.0.get(key).map(|raw| Fields::of(raw.get())).unwrap_or_default()
    }
    pub fn entries(&self) -> impl Iterator<Item = (&str, &'a RawValue)> {
        self.0.iter().map(|(key, raw)| (key.as_str(), *raw))
    }
}

pub fn string(raw: &RawValue) -> Option<String> {
    if !raw.get().starts_with('"') {
        return None;
    }
    serde_json::from_str(raw.get()).ok().filter(|text: &String| !text.is_empty())
}
