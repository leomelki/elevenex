//! Presets, defaults and what was used last.

use crate::earlier::{HARNESSES, Settings};
use base::{clip, uuid};
use harness::Selection;
use serde_json::{Value, json};
use session::{Preferences, Preset, Presets};
use store::{Outcome, Setting, Transaction};

const MOST: usize = 24;

/// What a conversation without choices of its own used.
pub struct Defaults {
    presets: Presets,
    used: Option<(String, Selection)>,
}

fn word(value: &Value) -> Option<String> {
    value.as_str().filter(|text| !text.is_empty()).map(str::to_owned)
}

fn chosen(of: &Value) -> Option<(String, Selection)> {
    let harness = word(&of["provider"]).filter(|name| HARNESSES.contains(&&**name))?;
    let selection = Selection {
        model: word(&of["model"]),
        effort: word(&of["reasoningEffort"]),
        fast: of["fastMode"] == true,
    };
    Some((harness, selection))
}

impl Defaults {
    pub fn read(settings: &Settings) -> Self {
        let mut presets = Presets::default();
        for of in settings.presets.as_array().into_iter().flatten().take(MOST) {
            let Some((harness, selection)) = chosen(of) else { continue };
            let id = word(&of["id"]).filter(|id| id.len() <= 64).unwrap_or_else(uuid);
            let id = add(&mut presets, id, &of["name"], &harness, selection);
            if of["isDefault"] == true {
                presets.defaults.entry(harness).or_insert(id);
            }
        }
        // Before there were presets each agent had a default model and effort.
        for harness in HARNESSES {
            let selection = Selection {
                model: word(&settings.models[harness]),
                effort: word(&settings.efforts[harness]),
                fast: false,
            };
            if selection == Selection::default()
                || presets.defaults.contains_key(harness)
                || presets.presets.len() == MOST
            {
                continue;
            }
            let same = presets
                .presets
                .iter()
                .find(|preset| preset.harness == harness && preset.selection == selection);
            let id = match same {
                Some(same) => same.id.clone(),
                None => {
                    let name = Value::from(format!("{harness} default"));
                    add(&mut presets, uuid(), &name, harness, selection)
                }
            };
            presets.defaults.insert(harness.to_owned(), id);
        }
        // Without a default of its own it only stood for the one used last.
        let harness = settings.harness.clone().filter(|name| presets.defaults.contains_key(name));
        presets.harness = harness;
        Self { presets, used: chosen(&settings.used) }
    }

    pub fn of(&self, harness: &str) -> Selection {
        let preset = self.presets.defaults.get(harness).and_then(|id| self.presets.get(id));
        let used = self.used.as_ref().filter(|(name, _)| name == harness);
        let preset = preset.map(|preset| preset.selection.clone());
        preset.or_else(|| used.map(|(_, selection)| selection.clone())).unwrap_or_default()
    }

    /// Returns how many presets there are.
    pub fn insert(&self, db: &Transaction<'_>, settings: &Settings) -> Outcome<usize> {
        if self.presets != Presets::default() {
            Setting::save(db, "session.presets", &self.presets, None)?;
        }
        if let Some((harness, selection)) = &self.used {
            let settings = json!({ harness: { "selection": selection } });
            let used = json!({ "harness": harness, "settings": settings });
            Setting::save(db, "session.used", &used, None)?;
        }
        let turn_limit_hours = settings.turn_hours;
        if turn_limit_hours > 0.0 && turn_limit_hours <= 168.0 {
            Setting::save(db, "session.preferences", &Preferences { turn_limit_hours }, None)?;
        }
        Ok(self.presets.presets.len())
    }
}

/// Names are unique in any letter case, and short. Returns the id it got.
fn add(
    presets: &mut Presets,
    id: String,
    name: &Value,
    harness: &str,
    selection: Selection,
) -> String {
    let wanted = name.as_str().unwrap_or_default().trim();
    let wanted = clip(if wanted.is_empty() { harness } else { wanted }, 40).text.trim_end();
    let mut name = wanted.to_owned();
    let is_taken = |name: &str| {
        presets.presets.iter().any(|preset| preset.name.to_lowercase() == name.to_lowercase())
    };
    for number in 2.. {
        if !is_taken(&name) {
            break;
        }
        name = format!("{wanted} {number}");
    }
    let id = if presets.get(&id).is_some() { uuid() } else { id };
    let preset = Preset { id: id.clone(), name, harness: harness.to_owned(), selection };
    presets.presets.push(preset);
    id
}
