//! Google's Antigravity CLI, spoken to over the Agent Client Protocol.
//!
//! All conversations share one `agy acp` process. The CLI keeps a complete log
//! of every conversation, so the engine stores none of it.

mod asks;
mod connection;
mod conversation;
mod history;
mod options;
mod quota;
mod server;
mod tools;
mod transcript;

use base::{Error, Flight, Life, Result, hex_token};
use connection::{Failure, Inbox, Incoming};
use conversation::{FULL_ACCESS, Live, Opening};
use harness::{
    AgentPage, Capabilities, Catalog, Command, Conversation, Event, Events, Fork, Harness, Info,
    ItemId, Later, Launch, OneShot, Saved, Timeline,
};
use options::Options;
use parking_lot::RwLock;
use proc::Environments;
use serde_json::{Value, json};
use server::{Server, Servers};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::time::timeout;

pub(crate) const SIGN_IN: &str =
    "Antigravity is not signed in. Run agy acp --login in a terminal, then try again.";
pub(crate) const INSTALL: &str =
    "The Antigravity CLI is not installed. Install it and make sure agy is on the PATH.";
/// Announced right after a session opens.
const COMMANDS_LIMIT: Duration = Duration::from_secs(3);

pub struct Antigravity {
    info: Info,
    servers: Arc<Servers>,
    life: Life,
    live: Live,
    catalog: RwLock<Option<Arc<Catalog>>>,
    catalogs: Flight<(), Arc<Catalog>>,
}

impl Antigravity {
    pub fn new(environments: Environments, life: &Life) -> Self {
        let life = life.child();
        Self {
            info: Info {
                id: "antigravity",
                label: "Antigravity",
                can: Capabilities {
                    steer: true,
                    plan: true,
                    effort: true,
                    fast: false,
                    images: true,
                    fork: true,
                    agents: true,
                },
                permission_modes: vec!["default", "accept-edits", "auto", FULL_ACCESS],
            },
            servers: Arc::new(Servers::new(environments, life.clone())),
            life,
            live: Live::default(),
            catalog: RwLock::new(None),
            catalogs: Flight::new(),
        }
    }

    /// A session that is not a conversation. It is deleted later.
    async fn scratch(servers: &Servers, cwd: &Path, meta: Value) -> Result<Scratch> {
        let server = servers.get().await?;
        let params = json!({ "cwd": cwd, "mcpServers": [], "_meta": meta });
        let opened = server.connection.open("session/new", params).await;
        let (id, opened, inbox) = opened.map_err(|failure| refused(servers, failure))?;
        let options = observe(&server, &opened);
        Ok(Scratch { server, id, options, inbox, cwd: cwd.to_owned() })
    }

    async fn models(&self, refresh: bool) -> Result<Arc<Catalog>> {
        let known = self.catalog.read().clone();
        // Being signed out or missing is worth checking again each time.
        if let Some(known) = known.filter(|known| !refresh && known.unavailable.is_none()) {
            return Ok(known);
        }
        let servers = self.servers.clone();
        let found = self.catalogs.run((), || async move {
            let scratch = Self::scratch(&servers, &std::env::temp_dir(), Value::Null).await;
            let catalog = match scratch {
                Ok(scratch) => scratch.options.catalog(),
                Err(error) if is_state(&error) => {
                    let unavailable = Some(error.message().to_owned());
                    Catalog { unavailable, ..Catalog::default() }
                }
                Err(error) => return Err(error),
            };
            Ok(Arc::new(catalog))
        });
        let mut found = found.await?;
        let mut known = self.catalog.write();
        match &*known {
            // Keep the value readers already compare against.
            Some(same) if **same == *found => found = same.clone(),
            _ => *known = Some(found.clone()),
        }
        Ok(found)
    }

    async fn offered(&self, cwd: PathBuf) -> Result<Vec<Command>> {
        let server = self.servers.get().await?;
        let mut announced = server.commands(&cwd);
        let known = announced.borrow_and_update().clone();
        if let Some(known) = known {
            return Ok(known.as_ref().clone());
        }
        let mut scratch = Self::scratch(&self.servers, &cwd, Value::Null).await?;
        let listen = async {
            while let Some(incoming) = scratch.inbox.recv().await {
                if let Incoming::Update(update) = incoming
                    && update["sessionUpdate"] == "available_commands_update"
                {
                    let list = &update["availableCommands"];
                    scratch.server.announce(&scratch.cwd, list);
                    return;
                }
            }
        };
        let _ = timeout(COMMANDS_LIMIT, listen).await;
        let known = scratch.server.commands(&cwd).borrow().clone();
        Ok(known.map(|known| known.as_ref().clone()).unwrap_or_default())
    }

