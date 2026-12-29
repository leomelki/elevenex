//! OpenAI Codex, through `codex app-server`.
//!
//! One process serves every conversation. [`server`] owns it, [`link`] speaks
//! its protocol, [`live`] and [`stream`] are one open conversation, and
//! [`history`] reads saved ones. See each for the constraints it works around.

mod account;
mod asks;
mod catalog;
mod crew;
mod form;
mod history;
mod inbox;
mod install;
mod link;
mod live;
mod managed;
mod memory;
mod oneshot;
mod open;
mod policy;
mod server;
mod stream;
#[cfg(test)]
mod tests;
mod translate;
mod wire;

use account::Account;
use base::{Life, Result};
use catalog::Catalogs;
use harness::{
    AgentPage, Capabilities, Catalog, Command, Conversation, Events, Fork, Harness, Info, ItemId,
    Later, Launch, ManagedAccess, OneShot, Saved, Timeline,
};
use live::{Handle, Live};
use parking_lot::Mutex;
use proc::Environments;
use rustc_hash::FxHashMap;
use server::{Installed, Server, Transport};
use std::{
    path::PathBuf,
    sync::{Arc, Weak},
    time::Duration,
};

pub struct Codex(harness::ServerPool);

impl harness::SharedServers for Codex {
    fn servers(&self) -> &harness::ServerPool {
        &self.0
    }

    fn saved_uses_login(&self, saved: &Saved) -> bool {
        memory::Memory::read(saved.state.as_ref()).managed
    }
}

impl Codex {
    pub fn new(life: &Life, environments: Environments) -> Self {
        Self(harness::ServerPool::new("codex", environments, life, |life, environment| {
            Arc::new(Runtime::over(life, Box::new(Installed::new(environment)), server::IDLE))
        }))
    }
}

struct Runtime {
    info: Info,
    life: Life,
    server: Server,
    catalogs: Arc<Catalogs>,
    /// Open conversations by thread, for what their saved history lacks.
    open: Mutex<FxHashMap<String, Weak<Live>>>,
}

impl Runtime {
    fn over(life: &Life, transport: Box<dyn Transport>, idle: Duration) -> Self {
        let account = Arc::new(Account::default());
        let can = Capabilities {
            steer: true,
            plan: true,
            effort: true,
            fast: true,
            images: true,
            fork: true,
            agents: true,
        };
        Self {
            info: Info {
                id: "codex",
                label: "Codex",
                can,
                permission_modes: policy::MODES.to_vec(),
            },
            life: life.clone(),
            server: Server::new(life.clone(), transport, account.clone(), idle),
            catalogs: Arc::new(Catalogs::new(account)),
            open: Mutex::default(),
        }
    }

    fn live(&self, thread: &str) -> Option<Arc<Live>> {
        let live = self.open.lock().get(thread)?.upgrade()?;
        (!live.ended.is_cancelled()).then_some(live)
    }

    async fn launch(
        &self,
        launch: Launch,
        events: Events,
        access: Option<ManagedAccess>,
    ) -> Result<Arc<dyn Conversation>> {
        let live =
            open::start(&self.server, &self.life, &self.catalogs, launch, events, access).await?;
        let mut open = self.open.lock();
        open.retain(|_, live| live.strong_count() > 0);
        open.insert(live.thread.clone(), Arc::downgrade(&live));
        Ok(Arc::new(Handle::new(live)))
    }
}

impl Harness for Runtime {
    fn info(&self) -> &Info {
        &self.info
    }

    fn catalog(&self, refresh: bool) -> Later<'_, Result<Arc<Catalog>>> {
        Box::pin(self.catalogs.models(&self.server, refresh))
    }

    fn commands(&self, cwd: PathBuf) -> Later<'_, Result<Vec<Command>>> {
        Box::pin(async move { self.catalogs.commands(&self.server, &cwd).await })
    }

    fn start(&self, launch: Launch, events: Events) -> Later<'_, Result<Arc<dyn Conversation>>> {
        Box::pin(self.launch(launch, events, None))
    }

    fn start_managed(
        &self,
        launch: Launch,
        events: Events,
        access: ManagedAccess,
    ) -> Later<'_, Result<Arc<dyn Conversation>>> {
        Box::pin(self.launch(launch, events, Some(access)))
    }

    fn history(
        &self,
        saved: Saved,
        previous: Option<Arc<Timeline>>,
    ) -> Later<'_, Result<Arc<Timeline>>> {
        let live = self.live(&saved.native_id);
        Box::pin(history::read(&self.server, live, saved, previous))
    }

    fn image(&self, saved: Saved, item: ItemId, index: usize) -> Later<'_, Result<Vec<u8>>> {
        Box::pin(async move { history::image(&self.server, &saved.native_id, &item, index).await })
    }

    fn agent(
        &self,
        saved: Saved,
        agent_id: Arc<str>,
        before: Option<String>,
    ) -> Later<'_, Result<AgentPage>> {
        let live = self.live(&saved.native_id);
        Box::pin(async move {
            history::agent(&self.server, live, &saved.native_id, &agent_id, before).await
        })
    }

    fn fork(&self, fork: Fork) -> Later<'_, Result<Saved>> {
        Box::pin(open::fork(&self.server, fork))
    }

    fn complete(&self, request: OneShot) -> Later<'_, Result<String>> {
        Box::pin(async move {
            let catalog = self.catalogs.models(&self.server, false).await?;
            oneshot::complete(&self.server, &self.life, &catalog, request).await
        })
    }

    fn shutdown(&self) -> Later<'_, ()> {
        Box::pin(self.server.shutdown())
    }
}
