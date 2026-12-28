//! The one `codex app-server` process every conversation shares.
//!
//! It starts when first needed. A [`Lease`] keeps it running; once the last
//! one is gone it stays for a short while and then leaves. If it dies, every
//! conversation is told and the next lease starts a new one.

use crate::{
    account::Account,
    install::{self, Install},
    link::{Link, Pipes},
};
use base::{Error, Life, Result};
use harness::Later;
use parking_lot::Mutex;
use proc::{Environments, Spec, StderrTail};
use std::{ops::Deref, sync::Arc, time::Duration};

/// Long enough to look through a few conversations without starting it again.
/// Starting takes about 200 ms; idling costs about 60 MB.
pub const IDLE: Duration = Duration::from_secs(120);

/// Where the process comes from. Tests script their own.
pub trait Transport: Send + Sync + 'static {
    fn open(&self, life: Life) -> Later<'_, Result<Pipes>>;
    /// Whether the user installed another version since the last `open`.
    fn replaced(&self) -> Later<'_, bool>;
}

#[derive(Clone)]
pub struct Server(Arc<Shared>);

struct Shared {
    life: Life,
    transport: Box<dyn Transport>,
    account: Arc<Account>,
    idle: Duration,
    /// Held while starting, so that concurrent callers share one start.
    link: tokio::sync::Mutex<Option<Arc<Link>>>,
}

/// Keeps the process running, and gives access to it.
pub struct Lease(Arc<Link>);
impl Lease {
    fn new(link: &Arc<Link>) -> Self {
        link.users.send_modify(|users| *users += 1);
        Self(link.clone())
    }
}
impl Clone for Lease {
    fn clone(&self) -> Self {
        Self::new(&self.0)
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        self.0.users.send_modify(|users| *users -= 1);
    }
}
impl Deref for Lease {
    type Target = Arc<Link>;
    fn deref(&self) -> &Arc<Link> {
        &self.0
    }
}

impl Server {
    pub fn new(
        life: Life,
        transport: Box<dyn Transport>,
        account: Arc<Account>,
        idle: Duration,
    ) -> Self {
        let link = tokio::sync::Mutex::default();
        Self(Arc::new(Shared { life, transport, account, idle, link }))
    }

    /// The running process, or a new one.
    pub async fn lease(&self) -> Result<Lease> {
        let shared = &self.0;
        let mut slot = shared.link.lock().await;
        if let Some(link) = slot.as_ref().filter(|link| !link.is_down()) {
            let idle = *link.users.borrow() == 0;
            if !idle || !shared.transport.replaced().await {
                return Ok(Lease::new(link));
            }
            link.stop().await;
        }
        *slot = None;
        let pipes = shared.transport.open(shared.life.clone()).await?;
        let link = Link::open(&shared.life, pipes, shared.account.clone()).await?;
        *slot = Some(link.clone());
        let lease = Lease::new(&link);
        drop(slot);
        shared.life.spawn(self.clone().stop_when_idle(link));
        Ok(lease)
    }

    /// The process if it runs already. For work not worth starting it for.
    pub async fn running(&self) -> Option<Lease> {
        let slot = self.0.link.lock().await;
        slot.as_ref().filter(|link| !link.is_down()).map(Lease::new)
    }

    /// End the process now if nobody else uses it.
    pub async fn retire(&self, lease: Lease) {
        let mut slot = self.0.link.lock().await;
        let link = lease.0.clone();
        drop(lease);
        if *link.users.borrow() == 0 {
            *slot = None;
            link.stop().await;
        }
    }

    async fn stop_when_idle(self, link: Arc<Link>) {
        let mut users = link.users.subscribe();
        loop {
            tokio::select! {
                () = link.gone() => return,
                _ = users.wait_for(|users| *users == 0) => {}
            }
            tokio::select! {
                () = link.gone() => return,
                _ = users.wait_for(|users| *users > 0) => continue,
                () = tokio::time::sleep(self.0.idle) => {}
            }
            // Leases are only given out under this lock.
            let mut slot = self.0.link.lock().await;
            if *link.users.borrow() == 0 {
                if slot.as_ref().is_some_and(|current| Arc::ptr_eq(current, &link)) {
                    *slot = None;
                }
                drop(slot);
                link.stop().await;
                return;
            }
        }
    }

    pub async fn shutdown(&self) {
        let link = self.0.link.lock().await.take();
        if let Some(link) = link {
            link.stop().await;
        }
    }
}

/// The CLI the user installed.
pub struct Installed {
    environments: Environments,
    started: Mutex<Option<Install>>,
}
impl Installed {
    pub fn new(environments: Environments) -> Self {
        Self { environments, started: Mutex::default() }
    }
}
impl Transport for Installed {
    fn open(&self, life: Life) -> Later<'_, Result<Pipes>> {
        Box::pin(async move {
            let environment = self.environments.login().await;
            let install = install::locate(&environment).await?;
            // Threads name their own directory. This one only has to exist.
            let cwd = environment.home().unwrap_or_else(std::env::temp_dir);
            let mut child =
                Spec::new(&install.program, cwd, environment).arg("app-server").spawn()?;
            let missing = || Error::internal("Codex started without its pipes.");
            let reader = Box::new(child.stdout.take().ok_or_else(missing)?);
            let writer = Box::new(child.stdin.take().ok_or_else(missing)?);
            let stderr = StderrTail::default();
            life.spawn(stderr.drain(child.stderr.take().ok_or_else(missing)?));
            *self.started.lock() = Some(install);
            Ok(Pipes { reader, writer, process: Some(child), stderr })
        })
    }

    fn replaced(&self) -> Later<'_, bool> {
        Box::pin(async move {
            let environment = self.environments.login().await;
            let now = install::locate(&environment).await.ok();
            now.is_some() && now != *self.started.lock()
        })
    }
}
