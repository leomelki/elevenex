//! Agents with one server for many conversations. Sharing is safe only when
//! the server would have started with exactly the same environment.

use crate::{
    AgentPage, Catalog, Command, Conversation, Events, Fork, Harness, Info, ItemId, Later, Launch,
    ManagedAccess, OneShot, Saved, Timeline,
};
use base::{Error, Life, Result};
use proc::{Environment, Environments};
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, Weak},
    time::Duration,
};

/// An idle server alone can hold hundreds of megabytes. The usual case is one.
const KEEP: usize = 3;

pub trait SharedServers: Send + Sync + 'static {
    fn servers(&self) -> &ServerPool;

    /// Once the original server is gone, managed history must keep using
    /// the trusted login profile. Project tooling runs outside the sandbox.
    fn saved_uses_login(&self, _saved: &Saved) -> bool {
        false
    }
}

type Agent = Arc<dyn Harness>;
type Factory = dyn Fn(&Life, Environments) -> Agent + Send + Sync;
struct Slot {
    environment: Arc<Environment>,
    agent: Agent,
    users: usize,
}

pub struct ServerPool {
    program: &'static str,
    environments: Environments,
    make: Box<Factory>,
    info: Info,
    pool: Arc<Pool>,
}

struct Pool {
    /// Oldest idle first. None after shutdown.
    slots: Mutex<Option<VecDeque<Slot>>>,
    live: Mutex<HashMap<(PathBuf, String), Weak<Lease>>>,
    life: Life,
}

/// Held by each operation and, through its event sender, the entire driver.
pub(crate) struct Lease {
    pool: Arc<Pool>,
    agent: Agent,
    cwd: Option<PathBuf>,
}

impl Lease {
    pub(crate) fn bound(self: &Arc<Self>, id: &str) {
        let Some(cwd) = &self.cwd else { return };
        let mut live = self.pool.live.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        live.retain(|_, lease| lease.strong_count() > 0);
        live.insert((cwd.clone(), id.to_owned()), Arc::downgrade(self));
    }
}

impl Pool {
    fn lock(&self) -> MutexGuard<'_, Option<VecDeque<Slot>>> {
        self.slots.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn trim(&self, slots: &mut VecDeque<Slot>) {
        if slots.len() > KEEP
            && let Some(at) = slots.iter().position(|slot| slot.users == 0)
            && let Some(idle) = slots.remove(at)
        {
            self.life.spawn_graceful(async move { idle.agent.shutdown().await });
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let mut locked = self.pool.lock();
        let Some(slots) = locked.as_mut() else { return };
        let Some(at) = slots.iter().position(|slot| Arc::ptr_eq(&slot.agent, &self.agent)) else {
            return;
        };
        slots[at].users -= 1;
        if slots[at].users == 0
            && let Some(slot) = slots.remove(at)
        {
            slots.push_back(slot);
            self.pool.trim(slots);
        }
    }
}

impl ServerPool {
    /// Building the adapter only describes the installation. The first request
    /// starts the process, using an immutable snapshot for its whole lifetime.
    pub fn new(
        program: &'static str,
        environments: Environments,
        life: &Life,
        make: impl Fn(&Life, Environments) -> Agent + Send + Sync + 'static,
    ) -> Self {
        let pool = Arc::new(Pool {
            slots: Mutex::new(Some(VecDeque::new())),
            live: Mutex::default(),
            life: life.child(),
        });
        let info = make(&pool.life, environments.clone()).info().clone();
        Self { program, environments, make: Box::new(make), info, pool }
    }

    // Reads of a live conversation still belong to the server which opened
    // it, even after the next launch in that checkout would use a new one.
    async fn saved(&self, saved: &Saved, adapter: &dyn SharedServers) -> Result<Arc<Lease>> {
        let key = (saved.cwd.clone(), saved.native_id.clone());
        let current = self
            .pool
            .live
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&key)
            .and_then(Weak::upgrade);
        match current {
            Some(lease) => Ok(lease),
            None if adapter.saved_uses_login(saved) => self.get(None, false).await,
            None => self.get(Some(&saved.cwd), false).await,
        }
    }

