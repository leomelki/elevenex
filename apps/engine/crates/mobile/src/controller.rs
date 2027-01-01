use crate::{
    events::Events,
    protocol::{Command, Event, Problem, VAULT_LIMIT},
    watch::Watch,
    workspace::{LOST, Machine},
};
use base::Result;
use connect::{Device, Login, LoginIssue, REVOKED, Relay, Viewer};
use futures_util::future::BoxFuture;
use std::{cell::OnceCell, future::pending, path::PathBuf, sync::Arc, time::Duration};
use tokio::{
    sync::{mpsc::Receiver, watch},
    time::{Instant, sleep_until, timeout},
};
use tokio_util::task::TaskTracker;

const CHECK: &str = "Check the current device and comparison code.";
const OFFLINE: &str = "Connect is offline. Refresh to try again.";
const SAVE_TIMEOUT: Duration = Duration::from_secs(30);

pub struct Controller {
    pub relay: Arc<Relay>,
    pub profile: PathBuf,
    pub events: Arc<Events>,
    pub commands: Receiver<Command>,
    pub store_id: u64,
    pub retiring: TaskTracker,
}

enum End {
    Close,
    Logout,
    Revoked,
    Vault,
}

impl Controller {
    pub async fn run(mut self, restored: Option<Viewer>) {
        self.retiring.close();
        let mut next = restored;
        let mut error = None;
        loop {
            let (viewer, fresh) = match next.take() {
                Some(viewer) => (viewer, false),
                None => {
                    self.events.emit(Event::signed_out(error.take()));
                    let Some(viewer) = self.login().await else { break };
                    (viewer, true)
                }
            };
            let viewer = Arc::new(viewer);
            let dir = self.profile.join(format!("phone-{}", viewer.session().identity.id()));
            let end = {
                let mut account = Account::new(&mut self, viewer.clone(), dir.clone());
                account.run(fresh).await
            };
            viewer.disconnect();
            if matches!(end, End::Close) {
                break;
            }
            // The serial native consumer finishes an already delivered write
            // before this erase. Discard any undelivered secret or launch.
            self.events.forget_account();
            let id = self.store(None);
            let relay = self.relay.clone();
            let retiring = self.retiring.clone();
            let stop = self.events.stop.clone();
            let remove = async {
                if matches!(end, End::Revoked) {
                    return true;
                }
                tokio::select! {
                    _ = stop.cancelled() => false,
                    removed = timeout(Duration::from_secs(5), viewer.logout(&relay)) => removed.is_ok_and(|r| r.is_ok()),
                }
            };
            let clean = async {
                retiring.wait().await;
                match tokio::fs::remove_dir_all(&dir).await {
                    Ok(()) => true,
                    Err(e) => e.kind() == std::io::ErrorKind::NotFound,
                }
            };
            let (removed, cleaned, cleared) = tokio::join!(remove, clean, self.erased(id));
            if !cleared || !cleaned || matches!(end, End::Vault) {
                self.events.emit(Event::login_failed(LoginIssue::Storage));
                break;
            }
            if !removed {
                error = Some("Signed out here. Check removal from another device.");
            } else if matches!(end, End::Revoked) {
                error = Some("This phone has been removed from Connect.");
            }
        }
        self.retiring.wait().await;
    }

    fn store(&mut self, value: Option<String>) -> u64 {
        self.store_id += 1;
        self.events.emit(Event::Store { id: self.store_id, value });
        self.store_id
    }

    async fn erased(&mut self, id: u64) -> bool {
        let until = Instant::now() + SAVE_TIMEOUT;
        loop {
            tokio::select! {
                _ = self.events.stop.cancelled() => return false,
                _ = sleep_until(until) => return false,
                cmd = self.commands.recv() => match cmd {
                    Some(Command::Stored{id:ack,ok}) if ack==id => return ok,
                    Some(command) => self.reject(command),
                    None => return false,
                },
            }
        }
    }

    fn reject(&self, command: Command) {
        if let Command::Open { id, .. } = command {
            self.events.emit(Event::Closed { id, error: Some(LOST) });
        }
    }

