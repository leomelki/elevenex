//! What conversations and questions teach us about the installation, kept so
//! that asking again rarely needs a process.

use crate::live::Shared;
use harness::{Catalog, Command, Json, Model};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde::Deserialize;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Weak},
    time::SystemTime,
};

#[derive(Default)]
pub struct Known {
    catalog: Mutex<Option<Arc<Catalog>>>,
    commands: Mutex<FxHashMap<PathBuf, Offered>>,
    /// Running conversations by their native id.
    live: Mutex<FxHashMap<String, Weak<Shared>>>,
}

struct Offered {
    commands: Arc<Vec<Command>>,
    /// The state of the places commands come from when this was read.
    sources: Vec<Option<SystemTime>>,
}

/// An answer to `initialize`.
#[derive(Deserialize)]
pub struct Greeting {
    #[serde(default)]
    models: Vec<ModelRow>,
    #[serde(default)]
    commands: Vec<CommandRow>,
    #[serde(default)]
    account: Account,
    pub claude_code_version: Option<String>,
    pub current_permission_mode: Option<String>,
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Account {
    token_source: Option<String>,
    api_key_source: Option<String>,
    api_provider: Option<String>,
    subscription_type: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelRow {
    value: String,
    display_name: Option<String>,
    resolved_model: Option<String>,
    supports_effort: Option<bool>,
    supported_effort_levels: Option<Vec<String>>,
    supports_fast_mode: Option<bool>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommandRow {
    name: String,
    #[serde(default)]
    description: String,
    argument_hint: Option<String>,
    builtin: Option<bool>,
}

/// The settings a conversation without choices of its own would use.
#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Defaults {
    effective: Effective,
    pub applied: Applied,
}
#[derive(Default, Deserialize)]
#[serde(default)]
struct Effective {
    model: Option<String>,
}
#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Applied {
    pub effort: Option<String>,
}

impl Defaults {
    /// The person's own default, by the name it has in the catalog.
    pub fn model(&self) -> Option<String> {
        self.effective.model.clone()
    }
}

impl Greeting {
    pub fn read(answer: &Json) -> Option<Self> {
        answer.read()
    }
    pub fn is_signed_out(&self) -> bool {
        let account = &self.account;
        let none =
            |source: &Option<String>| source.as_deref().is_none_or(|source| source == "none");
        // Cloud providers sign in elsewhere.
        account.api_provider.as_deref() == Some("firstParty")
            && account.token_source.as_deref() == Some("none")
            && none(&account.api_key_source)
    }
    /// Paid by use, so there is no plan to run out of.
    pub fn is_metered(&self) -> bool {
        self.account.subscription_type.is_none()
    }
    pub fn models(&self) -> Vec<Model> {
        let rows = self.models.iter();
        rows.map(|row| Model {
            id: row.value.clone(),
            label: row.display_name.clone().unwrap_or_else(|| row.value.clone()),
            efforts: match (row.supports_effort, &row.supported_effort_levels) {
                (Some(false), _) => Some(vec![]),
                (_, Some(levels)) => Some(levels.clone()),
                // A model without effort levels leaves both out.
                (None, None) => Some(vec![]),
                (Some(true), None) => None,
            },
            fast: Some(row.supports_fast_mode == Some(true)),
            resolved: row.resolved_model.clone().filter(|resolved| *resolved != row.value),
        })
        .collect()
    }
    fn commands(self) -> Vec<Command> {
        commands(self.commands)
    }
}

fn commands(rows: Vec<CommandRow>) -> Vec<Command> {
    rows.into_iter()
        .map(|row| Command {
            name: row.name,
            description: base::clip(&row.description, 2000).text.to_owned(),
            argument_hint: row.argument_hint.filter(|hint| !hint.is_empty()),
            // Claude Code no longer tells commands and skills apart.
            kind: if row.builtin == Some(true) { "builtin" } else { "skill" },
        })
        .collect()
}

impl Known {
    pub fn catalog(&self) -> Option<Arc<Catalog>> {
        self.catalog.lock().clone()
    }
    pub fn set_catalog(&self, catalog: Catalog) -> Arc<Catalog> {
        let catalog = Arc::new(catalog);
        *self.catalog.lock() = Some(catalog.clone());
        catalog
    }
    /// A conversation says which models it has. Returns the catalog if that
    /// is not what was known.
    pub fn learn_models(&self, models: Vec<Model>) -> Option<Arc<Catalog>> {
        let known = self.catalog();
        if models.is_empty() || known.as_ref().is_some_and(|known| known.models == models) {
            return None;
        }
        match known.as_deref().cloned() {
            Some(known) => Some(self.set_catalog(Catalog { models, unavailable: None, ..known })),
            // Without the defaults it is not a whole catalog, so asking for one
            // later should still find out.
            None => Some(Arc::new(Catalog { models, ..Catalog::default() })),
        }
    }

    /// Commands known for this directory, unless their sources changed since.
    /// Blocking.
    pub fn commands(&self, cwd: &Path, config: &Path) -> Option<Arc<Vec<Command>>> {
        let sources = sources(cwd, config);
        let commands = self.commands.lock();
        let known = commands.get(cwd).filter(|known| known.sources == sources)?;
        Some(known.commands.clone())
    }
    /// Blocking.
    pub fn learn_commands(
        &self,
        cwd: &Path,
        config: &Path,
        greeting: Greeting,
    ) -> Arc<Vec<Command>> {
        let commands = Arc::new(greeting.commands());
        let offered = Offered { commands: commands.clone(), sources: sources(cwd, config) };
        let mut known = self.commands.lock();
        // A machine has many checkouts over time, but few in use.
        if known.len() >= 64 {
            known.clear();
        }
        known.insert(cwd.to_owned(), offered);
        commands
    }

    pub fn running(&self, native_id: &str) -> Option<Arc<Shared>> {
        self.live.lock().get(native_id)?.upgrade()
    }
    pub fn started(&self, native_id: &str, conversation: &Arc<Shared>) {
        let mut live = self.live.lock();
        live.retain(|_, known| known.strong_count() > 0);
        live.insert(native_id.to_owned(), Arc::downgrade(conversation));
    }
}

/// When the places commands and skills come from last changed. Adding or
/// removing one touches its folder.
fn sources(cwd: &Path, config: &Path) -> Vec<Option<SystemTime>> {
    const PLACES: [&str; 4] = ["commands", "skills", "settings.json", "settings.local.json"];
    let projects = cwd.ancestors().take(16).map(|folder| folder.join(".claude"));
    let mut places: Vec<PathBuf> = projects
        .chain([config.to_owned()])
        .flat_map(|folder| PLACES.map(|place| folder.join(place)))
        .collect();
    places.push(config.join("plugins/installed_plugins.json"));
    let changed = |path: &PathBuf| path.metadata().and_then(|metadata| metadata.modified()).ok();
    places.iter().map(changed).collect()
}