    async fn get(&self, cwd: Option<&Path>, probe: bool) -> Result<Arc<Lease>> {
        let env = if probe {
            self.environments.program(self.program, cwd).await.0
        } else {
            self.environments.at(cwd).await
        };
        self.lease(cwd, env)
    }

    fn lease(&self, cwd: Option<&Path>, env: Arc<Environment>) -> Result<Arc<Lease>> {
        let mut locked = self.pool.lock();
        let slots = locked.as_mut().ok_or_else(|| Error::unavailable("The engine is closing."))?;
        let agent = match slots.iter_mut().find(|slot| slot.environment == env) {
            Some(slot) => {
                slot.users += 1;
                slot.agent.clone()
            }
            None => {
                let agent = (self.make)(&self.pool.life, Environments::fixed((*env).clone()));
                slots.push_back(Slot { environment: env, agent: agent.clone(), users: 1 });
                self.pool.trim(slots);
                agent
            }
        };
        Ok(Arc::new(Lease { pool: self.pool.clone(), agent, cwd: cwd.map(Path::to_owned) }))
    }
}

impl<T: SharedServers> Harness for T {
    fn info(&self) -> &Info {
        &self.servers().info
    }
    fn catalog(&self, refresh: bool) -> Later<'_, Result<Arc<Catalog>>> {
        Box::pin(async move {
            let pool = self.servers();
            if refresh {
                pool.environments.refresh().await;
            }
            pool.get(None, !refresh).await?.agent.catalog(refresh).await
        })
    }
    fn commands(&self, cwd: PathBuf) -> Later<'_, Result<Vec<Command>>> {
        Box::pin(
            async move { self.servers().get(Some(&cwd), true).await?.agent.commands(cwd).await },
        )
    }
    fn start(&self, launch: Launch, events: Events) -> Later<'_, Result<Arc<dyn Conversation>>> {
        Box::pin(async move {
            let lease = self.servers().get(Some(&launch.cwd), true).await?;
            lease.agent.start(launch, events.holding(lease.clone())).await
        })
    }
    fn start_managed(
        &self,
        launch: Launch,
        events: Events,
        access: ManagedAccess,
    ) -> Later<'_, Result<Arc<dyn Conversation>>> {
        Box::pin(async move {
            // A checkout's direnv/mise hook would run outside the sandbox
            // and could even replace the provider executable.
            let pool = self.servers();
            let (env, _) = pool.environments.program(pool.program, None).await;
            let lease = pool.lease(Some(&launch.cwd), env)?;
            lease.agent.start_managed(launch, events.holding(lease.clone()), access).await
        })
    }
    fn history(
        &self,
        saved: Saved,
        previous: Option<Arc<Timeline>>,
    ) -> Later<'_, Result<Arc<Timeline>>> {
        Box::pin(async move {
            self.servers().saved(&saved, self).await?.agent.history(saved, previous).await
        })
    }
    fn image(&self, saved: Saved, item: ItemId, index: usize) -> Later<'_, Result<Vec<u8>>> {
        Box::pin(async move {
            self.servers().saved(&saved, self).await?.agent.image(saved, item, index).await
        })
    }
    fn agent(
        &self,
        saved: Saved,
        id: Arc<str>,
        before: Option<String>,
    ) -> Later<'_, Result<AgentPage>> {
        Box::pin(async move {
            self.servers().saved(&saved, self).await?.agent.agent(saved, id, before).await
        })
    }
    fn fork(&self, fork: Fork) -> Later<'_, Result<Saved>> {
        Box::pin(
            async move { self.servers().get(Some(&fork.cwd), true).await?.agent.fork(fork).await },
        )
    }
    fn complete(&self, request: OneShot) -> Later<'_, Result<String>> {
        Box::pin(async move {
            self.servers().get(Some(&request.cwd), true).await?.agent.complete(request).await
        })
    }
    fn shutdown(&self) -> Later<'_, ()> {
        Box::pin(async {
            let pool = &self.servers().pool;
            let slots = pool.lock().take().unwrap_or_default();
            futures_util::future::join_all(slots.iter().map(|slot| slot.agent.shutdown())).await;
            pool.life.close(Duration::from_secs(35)).await;
        })
    }
}
