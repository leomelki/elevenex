//! Which agent and which settings a conversation starts with: saved presets,
//! defaults, and what was used last.

use crate::{
    NamedBy, New, Row, Sessions,
    row::{self, NewRow},
};
use base::{Error, Result, SessionId};
use harness::{Catalog, Harness, Info, Model, Selection};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::Arc, time::Duration};

pub(crate) const PRESETS: &str = "session.presets";
pub(crate) const USED: &str = "session.used";
const PRESET_COUNT: usize = 24;
/// Asking an agent for its models may start it. Do not hold up a choice.
const CATALOG: Duration = Duration::from_secs(10);

/// Every saved preset, edited as one document. Undoing an edit is saving the
/// document from before it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Presets {
    /// In menu order.
    pub presets: Vec<Preset>,
    /// The harness new conversations use. `None` means the one used last.
    pub harness: Option<String>,
    /// The preset each harness starts with, by id.
    pub defaults: BTreeMap<String, String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Preset {
    pub id: String,
    pub name: String,
    pub harness: String,
    pub selection: Selection,
}

/// What the person last sent a prompt with.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Used {
    pub harness: Option<String>,
    pub settings: BTreeMap<String, UsedSettings>,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct UsedSettings {
    pub selection: Selection,
    pub permission_mode: Option<String>,
}

pub(crate) struct Start {
    pub harness: String,
    pub selection: Selection,
    pub permission_mode: Option<String>,
}

/// These two harnesses have native automatic review. Other harnesses choose
/// their own default, even if they offer an optional mode named "auto".
pub(crate) fn default_permission_mode(harness: &str) -> Option<String> {
    matches!(harness, "codex" | "claude").then(|| "auto".into())
}

impl Presets {
    pub fn get(&self, id: &str) -> Option<&Preset> {
        self.presets.iter().find(|preset| preset.id == id)
    }

    /// Whether the person set or used an agent that is installed.
    pub(crate) fn is_chosen(&self, used: &Used, known: &[&str]) -> bool {
        [&self.harness, &used.harness].into_iter().flatten().any(|id| known.contains(&&**id))
    }

    /// Explicit defaults win over what was used last, and that over the first of `known`.
    pub(crate) fn start(&self, used: &Used, harness: Option<&str>, known: &[&str]) -> Start {
        let usable = |name: &&str| known.contains(name);
        let harness = harness
            .or(self.harness.as_deref().filter(usable))
            .or(used.harness.as_deref().filter(usable))
            .or(known.first().copied())
            .unwrap_or_default();
        let last = used.settings.get(harness).cloned().unwrap_or_default();
        let preset = self.defaults.get(harness).and_then(|id| self.get(id));
        Start {
            harness: harness.to_owned(),
            selection: preset.map_or(last.selection, |preset| preset.selection.clone()),
            permission_mode: last.permission_mode.or_else(|| default_permission_mode(harness)),
        }
    }

    /// Refuse a document that could not be shown or applied. `known` are the
    /// installed harnesses; presets of others are kept, not added.
    pub(crate) fn check(&self, before: &Self, known: &[&str]) -> Result<()> {
        let invalid = |message: &'static str| Err(Error::invalid(message).code("invalid-presets"));
        if self.presets.len() > PRESET_COUNT {
            return invalid("You can save up to 24 presets. Remove one you no longer use first.");
        }
        for (at, preset) in self.presets.iter().enumerate() {
            let name = preset.name.trim();
            if name.is_empty() || name.chars().count() > 48 || name != preset.name {
                return invalid("Give the preset a name of at most 48 characters.");
            }
            if preset.id.is_empty() || preset.id.len() > 64 {
                return invalid("Invalid preset.");
            }
            let same = |other: &Preset| {
                other.id == preset.id || other.name.to_lowercase() == preset.name.to_lowercase()
            };
            if self.presets[..at].iter().any(same) {
                return invalid("A preset with this name already exists.");
            }
            if !known.contains(&&*preset.harness) && before.get(&preset.id) != Some(preset) {
                return invalid("This agent is not available.");
            }
        }
        for (harness, id) in &self.defaults {
            if self.get(id).is_none_or(|preset| preset.harness != *harness) {
                return invalid("A default has to be a saved preset of that agent.");
            }
        }
        if self.harness.as_deref().is_some_and(|name| !known.contains(&name))
            && self.harness != before.harness
        {
            return invalid("This agent is not available.");
        }
        Ok(())
    }
}

