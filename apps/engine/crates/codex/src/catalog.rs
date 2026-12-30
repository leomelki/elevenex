//! What the installed Codex offers: models, skills and the user's defaults.

use crate::{account::Account, link::Link, policy::Defaults, server::Server, wire::Page};
use base::{Error, Flight, Result};
use harness::{Catalog, Command, Model};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde::Deserialize;
use serde_json::json;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

/// Codex refreshes its own list while it runs, without telling anyone.
const FRESH: Duration = Duration::from_secs(60 * 60);
const MOST_FOLDERS: usize = 64;

pub struct Catalogs {
    account: Arc<Account>,
    models: Mutex<Option<Cached<Arc<Catalog>>>>,
    reading: Flight<(), Arc<Catalog>>,
    skills: Mutex<FxHashMap<PathBuf, Cached<Arc<Vec<Skill>>>>>,
}
struct Cached<T> {
    value: T,
    /// The counter in [`Account`] it was read under.
    version: u64,
    at: Instant,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    pub name: String,
    pub path: String,
    #[serde(default)]
    description: String,
    short_description: Option<String>,
    interface: Option<SkillInterface>,
    #[serde(default)]
    enabled: bool,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SkillInterface {
    short_description: Option<String>,
}

impl Catalogs {
    pub fn new(account: Arc<Account>) -> Self {
        Self { account, models: Mutex::default(), reading: Flight::new(), skills: Mutex::default() }
    }

    pub fn account(&self) -> &Account {
        &self.account
    }

    pub async fn models(self: &Arc<Self>, server: &Server, refresh: bool) -> Result<Arc<Catalog>> {
        let version = self.account.models();
        let known = {
            let models = self.models.lock();
            let current = models.as_ref().filter(|cached| cached.version == version);
            current.map(|cached| (cached.value.clone(), cached.at.elapsed() < FRESH))
        };
        if let Some((catalog, true)) = &known
            && !refresh
        {
            return Ok(catalog.clone());
        }
        let (this, server) = (self.clone(), server.clone());
        let read = self.reading.run((), move || async move {
            let catalog = Arc::new(read(&server).await?);
            // Being signed out is usually about to change.
            if catalog.unavailable.is_none() {
                *this.models.lock() =
                    Some(Cached { value: catalog.clone(), version, at: Instant::now() });
            }
            Ok(catalog)
        });
        match (read.await, known) {
            (Err(error), Some((old, _))) if !refresh => {
                tracing::warn!(?error, "showing an older list of Codex models");
                Ok(old)
            }
            (read, _) => read,
        }
    }

    pub async fn commands(&self, server: &Server, cwd: &Path) -> Result<Vec<Command>> {
        let lease = server.lease().await?;
        let skills = self.skills(&lease, cwd).await?;
        let command = |skill: &Skill| {
            let short = skill.interface.as_ref().and_then(|face| face.short_description.as_ref());
            let description = short.or(skill.short_description.as_ref());
            Command {
                name: skill.name.clone(),
                description: description.unwrap_or(&skill.description).clone(),
                argument_hint: None,
                kind: "skill",
            }
        };
        Ok(skills.iter().map(command).collect())
    }

    async fn skills(&self, link: &Link, cwd: &Path) -> Result<Arc<Vec<Skill>>> {
        #[derive(Deserialize)]
        struct Folder {
            skills: Vec<Skill>,
        }
        let version = self.account.skills();
        if let Some(cached) = self.skills.lock().get(cwd)
            && cached.version == version
            && cached.at.elapsed() < FRESH
        {
            return Ok(cached.value.clone());
        }
        let params = json!({ "cwds": [cwd] });
        let page: Page<Folder> = link.call("skills/list", params).await?;
        let mut skills: Vec<_> = page.data.into_iter().flat_map(|folder| folder.skills).collect();
        skills.retain(|skill| skill.enabled);
        let skills = Arc::new(skills);
        let mut all = self.skills.lock();
        if all.len() >= MOST_FOLDERS {
            all.clear();
        }
        let cached = Cached { value: skills.clone(), version, at: Instant::now() };
        all.insert(cwd.to_owned(), cached);
        Ok(skills)
    }

