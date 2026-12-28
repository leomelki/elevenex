//! Saved starting settings. They are one document with a revision, so every
//! change is an edit of the document its author was looking at.

use super::{Action, DefaultChange, Reply, expect_harness};
use crate::{
    chat::Chat,
    state::{default_harness, defaults},
};
use base::{Error, Result, SessionId};
use harness::Selection;
use serde::{Deserialize, Serialize};
use session::{Preset, Presets, Snapshot};

/// The settings a conversation is thought to have.
#[derive(Clone, Debug, Deserialize)]
pub struct Mix {
    model: Option<String>,
    reasoning: Option<String>,
    fast: bool,
    revision: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct SavedPreset {
    id: String,
    name: String,
    provider: String,
    model: Option<String>,
    reasoning: Option<String>,
    fast: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewPreset {
    id: String,
    name: String,
    /// `None` takes the agent of this conversation.
    #[serde(default)]
    provider: Option<String>,
    model: Option<String>,
    reasoning: Option<String>,
    fast: bool,
    expected_provider: String,
    #[serde(default)]
    make_default: bool,
    #[serde(default)]
    expected_default_revision: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Removal {
    position: usize,
    revision: String,
}

impl From<SavedPreset> for Preset {
    fn from(saved: SavedPreset) -> Self {
        let SavedPreset { id, name, provider, model, reasoning, fast } = saved;
        let selection = Selection { model, effort: reasoning, fast };
        Self { id, name: name.trim().to_owned(), harness: provider, selection }
    }
}

impl Chat {
    pub(super) async fn preset(
        &self,
        session: SessionId,
        now: &Snapshot,
        action: Action,
    ) -> Result<Reply> {
        let sessions = &self.context().sessions;
        let saved = sessions.presets().await?;
        let (mut presets, revision) = (saved.value, saved.revision);
        let before = defaults(&presets, revision);
        // The desktop echoes the 64 hex digits we sent, in either case.
        let current = |expected: &str| {
            if before.revision.eq_ignore_ascii_case(expected) { Ok(()) } else { Err(stale()) }
        };
        let mut reply = Reply::default();
        match action {
            Action::Preset { id, expected_provider, expected_mix } => {
                expect_harness(now, &expected_provider)?;
                if let Some(mix) = expected_mix {
                    current(&mix.revision)?;
                    let expected =
                        Selection { model: mix.model, effort: mix.reasoning, fast: mix.fast };
                    if expected != now.settings.selection {
                        return Err(Error::conflict(
                            "The settings of this conversation changed. Review them and try again.",
                        )
                        .code("stale-settings"));
                    }
                }
                sessions.apply_preset(session, &id).await?;
                return Ok(reply);
            }
            Action::SavePreset(new) => {
                expect_harness(now, &new.expected_provider)?;
                let harness = new.provider.unwrap_or_else(|| now.harness.to_string());
                let preset = Preset {
                    id: new.id.clone(),
                    name: new.name.trim().to_owned(),
                    harness: harness.clone(),
                    selection: Selection {
                        model: new.model,
                        effort: new.reasoning,
                        fast: new.fast,
                    },
                };
                if new.make_default {
                    current(new.expected_default_revision.as_deref().unwrap_or_default())?;
                }
                match presets.get(&new.id) {
                    // The reply to an earlier call was lost.
                    Some(known) if *known == preset => {}
                    Some(_) => {
                        return Err(
                            Error::conflict("This preset exists already.").code("invalid-presets")
                        );
                    }
                    None => {
                        presets.presets.insert(0, preset);
                        if new.make_default {
                            make_default(&mut presets, &harness, &new.id);
                        }
                        let saved = sessions.save_presets(presets, revision).await?;
                        reply.default_change = new.make_default.then(|| DefaultChange {
                            before,
                            after: defaults(&saved.value, saved.revision),
                        });
                    }
                }
                sessions.apply_preset(session, &new.id).await?;
                return Ok(reply);
            }
            Action::PresetDefault { id, expected_provider, expected_revision } => {
                expect_harness(now, &expected_provider)?;
                current(&expected_revision)?;
                let harness = presets.get(&id).ok_or_else(gone)?.harness.clone();
                make_default(&mut presets, &harness, &id);
                let saved = sessions.save_presets(presets, revision).await?;
                let after = defaults(&saved.value, saved.revision);
                reply.default_change = Some(DefaultChange { before, after });
                sessions.apply_preset(session, &id).await?;
                return Ok(reply);
            }
            Action::PresetDefaultRestore { provider, default_ids, expected_revision } => {
                current(&expected_revision)?;
                set_defaults(&mut presets, &provider, &default_ids)?;
            }
            Action::PresetReorder { ids, expected_revision } => {
                current(&expected_revision)?;
                reorder(&mut presets, &ids, |harness| self.context().harness(harness).is_ok())?;
            }
            Action::PresetDelete { id, expected_revision } => {
                current(&expected_revision)?;
                let position = presets.presets.iter().position(|preset| preset.id == id);
                let position = position.ok_or_else(gone)?;
                presets.presets.remove(position);
                presets.defaults.retain(|_, default| *default != id);
                let saved = sessions.save_presets(presets, revision).await?;
                let revision = format!("{:064x}", saved.revision);
                reply.preset_removal = Some(Removal { position, revision });
                return Ok(reply);
            }
            Action::PresetRestore {
                preset,
                position,
                default_provider,
                default_ids,
                expected_revision,
            } => {
                current(&expected_revision)?;
                if position > presets.presets.len() {
                    return Err(Error::invalid("This preset cannot be put back there."));
                }
                presets.presets.insert(position, preset.into());
                set_defaults(&mut presets, &default_provider, &default_ids)?;
            }
            Action::PresetUpdate { preset, expected_revision } => {
                current(&expected_revision)?;
                let preset = Preset::from(preset);
                let known = presets.presets.iter_mut().find(|known| known.id == preset.id);
                let known = known.ok_or_else(gone)?;
                let (old, new) = (known.harness.clone(), preset.harness.clone());
                let id = preset.id.clone();
                *known = preset;
                if old != new && presets.defaults.get(&old) == Some(&id) {
                    // A default belongs to one agent. It moves along only if new
                    // conversations started with it.
                    presets.defaults.remove(&old);
                    if presets.harness.as_ref() == Some(&old) {
                        make_default(&mut presets, &new, &id);
                    }
                }
            }
            _ => return Err(Error::invalid("Unsupported conversation action.")),
        }
        sessions.save_presets(presets, revision).await?;
        Ok(reply)
    }
}

/// New conversations start with this preset.
fn make_default(presets: &mut Presets, harness: &str, id: &str) {
    presets.defaults.insert(harness.to_owned(), id.to_owned());
    presets.harness = Some(harness.to_owned());
}

fn set_defaults(presets: &mut Presets, provider: &str, ids: &[String]) -> Result<()> {
    presets.harness = default_harness(provider);
    presets.defaults.clear();
    for id in ids {
        let harness = presets.get(id).ok_or_else(gone)?.harness.clone();
        presets.defaults.insert(harness, id.clone());
    }
    Ok(())
}

/// `ids` names every preset that is shown. Those of agents that are not
/// installed are not, and keep their place.
fn reorder(presets: &mut Presets, ids: &[String], is_shown: impl Fn(&str) -> bool) -> Result<()> {
    let shown = |preset: &Preset| is_shown(&preset.harness);
    let mut wanted = Vec::with_capacity(ids.len());
    for (at, id) in ids.iter().enumerate() {
        let preset = presets.get(id).filter(|preset| shown(preset) && !ids[..at].contains(id));
        wanted.push(preset.ok_or_else(stale)?.clone());
    }
    let places: Vec<_> = presets.presets.iter_mut().filter(|preset| shown(preset)).collect();
    if places.len() != wanted.len() {
        return Err(stale());
    }
    places.into_iter().zip(wanted).for_each(|(place, preset)| *place = preset);
    Ok(())
}

fn gone() -> Error {
    Error::not_found("This preset no longer exists.").code("no-preset")
}
fn stale() -> Error {
    Error::conflict("The saved presets changed. Review them and try again.").code("stale-settings")
}