impl Sessions {
    /// Create a conversation whose task has no place to work in yet, so that a
    /// person sees it at once. The settings are only checked as far as that
    /// takes no agent; [`Sessions::check_choice`] does the rest in time.
    pub async fn create_ahead(&self, new: New, permission_mode: Option<String>) -> Result<Row> {
        let hub = &self.0;
        let start = hub.start_with(new.harness.as_deref()).await?;
        let selection = new.selection.unwrap_or(start.selection);
        self.check_ahead(&start.harness, &selection, permission_mode.as_deref())?;
        let row = NewRow {
            task: new.task,
            named_by: if new.name.is_some() { NamedBy::Person } else { NamedBy::Auto },
            name: new.name,
            harness: start.harness,
            selection,
            permission_mode: permission_mode.or(start.permission_mode),
            plan: false,
            near: new.parent,
            delegated_by: None,
        };
        let id = hub.store.write(move |db| row::insert(db, &row)).await?;
        hub.listed(new.task, [id]);
        self.row(id).await
    }

    /// Whether an agent could be set like this at all, as far as is known without
    /// asking it.
    pub fn check_ahead(
        &self,
        harness: &str,
        selection: &Selection,
        permission_mode: Option<&str>,
    ) -> Result<()> {
        let info = self.0.harness(harness)?.info();
        let known = permission_mode.is_none_or(|mode| info.permission_modes.contains(&mode));
        if known && is_possible(info, selection) { Ok(()) } else { Err(unsupported(info)) }
    }

    /// Whether the agent offers what this conversation is set to, which can
    /// take as long as asking it.
    pub async fn check_choice(&self, id: SessionId) -> Result<()> {
        let row = self.row(id).await?;
        check(self.0.harness(&row.harness)?, &row.selection).await
    }

    /// The agent of new conversations, if nobody chooses another one.
    pub async fn usual_harness(&self) -> Result<String> {
        Ok(self.0.start_with(None).await?.harness)
    }
}

fn is_possible(info: &Info, selection: &Selection) -> bool {
    (selection.effort.is_none() || info.can.effort) && (!selection.fast || info.can.fast)
}

/// Check a selection against what the agent offers. Only a clear contradiction
/// is refused: the agent is the authority, and its list may be unavailable.
pub(crate) async fn check(harness: &Arc<dyn Harness>, selection: &Selection) -> Result<()> {
    if !is_possible(harness.info(), selection) {
        return Err(unsupported(harness.info()));
    }
    let Some(mut catalog) = catalog(harness, false).await else { return Ok(()) };
    if selection.model.is_some() && model(&catalog, selection).is_none() {
        // It may be new. Ask the agent itself before refusing.
        let Some(fresh) = self::catalog(harness, true).await else { return Ok(()) };
        catalog = fresh;
        if model(&catalog, selection).is_none() {
            return Err(Error::invalid("This model is not available.").code("unknown-model"));
        }
    }
    match model(&catalog, selection) {
        Some(model) if !fits_effort(model, selection) => {
            Err(Error::invalid("This model does not offer that effort.").code("unknown-effort"))
        }
        Some(model) if !fits_fast(model, selection) => {
            Err(Error::invalid("This model has no fast mode.").code("unknown-fast"))
        }
        _ => Ok(()),
    }
}

/// Drop what a newly chosen model cannot do.
pub(crate) async fn fit(harness: &Arc<dyn Harness>, mut selection: Selection) -> Selection {
    if let Some(catalog) = catalog(harness, false).await
        && let Some(model) = model(&catalog, &selection)
    {
        if !fits_effort(model, &selection) {
            selection.effort = None;
        }
        selection.fast &= fits_fast(model, &selection);
    }
    selection
}