    async fn login(&mut self) -> Option<Viewer> {
        let mut failure = None;
        loop {
            let command = tokio::select! {
                _ = self.events.stop.cancelled() => return None,
                cmd = self.commands.recv() => cmd?,
            };
            let Command::SignIn { provider, name, wait_for_browser } = command else {
                match command {
                    Command::Refresh {} => self
                        .events
                        .emit(failure.map_or_else(|| Event::signed_out(None), Event::login_failed)),
                    Command::SignOut {} => {
                        failure = None;
                        self.events.emit(Event::signed_out(None))
                    }
                    other => self.reject(other),
                }
                continue;
            };
            failure = None;
            let (visibility, receiver) = watch::channel(false);
            let current = OnceCell::new();
            let attempt = async {
                let challenge = Login::begin_viewer(
                    &self.relay,
                    &provider,
                    &name,
                    wait_for_browser.then_some(receiver),
                )
                .await?;
                let code = current.get_or_init(|| challenge.code());
                self.events.emit(Event::signing_in(code.clone()));
                self.events.emit(Event::Browser { url: challenge.url().to_owned() });
                challenge.claim_viewer(&self.relay).await
            };
            tokio::pin!(attempt);
            loop {
                tokio::select! {
                    biased;
                    _ = self.events.stop.cancelled() => return None,
                    cmd = self.commands.recv() => match cmd? {
                        Command::SignOut {} => {
                            self.events.emit(Event::signed_out(None));
                            break;
                        }
                        Command::LoginVisible {code,visible} if wait_for_browser && current.get() == Some(&code) => {
                            visibility.send_replace(visible);
                        }
                        other => self.reject(other),
                    },
                    result = &mut attempt => match result {
                        Ok(viewer) => {
                            self.events.forget_account();
                            return Some(viewer);
                        }
                        Err(issue) => {
                            failure = Some(issue);
                            self.events.emit(Event::login_failed(issue));
                            break;
                        }
                    }
                }
            }
        }
    }
}

enum Update {
    Watching(Box<Watch>),
    Listed(Vec<Device>),
    Approved,
    Revoked,
}

struct Account<'a> {
    owner: &'a mut Controller,
    viewer: Arc<Viewer>,
    dir: PathBuf,
    devices: Vec<Device>,
    watch: Option<Box<Watch>>,
    machine: Option<Machine>,
    request: Option<BoxFuture<'static, Result<Update>>>,
    wake: Option<Instant>,
    backoff: Duration,
    saving: Option<Instant>,
}

async fn deadline(at: Option<Instant>) {
    match at {
        Some(at) => sleep_until(at).await,
        None => pending().await,
    }
}

impl<'a> Account<'a> {
    fn new(owner: &'a mut Controller, viewer: Arc<Viewer>, dir: PathBuf) -> Self {
        Self {
            owner,
            viewer,
            dir,
            devices: vec![],
            watch: None,
            machine: None,
            request: None,
            wake: Some(Instant::now()),
            backoff: Duration::from_millis(500),
            saving: None,
        }
    }

    async fn run(&mut self, fresh: bool) -> End {
        if fresh {
            if !self.save() {
                return End::Vault;
            }
        } else {
            self.publish(None);
        }
        let end = self.drive().await;
        self.close(None);
        end
    }

    async fn drive(&mut self) -> End {
        loop {
            tokio::select! {
                _ = self.owner.events.stop.cancelled() => return End::Close,
                _ = deadline(self.saving) => return End::Vault,
                command = self.owner.commands.recv() => {
                    let Some(command) = command else {return End::Close;};
                    if let Some(end) = self.command(command) { return end; }
                }
                changed = async {self.watch.as_mut()?.changed().await}, if self.watch.is_some() => {
                    if changed.is_none() {
                        self.offline();
                    } else {
                        self.wake.get_or_insert_with(||Instant::now()+Duration::from_millis(150));
                    }
                }
                _ = deadline(self.wake), if self.request.is_none() && self.saving.is_none() => self.refresh(),
                Some(reply) = async {Some(self.request.as_mut()?.await)}, if self.request.is_some() => {
                    self.request = None;
                    match reply {
                        Ok(Update::Watching(watch)) => {
                            self.watch = Some(watch);
                            self.refresh();
                        }
                        Ok(Update::Listed(devices)) => {
                            self.backoff = Duration::from_millis(500);
                            if self.machine.as_ref().is_some_and(|m| !m.authorized(&devices)) {
                                self.close(Some(LOST));
                            }
                            self.devices = devices;
                            self.publish(None);
                        }
                        Ok(Update::Approved) => self.refresh(),
                        Ok(Update::Revoked) => if !self.save() {return End::Vault;},
                        Err(e) if e.has_code(REVOKED) => return End::Revoked,
                        Err(_) => self.offline(),
                    }
                }
                // Keep observing a live host throughout a change, but never
                // finish opening against a superseded directory or vault.
                Some(result) = async {Some(self.machine.as_mut()?.next().await)},
                    if self.machine.as_ref().is_some_and(|m| m.serving() ||
                        (self.request.is_none() && self.wake.is_none() && self.saving.is_none())) => {
                    match result {
                        Ok(Some(launch)) => self.owner.events.emit(launch),
                        Ok(None) => self.close(None),
                        Err(e) if e.has_code(REVOKED) => return End::Revoked,
                        Err(_) => self.close(Some(LOST)),
                    }
                }
            }
        }
    }

