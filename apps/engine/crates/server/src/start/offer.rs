//! What a first message can be sent with. `StartOptions` in `packages/shared`.

use super::Starts;
use base::Result;
use chat::CatalogReply;
use harness::{Catalog, Harness};
use serde::Serialize;
use session::Presets;
use std::{sync::Arc, time::Duration};
use work::FoundRepository;

/// As long as a search may take.
const LONGEST: Duration = Duration::from_secs(10);
/// What an agent has said before is there at once. Nobody waits for the rest.
const AT_ONCE: Duration = Duration::from_millis(50);
const PRESETS: usize = 24;
const PROVIDERS: usize = 32;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    repositories: Vec<FoundRepository>,
    searching: bool,
    providers: Vec<Named>,
    presets: Vec<PresetRef>,
    /// May be one of an agent that is not installed, which is not listed.
    default_preset: Option<String>,
    /// Of the agent that was asked for. `null` until it has answered.
    catalog: Option<CatalogReply>,
}

#[derive(Serialize)]
struct Named {
    id: &'static str,
    label: String,
}

/// The same as in the state of a conversation.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PresetRef {
    id: String,
    name: String,
    provider: String,
    provider_label: &'static str,
    model: Option<String>,
    model_label: String,
    reasoning: Option<String>,
    fast: bool,
}

/// What an agent offers, for naming models and as the contract has it.
#[derive(Clone)]
pub(super) struct Models {
    catalog: Arc<Catalog>,
    reply: CatalogReply,
}

impl Starts {
    /// Everything that is known now, or with `wait` once the search has ended.
    /// Opening this is also what makes the rest ready.
    pub async fn offer(&self, provider: Option<String>, wait: bool) -> Result<Offer> {
        let options = &self.0.options;
        let provider = match provider {
            Some(provider) => provider,
            None => options.sessions.usual_harness().await?,
        };
        let patience = if wait { LONGEST } else { Duration::ZERO };
        let (found, presets, models) = tokio::join!(
            options.work.repositories(patience),
            options.sessions.presets(),
            self.models(provider, patience.max(AT_ONCE)),
        );
        let (found, presets) = (found?, presets?.value);
        // The next message is probably about the one used last.
        if let Some(repo) = found.repositories.first().and_then(|last| last.repo_id) {
            let work = options.work.clone();
            options.life.spawn(async move { drop(work.warm_repository(repo).await) });
        }
        let providers = options.harnesses.iter().map(|harness| harness.info()).take(PROVIDERS);
        let default = presets.harness.as_ref().and_then(|harness| presets.defaults.get(harness));
        Ok(Offer {
            repositories: found.repositories,
            searching: found.searching,
            providers: providers
                .map(|info| Named { id: info.id, label: info.label.to_owned() })
                .collect(),
            default_preset: default.cloned(),
            presets: listed(&presets, &options.harnesses, models.as_ref()),
            catalog: models.map(|models| models.reply),
        })
    }

    /// Asked once for everybody, and to the end even if nobody waits that long:
    /// the agent's answer is kept for the next one.
    async fn models(&self, provider: String, patience: Duration) -> Option<Models> {
        let starts = self.clone();
        let asked = self.0.options.life.spawn(async move {
            let asker = starts.clone();
            let name = provider.clone();
            let ask = move || async move {
                let options = &asker.0.options;
                let harness = options.harnesses.iter().find(|one| one.info().id == name);
                let harness = harness.ok_or_else(|| {
                    base::Error::not_found("This agent is not available.").code("no-harness")
                })?;
                let catalog = harness.catalog(false).await?;
                Ok(Models { catalog, reply: options.chat.catalog(&name, false).await? })
            };
            starts.0.catalogs.run(provider, ask).await
        });
        match tokio::time::timeout(patience, asked).await.ok()?.ok()?? {
            Ok(models) => Some(models),
            Err(error) => {
                tracing::info!(?error, "an agent did not say what it offers");
                None
            }
        }
    }
}

/// Presets of installed agents, in the order of the person.
fn listed(
    presets: &Presets,
    harnesses: &[Arc<dyn Harness>],
    models: Option<&Models>,
) -> Vec<PresetRef> {
    let known = presets.presets.iter().filter_map(|preset| {
        let harness = harnesses.iter().find(|harness| harness.info().id == preset.harness)?;
        let model = preset.selection.model.clone();
        let named = models.and_then(|models| {
            let mut known = models.catalog.models.iter();
            known.find(|known| Some(&known.id) == model.as_ref() && !known.label.is_empty())
        });
        Some(PresetRef {
            id: preset.id.clone(),
            name: preset.name.clone(),
            provider: preset.harness.clone(),
            provider_label: harness.info().label,
            model_label: named
                .map(|named| named.label.clone())
                .or_else(|| model.clone())
                .unwrap_or_else(|| "Provider default".to_owned()),
            model,
            reasoning: preset.selection.effort.clone(),
            fast: preset.selection.fast,
        })
    });
    known.take(PRESETS).collect()
}
