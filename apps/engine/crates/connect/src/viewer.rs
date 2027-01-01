//! One viewer identity. The app owns the vault and the account watch. Open
//! Relay::watch with session(), refresh on open and every changed event, and
//! disconnect immediately on loss of the watch. Never reuse a previous
//! account's watcher, device list, or outstanding vault writes.
use crate::{
    Directory, EngineLink, Host, REVOKED, Relay, Session,
    identity::{Management, is_account, is_id, is_opaque, pairing_code},
    login::{manage, mismatch, revoke},
};
use base::{Error, Result};
use serde::{Deserialize, Serialize};
use std::sync::{Mutex, MutexGuard};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Debug)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub code: String,
    pub local: bool,
    pub pending: bool,
    pub online: bool,
    pub host: Option<Host>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Saved<T> {
    session: T,
    confirmed: bool,
    revoked: Vec<String>,
}

/// An in-memory access-only account. Keep one instance per signed-in
/// identity. The owner calls [Viewer::refresh] whenever the watch opens
/// or changes and [Viewer::disconnect] whenever it stops. Before replacing
/// the account, stop its watcher, disconnect and discard outstanding work.
pub struct Viewer {
    session: Session,
    state: Mutex<State>,
    // Serialize directory reads and signed actions, never TLS or engine I/O.
    requests: tokio::sync::Mutex<()>,
}

#[derive(Default)]
struct State {
    confirmed: bool,
    revoked: Vec<String>,
    directory: Option<Directory>,
    links: Vec<(String, CancellationToken)>,
    cycle: CancellationToken,
    ended: bool,
}

fn stale() -> Error {
    Error::forbidden("This Connect account is no longer active.")
}

impl State {
    fn disconnect(&mut self) {
        self.directory = None;
        self.links.clear();
        std::mem::take(&mut self.cycle).cancel();
    }

    fn active(&self) -> Result<()> {
        if self.ended { Err(stale()) } else { Ok(()) }
    }

    fn approved(&self) -> Result<&Directory> {
        self.active()?;
        self.directory
            .as_ref()
            .filter(|directory| self.confirmed && !directory.own().pending)
            .ok_or_else(|| Error::forbidden("Refresh Connect and approve this device first."))
    }
}

impl Viewer {
    pub(crate) fn new(session: Session) -> Self {
        let confirmed = session.root == session.identity.id();
        Self {
            session,
            state: Mutex::new(State { confirmed, ..State::default() }),
            requests: tokio::sync::Mutex::new(()),
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| {
            let mut state = poisoned.into_inner();
            state.ended = true;
            state.disconnect();
            state
        })
    }

    /// Secret bytes for an authenticated OS vault only. Save after claim,
    /// confirmation and revocation. Serialize writes with account replacement.
    pub fn save(&self) -> Result<Vec<u8>> {
        let state = self.state();
        state.active()?;
        let saved = Saved {
            session: &self.session,
            confirmed: state.confirmed,
            revoked: state.revoked.clone(),
        };
        Ok(serde_json::to_vec(&saved)?)
    }

    /// Restoring never restores online status or a cached directory.
    pub fn restore(bytes: &[u8]) -> Result<Self> {
        let bad = || Error::invalid("The saved Connect account is damaged.");
        let Saved { session, confirmed, revoked }: Saved<Session> =
            serde_json::from_slice(bytes).map_err(|_| bad())?;
        let own = session.identity.id();
        if !is_account(&session.account)
            || !is_opaque(&session.token)
            || !is_id(&session.root)
            || revoked.iter().any(|id| !is_id(id) || *id == own)
            || (!confirmed && session.root == own)
        {
            return Err(bad());
        }
        let viewer = Self::new(session);
        viewer.state().confirmed = confirmed;
        viewer.state().revoked = revoked;
        Ok(viewer)
    }

    /// Sensitive. Use for the native account watch only.
    pub fn session(&self) -> &Session {
        &self.session
    }
    pub fn confirmed(&self) -> bool {
        self.state().confirmed
    }

    /// The second comparison binds this device to the account and pinned root.
    pub fn code(&self) -> Result<String> {
        pairing_code(&self.session.account, &self.session.root, &self.session.identity.id())
    }

    pub fn confirm(&self, code: &str) -> Result<()> {
        let mut state = self.state();
        state.active()?;
        if state.confirmed || code != self.code()? {
            return Err(mismatch());
        }
        state.confirmed = true;
        Ok(())
    }

    /// Invalidate outstanding reads and handshakes as well as established links.
    /// A new watch must refresh before another dial.
    pub fn disconnect(&self) {
        self.state().disconnect();
    }

    fn cycle(&self) -> Result<CancellationToken> {
        let state = self.state();
        state.active()?;
        Ok(state.cycle.clone())
    }