/// `None` when nothing is known about its models.
async fn catalog(harness: &Arc<dyn Harness>, refresh: bool) -> Option<Arc<Catalog>> {
    let read = tokio::time::timeout(CATALOG, harness.catalog(refresh)).await;
    read.ok()?.ok().filter(|catalog| !catalog.models.is_empty())
}

fn model<'a>(catalog: &'a Catalog, selection: &Selection) -> Option<&'a Model> {
    let id = selection.model.as_ref().or(catalog.default_model.as_ref())?;
    catalog.models.iter().find(|model| model.id == *id || model.resolved.as_ref() == Some(id))
}
fn fits_effort(model: &Model, selection: &Selection) -> bool {
    match (&selection.effort, &model.efforts) {
        (Some(effort), Some(offered)) => offered.contains(effort),
        _ => true,
    }
}
fn fits_fast(model: &Model, selection: &Selection) -> bool {
    !selection.fast || model.fast != Some(false)
}

pub(crate) fn unsupported(info: &Info) -> Error {
    Error::invalid(format!("{} does not support this setting.", info.label)).code("unsupported")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn preset(id: &str, harness: &str, model: &str) -> Preset {
        let selection = Selection { model: Some(model.into()), ..Selection::default() };
        Preset { id: id.into(), name: id.to_uppercase(), harness: harness.into(), selection }
    }

    #[test]
    fn an_explicit_default_wins_over_the_last_choice() {
        let mut presets = Presets {
            presets: vec![preset("a", "claude", "opus"), preset("b", "codex", "gpt")],
            ..Presets::default()
        };
        let used = Used {
            harness: Some("codex".into()),
            settings: BTreeMap::from([(
                "codex".into(),
                UsedSettings {
                    selection: Selection { model: Some("mini".into()), ..Selection::default() },
                    permission_mode: Some("auto".into()),
                },
            )]),
        };
        let known = ["claude", "codex"];
        let start = |presets: &Presets, harness| {
            let start = presets.start(&used, harness, &known);
            (start.harness, start.selection.model)
        };
        assert_eq!(start(&presets, None), ("codex".into(), Some("mini".into())));
        assert_eq!(start(&presets, Some("claude")), ("claude".into(), None));
        presets.defaults.insert("codex".into(), "b".into());
        presets.harness = Some("claude".into());
        assert_eq!(start(&presets, None), ("claude".into(), None));
        assert_eq!(start(&presets, Some("codex")), ("codex".into(), Some("gpt".into())));
        presets.harness = Some("uninstalled".into());
        assert_eq!(start(&presets, None).0, "codex");
        assert_eq!(Presets::default().start(&Used::default(), None, &known).harness, "claude");
    }

    #[test]
    fn a_document_that_contradicts_itself_is_refused() {
        let known = ["claude"];
        let old = Presets { presets: vec![preset("x", "gone", "m")], ..Presets::default() };
        let good = Presets {
            presets: vec![preset("a", "claude", "opus"), preset("x", "gone", "m")],
            harness: Some("claude".into()),
            defaults: BTreeMap::from([("claude".into(), "a".into())]),
        };
        good.check(&old, &known).unwrap();
        type Edit = fn(&mut Presets);
        let edits: [Edit; 6] = [
            |p| p.presets[1].selection.fast = true,
            |p| p.presets.push(preset("A", "claude", "opus")),
            |p| p.presets[0].name = " a".into(),
            |p| p.defaults = BTreeMap::from([("claude".into(), "x".into())]),
            |p| p.harness = Some("gone".into()),
            |p| p.presets.extend((0..24).map(|n| preset(&format!("p{n}"), "claude", "opus"))),
        ];
        for edit in edits {
            let mut bad = good.clone();
            edit(&mut bad);
            assert!(bad.check(&old, &known).unwrap_err().has_code("invalid-presets"), "{bad:?}");
        }
    }
}
