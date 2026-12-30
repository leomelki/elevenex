//! The choices a session offers: model, effort and mode.

use crate::connection::text;
use harness::{Catalog, Model};
use serde_json::Value;

/// Lowest first. Antigravity lists them in no particular order.
const EFFORTS: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Select {
    /// What `session/set_config_option` calls it.
    pub id: String,
    pub current: Option<String>,
    /// Value and label.
    pub values: Vec<(String, String)>,
}

impl Select {
    pub fn offers(&self, value: &str) -> bool {
        self.values.iter().any(|(id, _)| id == value)
    }
    pub fn label(&self, value: &str) -> Option<&str> {
        self.values.iter().find(|(id, _)| id == value).map(|(_, label)| label.as_str())
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Options {
    pub model: Select,
    pub effort: Select,
    pub mode: Select,
    /// Every model with every effort, such as `gemini-4-neon-high`. The only
    /// place that tells which efforts a model has before it is chosen.
    variants: Vec<String>,
}

impl Options {
    /// From the answer that opened a session.
    pub fn read(opened: &Value) -> Self {
        let mut options = Self::default();
        let models = opened["models"]["availableModels"].as_array().into_iter().flatten();
        options.variants = models.map(|model| text(&model["modelId"])).collect();
        options.update(&opened["configOptions"]);
        options
    }

    /// A new list replaces the choices it contains.
    pub fn update(&mut self, list: &Value) {
        for option in list.as_array().into_iter().flatten() {
            let place = match option["category"].as_str().or_else(|| option["id"].as_str()) {
                Some("model") => &mut self.model,
                Some("thought_level") => &mut self.effort,
                Some("mode") => &mut self.mode,
                _ => continue,
            };
            // Choices can come in groups.
            let choices = option["options"].as_array().into_iter().flatten();
            let choices = choices.flat_map(|choice| match choice["options"].as_array() {
                Some(group) => group.iter().collect::<Vec<_>>(),
                None => vec![choice],
            });
            let named = |choice: &Value| {
                let value = text(&choice["value"]);
                (value.clone(), choice["name"].as_str().map_or(value, str::to_owned))
            };
            *place = Select {
                id: text(&option["id"]),
                current: option["currentValue"].as_str().map(str::to_owned),
                values: choices.map(named).collect(),
            };
        }
    }

    fn efforts(&self, model: &str) -> Option<Vec<String>> {
        let has = |effort: &&&str| {
            self.variants.iter().any(|variant| {
                variant.strip_prefix(model).and_then(|rest| rest.strip_prefix('-')) == Some(**effort)
            })
        };
        let efforts: Vec<_> = EFFORTS.iter().filter(has).map(|e| (*e).to_owned()).collect();
        // Nothing listed means we do not know, unless there are no choices.
        (!efforts.is_empty() || self.effort.values.is_empty()).then_some(efforts)
    }

    pub fn catalog(&self) -> Catalog {
        let model = |(id, label): &(String, String)| Model {
            id: id.clone(),
            label: label.clone(),
            efforts: self.efforts(id),
            fast: Some(false),
            resolved: None,
        };
        let models: Vec<_> = self.model.values.iter().map(model).collect();
        Catalog {
            unavailable: models.is_empty().then(|| "Antigravity offers no models.".to_owned()),
            models,
            default_model: self.model.current.clone(),
            default_effort: self.effort.current.clone(),
        }
    }
}

/// A quick model for small jobs, and the least effort it has.
pub fn small(catalog: &Catalog) -> (Option<String>, Option<String>) {
    let default = catalog.default_model.as_deref();
    let light = catalog.models.iter().find(|model| model.id.contains("flash"));
    let model = light.or_else(|| catalog.models.iter().find(|m| Some(m.id.as_str()) == default));
    let effort = model.and_then(|model| model.efforts.as_ref()?.first().cloned());
    (model.map(|model| model.id.clone()), effort)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_the_choices_and_each_models_efforts() {
        let choices = |values: &[&str]| -> Value {
            values.iter().map(|value| json!({ "value": value, "name": value })).collect()
        };
        let option = |id: &str, current: &str, values: &[&str]| {
            json!({ "id": id, "category": id, "type": "select", "currentValue": current,
                    "options": choices(values) })
        };
        let variants = ["neon-high", "neon-low", "neon-xhigh", "neon-lite-max"];
        let opened = json!({
            "models": { "availableModels":
                variants.iter().map(|id| json!({ "modelId": id })).collect::<Vec<_>>() },
            "configOptions": [
                option("model", "neon", &["neon", "neon-lite", "odd"]),
                option("thought_level", "high", &["low", "high"]),
                option("mode", "default", &["default", "plan"]),
            ],
        });
        let mut options = Options::read(&opened);
        let catalog = options.catalog();
        let efforts: Vec<_> = catalog.models.iter().map(|model| model.efforts.clone()).collect();
        let list = |values: &[&str]| Some(values.iter().map(|v| (*v).to_owned()).collect());
        assert_eq!(efforts, [list(&["low", "high", "xhigh"]), list(&["max"]), None]);
        assert_eq!(catalog.default_effort.as_deref(), Some("high"));
        assert_eq!(small(&catalog), (Some("neon".into()), Some("low".into())));
        options.update(&json!([option("mode", "plan", &["plan"])]));
        assert_eq!(options.mode.current.as_deref(), Some("plan"));
        assert!(!options.mode.offers("default") && options.model.offers("odd"));
    }
}