    fn publish(&self, error: Problem) {
        if self.saving.is_none() {
            self.owner.events.emit(Event::account(&self.viewer, &self.devices, error));
        }
    }

    fn close(&mut self, error: Problem) {
        if let Some(machine) = self.machine.take() {
            let id = machine.id().to_owned();
            drop(machine);
            self.owner.events.emit(Event::Closed { id, error });
        }
    }

    fn save(&mut self) -> bool {
        let Ok(bytes) = self.viewer.save() else {
            return false;
        };
        if bytes.len() > VAULT_LIMIT {
            return false;
        }
        let Ok(value) = String::from_utf8(bytes) else {
            return false;
        };
        self.owner.store(Some(value));
        self.saving = Some(Instant::now() + SAVE_TIMEOUT);
        true
    }

    fn offline(&mut self) {
        self.viewer.disconnect();
        self.close(Some(LOST));
        self.devices.clear();
        self.watch = None;
        self.request = None;
        self.publish(Some(OFFLINE));
        self.wake = Some(Instant::now() + self.backoff);
        self.backoff = (self.backoff * 2).min(Duration::from_secs(30));
    }

    fn refresh(&mut self) {
        self.wake = None;
        let viewer = self.viewer.clone();
        let relay = self.owner.relay.clone();
        self.request = Some(if self.watch.is_none() {
            Box::pin(async move {
                relay
                    .watch(viewer.session())
                    .await
                    .map(Watch::new)
                    .map(Box::new)
                    .map(Update::Watching)
            })
        } else {
            Box::pin(async move { viewer.refresh(&relay).await.map(Update::Listed) })
        });
    }

    fn command(&mut self, command: Command) -> Option<End> {
        match command {
            Command::SignOut {} => return Some(End::Logout),
            Command::LoginVisible { .. } => {}
            Command::Disconnect {} => self.close(None),
            Command::Stored { id, ok } => {
                if self.saving.is_some() && self.owner.store_id == id {
                    if !ok {
                        return Some(End::Vault);
                    }
                    self.saving = None;
                    if self.watch.is_none() {
                        self.publish(None);
                    }
                    if self.request.is_none() {
                        self.refresh();
                    }
                }
            }
            Command::Refresh {} => self.wake = Some(Instant::now()),
            Command::Open { id, exports } => {
                self.close(None);
                if self.saving.is_none()
                    && let Some(device) = self.devices.iter().find(|d| {
                        d.id == id && !d.local && !d.pending && d.online && d.host.is_some()
                    })
                {
                    self.machine = Some(Machine::open(
                        self.viewer.clone(),
                        self.owner.relay.clone(),
                        device.clone(),
                        self.dir.clone(),
                        self.owner.retiring.clone(),
                        exports.then(|| self.owner.events.clone()),
                    ));
                } else {
                    self.owner.events.emit(Event::Closed { id, error: Some(LOST) });
                }
            }
            _ if self.saving.is_some() => self.publish(Some(CHECK)),
            Command::Confirm { code } => {
                // While unconfirmed only our own row exists, so an active
                // request with a live watch can only be a directory read.
                if self.watch.is_some()
                    && !self.viewer.confirmed()
                    && self.devices.iter().any(|d| d.local && d.pending && d.code == code)
                    && self.viewer.confirm(&code).is_ok()
                {
                    if !self.save() {
                        return Some(End::Vault);
                    }
                } else {
                    self.publish(Some(CHECK));
                }
            }
            _ if self.request.is_some() => self.publish(Some(CHECK)),
            Command::Approve { id, code } => self.manage(id, code, true),
            Command::Revoke { id, code } => self.manage(id, code, false),
            Command::SignIn { .. } => self.publish(Some(CHECK)),
        }
        None
    }

    fn manage(&mut self, id: String, code: String, approve: bool) {
        if !self
            .devices
            .iter()
            .any(|d| d.id == id && d.code == code && !d.local && (!approve || d.pending))
        {
            self.publish(Some(CHECK));
            return;
        }
        if !approve && self.machine.as_ref().is_some_and(|m| m.id() == id) {
            self.close(None);
        }
        let viewer = self.viewer.clone();
        let relay = self.owner.relay.clone();
        self.request = Some(Box::pin(async move {
            if approve {
                viewer.approve(&relay, &id, &code).await?;
                Ok(Update::Approved)
            } else {
                viewer.revoke(&relay, &id, &code).await?;
                Ok(Update::Revoked)
            }
        }));
    }
}
