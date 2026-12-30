//! Saved starting settings, as the contract spells them.

use harness::{Catalog, Harness};
use serde::Serialize;
use session::Presets;
use std::sync::Arc;

/// Stands for "the agent used last" where the contract wants a name. Clients
/// only hand it back when they undo.
const LAST_USED: &str = "auto";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetRef {
    id: String,
    name: String,
    provider: String,
    provider_label: String,
    model: Option<String>,
    model_label: String,
    reasoning: Option<String>,
    fast: bool,
}

/// What new conversations start with. `SessionChatPresetDefault`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetDefault {
    pub id: Option<String>,
    pub provider: String,
    pub default_ids: Vec<String>,
    pub revision: String,
}

/// Presets of installed harnesses.
pub fn list(
    presets: &Presets,
    harnesses: &[Arc<dyn Harness>],
    catalog: Option<&Catalog>,
) -> Vec<PresetRef> {
    let known = presets.presets.iter().filter_map(|preset| {
        let info = harnesses.iter().map(|harness| harness.info());
        let info = info.into_iter().find(|info| info.id == preset.harness)?;
        let model = preset.selection.model.clone();
        let named = catalog.and_then(|catalog| {
            catalog.models.iter().find(|known| Some(&known.id) == model.as_ref())
        });
        Some(PresetRef {
            id: preset.id.clone(),
            name: preset.name.clone(),
            provider: preset.harness.clone(),
            provider_label: info.label.to_owned(),
            model_label: match (named, &model) {
                (Some(named), _) if !named.label.is_empty() => named.label.clone(),
                (_, Some(model)) => model.clone(),
                _ => "Provider default".to_owned(),
            },
            model,
            reasoning: preset.selection.effort.clone(),
            fast: preset.selection.fast,
        })
    });
    known.take(24).collect()
}

pub fn defaults(presets: &Presets, revision: i64) -> PresetDefault {
    let harness = presets.harness.as_deref();
    PresetDefault {
        id: harness.and_then(|harness| presets.defaults.get(harness)).cloned(),
        provider: harness.unwrap_or(LAST_USED).to_owned(),
        default_ids: presets.defaults.values().cloned().collect(),
        revision: format!("{revision:064x}"),
    }
}

pub fn default_harness(provider: &str) -> Option<String> {
    (provider != LAST_USED).then(|| provider.to_owned())
}