    async fn open(&self, launch: Launch, events: Events) -> Result<Arc<dyn Conversation>> {
        let mode = launch.permission_mode.unwrap_or_else(|| "default".into());
        if !self.info.permission_modes.contains(&mode.as_str()) {
            return Err(Error::invalid(format!("Antigravity has no mode {mode}.")).code("unknown-mode"));
        }
        let brain = self.servers.brain().await?;
        let server = self.servers.get().await?;
        let mut params = session(&launch.cwd);
        if let Some(mcp) = &launch.mcp {
            let bearer = format!("Bearer {}", mcp.token);
            params["mcpServers"] = json!([{
                "type": "http", "name": "elevenex", "url": mcp.url,
                "headers": [{ "name": "Authorization", "value": bearer }],
            }]);
        }
        if !launch.extra_dirs.is_empty() {
            params["additionalDirectories"] = json!(launch.extra_dirs);
        }
        if let Some(instructions) = &launch.instructions {
            params["_meta"] =
                json!({ "antigravity": { "systemPrompt": { "append": instructions } } });
        }
        let method = match &launch.saved {
            Some(saved) => {
                params["sessionId"] = saved.native_id.as_str().into();
                "session/resume"
            }
            None => "session/new",
        };
        let opened = server.connection.open(method, params).await;
        let (id, opened, inbox) = opened.map_err(|failure| {
            // A conversation it does not have is reported as unreadable.
            match failure {
                Failure::Fault(fault) if fault.message.contains("Failed to read session") => {
                    Failure::Fault(connection::Fault { code: -32002, ..fault }).into()
                }
                failure => refused(&self.servers, failure),
            }
        })?;
        let state = launch.saved.and_then(|saved| saved.state);
        events.send(Event::Bound { native_id: id.clone(), state }).await;
        let handle = conversation::start(Opening {
            options: observe(&server, &opened),
            log: history::log(&brain, &id)?,
            server,
            id,
            inbox,
            cwd: launch.cwd,
            selection: launch.selection,
            mode,
            plan: launch.plan,
            live: self.live.clone(),
            life: self.life.clone(),
            events,
        });
        Ok(Arc::new(handle.await?))
    }

    async fn copy(&self, fork: Fork) -> Result<Saved> {
        let brain = self.servers.brain().await?;
        let (plan, from) = blocking(move || {
            let plan = history::plan(&brain, &fork)?;
            Ok((plan, fork))
        })
        .await?;
        let server = self.servers.get().await?;
        let mut params = session(&from.cwd);
        let (method, inherited) = match plan {
            history::Copy::Empty => ("session/new", vec![]),
            history::Copy::At(step, inherited) => {
                if let Some(step) = step {
                    if !server.can_cut() {
                        return Err(server::outdated());
                    }
                    let message = json!({ "messageId": format!("step-{step}") });
                    params["_meta"] = json!({ "jetbrains": { "air": { "fork": message } } });
                }
                params["sessionId"] = from.from.native_id.as_str().into();
                ("session/fork", inherited)
            }
        };
        let copied = server.connection.open(method, params).await;
        let (native_id, ..) = copied.map_err(|failure| refused(&self.servers, failure))?;
        // It stays on disk. Starting it opens it again with its own tools.
        let close = json!({ "sessionId": native_id });
        server.connection.request("session/close", close).await?;
        Ok(Saved { native_id, state: history::state(inherited), cwd: from.cwd })
    }

    async fn answer(&self, request: OneShot) -> Result<String> {
        let (model, effort) = match request.model {
            Some(model) => (Some(model), None),
            None => options::small(&*self.models(false).await?),
        };
        // An empty folder of its own: no project rules, nothing to read.
        let folder = Folder::new()?;
        let instructions = "Answer the request directly and briefly. Do not use any tools.";
        let meta = json!({ "antigravity": { "systemPrompt": { "append": instructions } } });
        let mut scratch = Self::scratch(&self.servers, &folder.0, meta).await?;
        for (option, value) in [("model", model), ("effort", effort)] {
            let options = &scratch.options;
            let select = if option == "model" { &options.model } else { &options.effort };
            let Some(value) = value.filter(|value| select.current.as_ref() != Some(value)) else {
                continue;
            };
            let id = &select.id;
            let params = json!({ "sessionId": scratch.id, "configId": id, "value": value });
            let set = scratch.server.connection.request("session/set_config_option", params).await?;
            scratch.options.update(&set["configOptions"]);
        }
        let blocks = vec![json!({ "type": "text", "text": request.prompt })];
        scratch.server.connection.prompt(&scratch.id, blocks)?;
        let mut answer = String::new();
        let mut step = Value::Null;
        while let Some(incoming) = scratch.inbox.recv().await {
            match incoming {
                Incoming::Update(update) if update["sessionUpdate"] == "agent_message_chunk" => {
                    if step != update["messageId"] {
                        step = update["messageId"].clone();
                        answer.clear();
                    }
                    answer.push_str(update["content"]["text"].as_str().unwrap_or_default());
                }
                Incoming::Request { id, .. } => {
                    let cancelled = json!({ "outcome": { "outcome": "cancelled" } });
                    scratch.server.connection.respond(&id, cancelled);
                }
                Incoming::Answer { outcome, .. } => {
                    let outcome = outcome.map_err(|fault| Error::from(Failure::Fault(fault)))?;
                    let answer = answer.trim();
                    // Failures have no usage and are marked for the reader.
                    return match answer.strip_prefix('⚠') {
                        Some(failure) if outcome["usage"].is_null() => {
                            Err(Error::unavailable(failure.trim().to_owned()).code("agent-failed"))
                        }
                        _ if answer.is_empty() => {
                            Err(Error::unavailable("Antigravity gave no answer."))
                        }
                        _ => Ok(answer.to_owned()),
                    };
                }
                Incoming::Update(_) => {}
            }
        }
        Err(connection::gone())
    }
}

