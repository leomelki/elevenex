//! Pi, spoken to over its RPC mode.
//!
//! One process per conversation. Pi has no permission system, no plan mode,
//! no subagents and no background work, and says so in its capabilities.

mod asks;
mod catalog;
mod conversation;
mod file;
mod history;
mod process;
mod project;

use base::{Error, Flight, Life, Result, uuid};
use catalog::Probe;
use harness::{
    AgentPage, Capabilities, Catalog, Command, Conversation, Events, Fork, Harness, Info, ItemId,
    Later, Launch, OneShot, Saved, Timeline,
};
use parking_lot::RwLock;
use proc::Environments;
use process::{Session, Setup};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::sync::Semaphore;

pub struct Pi {
    info: Info,
    environments: Environments,
    life: Life,
    catalog: RwLock<Option<Arc<Catalog>>>,
    catalogs: Flight<(), Arc<Catalog>>,
    /// Held by the one Pi that may bring the model lists on disk up to date.
    refresh: Arc<Semaphore>,
    commands: Flight<PathBuf, Arc<Vec<Command>>>,
}

impl Pi {
    pub fn new(environments: Environments, life: &Life) -> Self {
        Self {
            info: Info {
                id: "pi",
                label: "Pi",
                can: Capabilities {
                    steer: true,
                    effort: true,
                    images: true,
                    fork: true,
                    ..Capabilities::default()
                },
                permission_modes: vec![],
            },
            environments,
            life: life.child(),
            catalog: RwLock::new(None),
            catalogs: Flight::new(),
            refresh: Arc::new(Semaphore::new(1)),
            commands: Flight::new(),
        }
    }

    /// `None` when Pi is not installed.
    async fn probe(environments: Environments, life: Life, cwd: Option<&Path>) -> Option<Probe> {
        let (environment, program) = environments.program("pi", cwd).await;
        Some(Probe { environment, program: program?, life })
    }
    async fn installed(&self, cwd: &Path) -> Result<Probe> {
        let probe = Self::probe(self.environments.clone(), self.life.clone(), Some(cwd)).await;
        probe.ok_or_else(|| Error::unavailable(catalog::INSTALL).code("missing-program"))
    }

    async fn models(&self, refresh: bool) -> Result<Arc<Catalog>> {
        if refresh {
            self.environments.refresh().await;
        }
        let known = self.catalog.read().clone();
        // Being signed out or missing is worth checking again each time.
        if let Some(known) = known.filter(|known| !refresh && known.unavailable.is_none()) {
            return Ok(known);
        }
        let (environments, life) = (self.environments.clone(), self.life.clone());
        let refresh = self.refresh.clone();
        let found = self.catalogs.run((), || async move {
            let catalog = match Self::probe(environments, life, None).await {
                Some(probe) => probe.catalog(refresh.try_acquire_owned().ok()).await?,
                None => {
                    Catalog { unavailable: Some(catalog::INSTALL.into()), ..Catalog::default() }
                }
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
}

/// Reading and parsing files leaves the async threads.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    let done = tokio::task::spawn_blocking(work).await;
    done.unwrap_or_else(|error| {
        Err(Error::internal("Reading Pi's history failed.").source_error(error))
    })
}

impl Harness for Pi {
    fn info(&self) -> &Info {
        &self.info
    }

    fn catalog(&self, refresh: bool) -> Later<'_, Result<Arc<Catalog>>> {
        Box::pin(self.models(refresh))
    }

    fn commands(&self, cwd: PathBuf) -> Later<'_, Result<Vec<Command>>> {
        Box::pin(async move {
            let probe = self.installed(&cwd).await?;
            let read = self
                .commands
                .run(cwd.clone(), || async move { probe.commands(&cwd).await.map(Arc::new) });
            read.await.map(|commands| commands.as_ref().clone())
        })
    }

    fn start(&self, launch: Launch, events: Events) -> Later<'_, Result<Arc<dyn Conversation>>> {
        Box::pin(async move {
            if launch.plan || launch.permission_mode.is_some() {
                let message = "Pi has neither a plan mode nor permission modes.";
                return Err(Error::invalid(message).code("unsupported"));
            }
            let Probe { environment, program, .. } = self.installed(&launch.cwd).await?;
            let session = match &launch.saved {
                Some(saved) => Session {
                    id: saved.native_id.clone(),
                    file: saved.state.is_some().then(|| history::path(saved)).transpose()?,
                },
                None => Session { id: uuid(), file: None },
            };
            let setup = Setup {
                program,
                environment,
                cwd: launch.cwd,
                mcp: launch.mcp,
                instructions: launch.instructions,
                life: self.life.clone(),
            };
            let handle = conversation::start(setup, session, launch.selection, events).await?;
            Ok(Arc::new(handle) as Arc<dyn Conversation>)
        })
    }

    fn history(
        &self,
        saved: Saved,
        previous: Option<Arc<Timeline>>,
    ) -> Later<'_, Result<Arc<Timeline>>> {
        Box::pin(blocking(move || history::read(history::path(&saved)?, previous)))
    }

    fn image(&self, saved: Saved, item: ItemId, index: usize) -> Later<'_, Result<Vec<u8>>> {
        Box::pin(blocking(move || history::image(&history::path(&saved)?, &item, index)))
    }

    fn agent(
        &self,
        _saved: Saved,
        _agent_id: Arc<str>,
        _before: Option<String>,
    ) -> Later<'_, Result<AgentPage>> {
        Box::pin(async { Err(Error::not_found("Pi has no subagents.").code("unsupported")) })
    }

    fn fork(&self, fork: Fork) -> Later<'_, Result<Saved>> {
        Box::pin(blocking(move || history::fork(&fork)))
    }

    fn complete(&self, request: OneShot) -> Later<'_, Result<String>> {
        Box::pin(async move {
            let probe = self.installed(&request.cwd).await?;
            let model = match &request.model {
                Some(model) => Some(model.clone()),
                None => catalog::small_model(&*self.models(false).await?),
            };
            probe.complete(request, model).await
        })
    }

    fn shutdown(&self) -> Later<'_, ()> {
        Box::pin(async {
            if !self.life.close(Duration::from_secs(10)).await {
                tracing::warn!("some Pi processes did not end in time");
            }
        })
    }
}
