//! Credentials for windows and phones.
//!
//! The desktop's main process asks for one per window. It lasts 15 minutes and
//! is renewed by asking for another. Ending one also ends every request and
//! stream that was opened with it.

use base::{Error, Life, Millis, Result, TaskId};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use std::{sync::Arc, time::Duration};
use tokio_util::sync::CancellationToken;

const LIFETIME: Duration = Duration::from_secs(15 * 60);
/// Fail closed instead of ending the streams of another window.
const MOST: usize = 256;

pub struct Client {
    pub role: Role,
    /// Names the window's view of this engine. A request made for an earlier
    /// one is refused.
    pub scope: String,
    pub expires: Millis,
    pub ended: CancellationToken,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    /// The whole workspace.
    Workspace,
    /// A detached review of one task's changes.
    Review(TaskId),
}

impl Client {
    /// Clocks that stop while the machine sleeps make timers late, so the time
    /// of day decides.
    pub fn is_over(&self) -> bool {
        self.ended.is_cancelled() || Millis::now() >= self.expires
    }
}

#[derive(Clone)]
pub struct Clients(Arc<Inner>);

struct Inner {
    life: Life,
    lifetime: Duration,
    known: Mutex<FxHashMap<String, Arc<Client>>>,
}

pub struct Issued {
    pub token: String,
    pub expires: Millis,
}

impl Clients {
    pub fn new(life: &Life) -> Self {
        Self::lasting(life, LIFETIME)
    }
    fn lasting(life: &Life, lifetime: Duration) -> Self {
        Self(Arc::new(Inner { life: life.clone(), lifetime, known: Mutex::default() }))
    }

    pub fn issue(&self, role: Role, scope: String) -> Result<Issued> {
        let inner = &self.0;
        let expires = Millis(Millis::now().0 + inner.lifetime.as_millis() as i64);
        let token = base::hex_token(32);
        let client =
            Arc::new(Client { role, scope, expires, ended: inner.life.token().child_token() });
        {
            let mut known = inner.known.lock();
            if inner.life.ended() || known.len() >= MOST {
                return Err(Error::unavailable("Too many windows are connected.").code("busy"));
            }
            known.insert(token.clone(), client.clone());
        }
        let (clients, key) = (self.clone(), token.clone());
        inner.life.spawn(async move {
            tokio::select! {
                () = tokio::time::sleep(clients.0.lifetime) => clients.revoke(&key),
                () = client.ended.cancelled() => {}
            }
        });
        Ok(Issued { token, expires })
    }

    pub fn authenticate(&self, token: &str) -> Option<Arc<Client>> {
        let client = self.0.known.lock().get(token).cloned()?;
        if client.is_over() {
            self.revoke(token);
            return None;
        }
        Some(client)
    }

    /// Ending one that is unknown or over already is what the caller wanted.
    pub fn revoke(&self, token: &str) {
        let gone = self.0.known.lock().remove(token);
        if let Some(client) = gone {
            client.ended.cancel();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn ends_by_itself_and_takes_its_streams_along() {
        let life = Life::new();
        let clients = Clients::lasting(&life, Duration::from_millis(50));
        let issued = clients.issue(Role::Workspace, "a".into()).unwrap();
        let client = clients.authenticate(&issued.token).unwrap();
        client.ended.cancelled().await;
        assert!(clients.authenticate(&issued.token).is_none());
        assert!(clients.0.known.lock().is_empty());
    }

    #[tokio::test]
    async fn a_full_house_refuses_and_leaves_the_others_alone() {
        let life = Life::new();
        let clients = Clients::new(&life);
        let first = clients.issue(Role::Workspace, "0".into()).unwrap();
        for n in 1..MOST {
            clients.issue(Role::Workspace, n.to_string()).unwrap();
        }
        assert!(clients.issue(Role::Workspace, "more".into()).is_err());
        assert!(clients.authenticate(&first.token).is_some());
        clients.revoke(&first.token);
        assert!(clients.issue(Role::Workspace, "more".into()).is_ok());
    }
}