struct Scratch {
    server: Arc<Server>,
    id: String,
    options: Options,
    inbox: Inbox,
    cwd: PathBuf,
}
impl Drop for Scratch {
    fn drop(&mut self) {
        self.server.discard(std::mem::take(&mut self.id));
    }
}

/// A temporary folder that goes away with the work done in it.
struct Folder(PathBuf);
impl Folder {
    fn new() -> Result<Self> {
        let path = std::env::temp_dir().join(format!("elevenex-agy-{}", hex_token(8)));
        std::fs::create_dir(&path)?;
        Ok(Self(path))
    }
}
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn session(cwd: &Path) -> Value {
    json!({ "cwd": cwd, "mcpServers": [] })
}

/// Every opened session tells the account's tier as well.
fn observe(server: &Server, opened: &Value) -> Options {
    let tier = opened["_meta"]["antigravity"]["tier"]["name"].as_str();
    server.quotas.tier(tier.unwrap_or_default().trim());
    Options::read(opened)
}

fn refused(servers: &Servers, failure: Failure) -> Error {
    let error = Error::from(failure);
    if error.has_code("signed-out") {
        servers.forget();
    }
    error
}

/// Conditions the person can change, as opposed to failures.
fn is_state(error: &Error) -> bool {
    ["signed-out", "missing-program", "outdated-program"].iter().any(|code| error.has_code(code))
}

/// Reading and parsing files leaves the async threads.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    let done = tokio::task::spawn_blocking(work).await;
    done.unwrap_or_else(|error| {
        Err(Error::internal("Reading Antigravity's history failed.").source_error(error))
    })
}

impl Harness for Antigravity {
    fn info(&self) -> &Info {
        &self.info
    }

    fn catalog(&self, refresh: bool) -> Later<'_, Result<Arc<Catalog>>> {
        Box::pin(self.models(refresh))
    }

    fn commands(&self, cwd: PathBuf) -> Later<'_, Result<Vec<Command>>> {
        Box::pin(self.offered(cwd))
    }

    fn start(&self, launch: Launch, events: Events) -> Later<'_, Result<Arc<dyn Conversation>>> {
        Box::pin(self.open(launch, events))
    }

    fn history(
        &self,
        saved: Saved,
        previous: Option<Arc<Timeline>>,
    ) -> Later<'_, Result<Arc<Timeline>>> {
        Box::pin(async move {
            let brain = self.servers.brain().await?;
            blocking(move || history::read(&brain, &saved, previous)).await
        })
    }

    fn image(&self, saved: Saved, item: ItemId, index: usize) -> Later<'_, Result<Vec<u8>>> {
        Box::pin(async move {
            let brain = self.servers.brain().await?;
            blocking(move || history::image(&brain, &saved, &item, index)).await
        })
    }

    fn agent(
        &self,
        saved: Saved,
        agent_id: Arc<str>,
        before: Option<String>,
    ) -> Later<'_, Result<AgentPage>> {
        Box::pin(async move {
            let brain = self.servers.brain().await?;
            let running = self.live.lock().contains(&saved.native_id);
            let read = move || {
                history::agent(&brain, &saved, &agent_id, before.as_deref(), running)
            };
            blocking(read).await
        })
    }

    fn fork(&self, fork: Fork) -> Later<'_, Result<Saved>> {
        Box::pin(self.copy(fork))
    }

    fn complete(&self, request: OneShot) -> Later<'_, Result<String>> {
        Box::pin(async move {
            let limit = request.limit;
            let late = || Error::timeout("Antigravity did not answer in time.");
            timeout(limit, self.answer(request)).await.unwrap_or_else(|_| Err(late()))
        })
    }

    fn shutdown(&self) -> Later<'_, ()> {
        Box::pin(async {
            self.servers.forget();
            // Leaving can take five seconds, cleaning up after it twenty.
            if !self.life.close(Duration::from_secs(30)).await {
                tracing::warn!("Antigravity did not end in time");
            }
        })
    }
}