    fn failed(&self, cycle: &CancellationToken, error: Error) -> Error {
        let mut state = self.state();
        if cycle.is_cancelled() {
            return stale();
        }
        state.ended |= error.has_code(REVOKED);
        state.disconnect();
        error
    }

    /// Show only this device until BOTH the local comparison and the signed
    /// approval have completed. A missing host role always means offline.
    pub async fn refresh(&self, relay: &Relay) -> Result<Vec<Device>> {
        let cycle = self.cycle()?;
        let _request = self.requests.lock().await;
        let directory = tokio::select! {
            biased;
            () = cycle.cancelled() => return Err(stale()),
            reply = relay.directory(&self.session) => reply.map_err(|e| self.failed(&cycle,e))?,
        };
        let mut state = self.state();
        if cycle.is_cancelled() {
            return Err(stale());
        }
        let own = directory.own();
        let pending = own.pending || !state.confirmed;
        let mut devices = Vec::new();
        for entry in directory.devices() {
            let local = entry.id == own.id;
            if (pending && !local) || state.revoked.contains(&entry.id) {
                continue;
            }
            let host = if local || entry.pending { None } else { entry.host };
            devices.push(Device {
                id: entry.id.clone(),
                name: entry.name.clone(),
                code: directory.code(&entry.id)?,
                local,
                pending: entry.pending || pending,
                host,
                online: host.is_some() && entry.online,
            });
        }
        state.links.retain(|(id, link)| {
            if !devices.iter().any(|d| d.id == *id && d.host.is_some()) {
                link.cancel();
            }
            !link.is_cancelled()
        });
        state.directory = Some(directory);
        Ok(devices)
    }

    pub async fn approve(&self, relay: &Relay, id: &str, code: &str) -> Result<()> {
        self.change(relay, id, code, Management::Approve).await
    }

    pub async fn revoke(&self, relay: &Relay, id: &str, code: &str) -> Result<()> {
        self.change(relay, id, code, Management::Revoke).await
    }

    async fn change(&self, relay: &Relay, id: &str, code: &str, action: Management) -> Result<()> {
        let cycle = self.cycle()?;
        let _request = self.requests.lock().await;
        let grant = {
            let state = self.state();
            let directory = state.approved()?;
            let device = directory.device(id).ok_or_else(mismatch)?;
            if id == directory.own().id
                || directory.code(id)? != code
                || state.revoked.contains(&device.id)
                || (matches!(action, Management::Approve) && !device.pending)
            {
                return Err(mismatch());
            }
            directory.own().grant.clone()
        };
        tokio::select! {
            biased;
            () = cycle.cancelled() => return Err(stale()),
            reply = manage(relay, &self.session, id, action, grant.as_deref()) =>
                reply.map_err(|e| self.failed(&cycle,e))?,
        }
        let mut state = self.state();
        if cycle.is_cancelled() {
            return Err(stale());
        }
        if matches!(action, Management::Revoke) {
            // A stale directory must never undo a local denial, even on restart.
            state.revoked.push(id.to_owned());
            for (peer, link) in &state.links {
                if peer == id {
                    link.cancel();
                }
            }
        }
        Ok(())
    }

    /// Local logout is immediate and permanent. Erase the vault even when
    /// telling the relay fails. An interrupted mutation is never retried.
    pub async fn logout(&self, relay: &Relay) -> Result<()> {
        {
            let mut state = self.state();
            state.active()?;
            state.ended = true;
            state.disconnect();
        }
        revoke(relay, &self.session).await
    }

    /// The watch owner's last verified directory authorizes the target. Register
    /// before the first await so refresh/disconnect also cancel in-flight TLS.
    pub async fn dial(&self, relay: &Relay, id: &str) -> Result<EngineLink> {
        let cancel = {
            let mut state = self.state();
            let directory = state.approved()?;
            if !directory.admits(id)
                || !directory.device(id).is_some_and(|d| d.host.is_some() && d.online)
                || state.revoked.iter().any(|peer| peer == id)
            {
                return Err(Error::forbidden("This Connect host is unavailable."));
            }
            state.links.retain(|(_, link)| !link.is_cancelled());
            if state.links.len() >= 16 {
                return Err(Error::unavailable("Too many Connect links."));
            }
            let cancel = state.cycle.child_token();
            state.links.push((id.to_owned(), cancel.clone()));
            cancel
        };
        let guard = cancel.clone().drop_guard();
        let stream = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(stale()),
            stream = relay.dial(&self.session,id) => match stream {
                Err(error) if error.has_code(REVOKED) => return Err(self.failed(&cancel, error)),
                result => result?,
            },
        };
        let link = EngineLink::follow(stream, cancel).await?;
        guard.disarm();
        Ok(link)
    }
}

impl Drop for Viewer {
    fn drop(&mut self) {
        self.disconnect();
    }
}
