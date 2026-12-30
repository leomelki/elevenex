//! Models and options of one harness.

use crate::text::cut;
use harness::{Capabilities, Catalog, Harness, Model, Selection};
use serde::Serialize;

const MODELS: usize = 100;
const NAME: usize = 200;
const EFFORT: usize = 100;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRef {
    id: String,
    label: String,
    /// Empty if there is nothing to choose, or nobody knows.
    reasoning_efforts: Vec<String>,
    supports_fast_mode: bool,
}

/// `SessionChatCatalog`: what a conversation with this harness could use.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogReply {
    provider: &'static str,
    label: String,
    models: Vec<ModelRef>,
    model: Option<String>,
    reasoning: Option<String>,
    fast: bool,
    reasoning_available: bool,
    fast_available: bool,
    error: Option<String>,
}

pub fn models(catalog: &Catalog, can: Capabilities) -> Vec<ModelRef> {
    let mut found: Vec<ModelRef> = Vec::new();
    for model in &catalog.models {
        // A shortened id would name nothing.
        let fits = !model.id.is_empty() && base::utf16_len(&model.id) <= NAME;
        if fits && found.len() < MODELS && found.iter().all(|known| known.id != model.id) {
            found.push(reference(model, can));
        }
    }
    found
}

fn reference(model: &Model, can: Capabilities) -> ModelRef {
    let mut efforts: Vec<String> = Vec::new();
    for effort in model.efforts.iter().flatten().filter(|_| can.effort) {
        let fits = !effort.is_empty() && base::utf16_len(effort) <= EFFORT;
        if fits && efforts.len() < 20 && !efforts.contains(effort) {
            efforts.push(effort.clone());
        }
    }
    let label = if model.label.is_empty() { &model.id } else { &model.label };
    ModelRef {
        id: model.id.clone(),
        label: cut(label, NAME),
        reasoning_efforts: efforts,
        supports_fast_mode: can.fast && model.fast == Some(true),
    }
}

/// `start` is what a new conversation would begin with, if a preset says so.
pub fn catalog(
    harness: &dyn Harness,
    catalog: &Catalog,
    start: Option<&Selection>,
) -> CatalogReply {
    let info = harness.info();
    let models = models(catalog, info.can);
    let named = |id: Option<&String>| models.iter().find(|model| Some(&model.id) == id);
    let model = named(start.and_then(|start| start.model.as_ref()))
        .or_else(|| named(catalog.default_model.as_ref()))
        .or_else(|| models.first());
    let efforts = model.map(|model| model.reasoning_efforts.as_slice()).unwrap_or_default();
    let wanted = [start.and_then(|start| start.effort.as_ref()), catalog.default_effort.as_ref()];
    let offered = wanted.into_iter().flatten().find(|effort| efforts.contains(effort));
    let quick = model.is_some_and(|model| model.supports_fast_mode);
    CatalogReply {
        provider: info.id,
        label: cut(info.label, NAME),
        model: model.map(|model| model.id.clone()),
        reasoning: offered.or(efforts.first()).cloned(),
        fast: quick && start.is_some_and(|start| start.fast),
        reasoning_available: info.can.effort,
        fast_available: info.can.fast,
        error: catalog.unavailable.as_deref().filter(|_| models.is_empty()).map(|e| cut(e, 1000)),
        models,
    }
}