    /// The skill a prompt starts with, typed as `/name` or `$name`.
    pub async fn skill_in(&self, link: &Link, cwd: &Path, text: &str) -> Option<Skill> {
        let word = text.strip_prefix(['/', '$'])?.split(char::is_whitespace).next()?;
        let plausible = |c: char| c.is_alphanumeric() || "_.:-".contains(c);
        if word.is_empty() || word.len() > 160 || !word.chars().all(plausible) {
            return None;
        }
        match self.skills(link, cwd).await {
            Ok(skills) => skills.iter().find(|skill| skill.name == word).cloned(),
            Err(error) => {
                tracing::warn!(?error, "sending a prompt without looking for skills");
                None
            }
        }
    }
}

/// What the user configured for this directory.
pub async fn defaults(link: &Link, cwd: &Path) -> Result<Defaults> {
    #[derive(Deserialize)]
    struct Reply {
        config: Defaults,
    }
    let reply: Reply = link.call("config/read", json!({ "cwd": cwd })).await?;
    Ok(reply.config)
}

async fn read(server: &Server) -> Result<Catalog> {
    let absent =
        |message: &str| Catalog { unavailable: Some(message.to_owned()), ..Catalog::default() };
    let lease = match server.lease().await {
        Ok(lease) => lease,
        Err(error) if error.has_code("missing-program") => return Ok(absent(error.message())),
        Err(error) => return Err(error),
    };
    if signed_out(&lease).await? {
        // Codex reads its sign-in once. A new process sees the next one.
        server.retire(lease).await;
        return Ok(absent("Codex is signed out. Run “codex login” in a terminal."));
    }
    let home = std::env::temp_dir();
    let defaults = defaults(&lease, &home).await?;
    let mut listed: Vec<ListedModel> = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..10 {
        let page: Page<ListedModel> = lease.call("model/list", json!({ "cursor": cursor })).await?;
        listed.extend(page.data);
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    listed.retain(|model| !model.hidden);
    if listed.is_empty() {
        return Err(Error::unavailable("Codex has not reported its models yet. Try again."));
    }
    let usual = listed.iter().find(|model| model.is_default);
    let default_model = defaults.model.or_else(|| usual.map(|model| model.id.clone()));
    let own_effort = || {
        let own = listed.iter().find(|model| Some(&model.id) == default_model.as_ref())?;
        own.default_reasoning_effort.clone()
    };
    Ok(Catalog {
        default_effort: defaults.effort.or_else(own_effort),
        models: listed.iter().map(ListedModel::shown).collect(),
        default_model,
        unavailable: None,
    })
}

async fn signed_out(link: &Link) -> Result<bool> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Reply {
        account: Option<serde_json::Value>,
        requires_openai_auth: bool,
    }
    let reply: Reply = link.call("account/read", json!({})).await?;
    Ok(reply.account.is_none() && reply.requires_openai_auth)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListedModel {
    id: String,
    model: String,
    display_name: String,
    #[serde(default)]
    hidden: bool,
    #[serde(default)]
    is_default: bool,
    supported_reasoning_efforts: Option<Vec<Effort>>,
    default_reasoning_effort: Option<String>,
    service_tiers: Option<Vec<Tier>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Effort {
    reasoning_effort: String,
}
#[derive(Deserialize)]
struct Tier {
    name: String,
}
impl ListedModel {
    fn shown(&self) -> Model {
        let efforts = self.supported_reasoning_efforts.as_ref();
        let tiers = self.service_tiers.as_ref();
        Model {
            id: self.id.clone(),
            label: self.display_name.clone(),
            efforts: efforts
                .map(|all| all.iter().map(|one| one.reasoning_effort.clone()).collect()),
            fast: tiers.map(|all| all.iter().any(|tier| tier.name == "Fast")),
            resolved: (self.model != self.id).then(|| self.model.clone()),
        }
    }
}

/// The small model for titles and the like: the newest of the small families,
/// or else whatever is usual.
pub fn small(catalog: &Catalog) -> Option<(&str, Option<&str>)> {
    let small = |model: &&Model| ["luna", "mini", "nano"].iter().any(|one| model.id.contains(one));
    match catalog.models.iter().find(small) {
        Some(model) => {
            let least = model.efforts.as_ref().and_then(|efforts| efforts.first());
            Some((&model.id, least.map(String::as_str)))
        }
        None => Some((catalog.default_model.as_deref()?, None)),
    }
}
