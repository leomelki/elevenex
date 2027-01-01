//! The single-use login challenge and signed changes shared by servers and viewers.
use crate::{
    Directory, REVOKED, Relay, Session, Viewer,
    identity::{Identity, Management, comparison, encode, is_account, is_opaque, random},
};
use base::{Error, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tokio::time::{Instant, sleep, timeout_at};

pub(crate) const PATIENCE: Duration = Duration::from_secs(10 * 60);
pub(crate) const AGAIN: Duration = Duration::from_millis(1800);
pub(crate) fn late() -> Error {
    Error::timeout("Nobody answered in time. Start again.")
}
pub(crate) fn mismatch() -> Error {
    Error::forbidden("The codes differ, so another device may be in between. Nothing was changed.")
}
fn strange() -> Error {
    Error::invalid("Elevenex Connect answered in an unknown way.")
}

/// Keep in memory. Open only url() in the system browser and compare code()
/// there before completing sign-in. Drop to abandon this challenge.
pub struct Login {
    identity: Identity,
    id: String,
    url: String,
    provider: String,
    verifier: String,
    pub(crate) deadline: Instant,
}
impl Login {
    pub fn url(&self) -> &str {
        &self.url
    }
    pub fn id(&self) -> &str {
        &self.id
    }
    pub fn code(&self) -> String {
        comparison(&self.id)
    }

    pub async fn begin(relay: &Relay, provider: &str, name: &str) -> Result<Self> {
        if !matches!(provider, "github" | "google") {
            return Err(Error::invalid("Sign in with github or google."));
        }
        if name.trim().is_empty() || name.len() > 160 || name.chars().any(char::is_control) {
            return Err(Error::invalid("Invalid device name."));
        }
        let identity = Identity::new()?;
        #[derive(Serialize)]
        struct Start<'a> {
            provider: &'a str,
            id: &'a str,
            name: &'a str,
            challenge: String,
        }
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Page {
            url: String,
        }
        let (id, verifier) = (identity.id(), encode(&random()));
        let challenge = encode(&Sha256::digest(&verifier));
        let page = relay
            .request("login", None, Some(&Start { provider, id: &id, name, challenge }))
            .await?;
        let Page { url } = serde_json::from_slice(&page).map_err(|_| strange())?;
        let ticket = url.strip_prefix("https://connect.elevenex.app/auth/start/");
        if !ticket.is_some_and(is_opaque) {
            return Err(strange());
        }

        Ok(Self {
            identity,
            id,
            url,
            provider: provider.into(),
            verifier,
            deadline: Instant::now() + PATIENCE,
        })
    }

    /// Only an explicit pending reply may be polled again. The challenge is
    /// consumed even if the request loses its reply.
    pub async fn claim(self, relay: &Relay) -> Result<Viewer> {
        let session = self.finish(relay).await?;
        Ok(Viewer::new(session))
    }

    pub(crate) async fn finish(self, relay: &Relay) -> Result<Session> {
        let Self { identity, id, provider, verifier, deadline, .. } = self;
        #[derive(Serialize)]
        struct Claim<'a> {
            verifier: &'a str,
        }
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Claimed {
            #[serde(default)]
            pending: bool,
            token: Option<String>,
            account: Option<String>,
        }
        loop {
            if Instant::now() > deadline {
                return Err(late());
            }
            timeout_at(deadline, sleep(AGAIN)).await.map_err(|_| late())?;
            let claimed = timeout_at(
                deadline,
                relay.request("claim", None, Some(&Claim { verifier: &verifier })),
            )
            .await
            .map_err(|_| late())??;
            let claimed: Claimed = serde_json::from_slice(&claimed).map_err(|_| strange())?;
            if claimed.pending && claimed.token.is_none() && claimed.account.is_none() {
                continue;
            }
            let (Some(token), Some(account)) = (claimed.token, claimed.account) else {
                return Err(strange());
            };
            if claimed.pending
                || !is_opaque(&token)
                || !is_account(&account)
                || !account.starts_with(&format!("{provider}:"))
            {
                return Err(strange());
            }
            let mut session = Session { identity, token, account, root: String::new() };
            let listed = async {
                let listed = relay.request("devices", Some(&session.token), None::<&()>).await?;
                Directory::read(&listed, &id, None).and_then(|directory| {
                    if directory.account == session.account
                        && !(directory.own().pending && directory.root == id)
                    {
                        Ok(directory.root)
                    } else {
                        Err(strange())
                    }
                })
            };
            match listed.await {
                Ok(root) => session.root = root,
                Err(error) => {
                    let _ = revoke(relay, &session).await;
                    return Err(error);
                }
            }
            return Ok(session);
        }
    }
}

#[derive(Serialize)]
struct Manage<'a> {
    id: &'a str,
    cert: String,
    signature: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    grant: Option<String>,
}

pub(crate) async fn manage(
    relay: &Relay,
    session: &Session,
    id: &str,
    action: Management,
    own: Option<&str>,
) -> Result<()> {
    let (path, grant) = match action {
        Management::Approve => {
            ("approve", Some(session.identity.approve(&session.account, &session.root, own, id)?))
        }
        Management::Revoke => ("revoke", None),
    };
    let signed = session.identity.management(&session.account, action, id)?;
    let manage = Manage { id, cert: signed.cert, signature: signed.signature, grant };
    relay.request(path, Some(&session.token), Some(&manage)).await?;
    Ok(())
}

pub(crate) async fn revoke(relay: &Relay, session: &Session) -> Result<()> {
    let id = session.identity.id();
    match manage(relay, session, &id, Management::Revoke, None).await {
        Err(error) if !error.has_code(REVOKED) => Err(error),
        _ => Ok(()),
    }
}
