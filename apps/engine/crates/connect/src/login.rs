//! The single-use login challenge and signed changes shared by servers and viewers.
use crate::{
    Directory, REVOKED, Relay, Session, Viewer,
    identity::{Identity, Management, comparison, encode, is_account, is_opaque, random},
    relay::{self, Http, ReplyError},
};
use base::{Error, Result};
use http::StatusCode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tokio::{
    sync::watch,
    time::{Instant, sleep, sleep_until},
};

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

/// Safe for a native sign-in snapshot. Never include a response, URL or credential.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum LoginIssue {
    Start,
    Expired,
    ClaimNetwork,
    ClaimRefused,
    ClaimFormat,
    DirectoryNetwork,
    DirectoryRefused,
    DirectoryInvalid,
    Storage,
    Limited,
}

use LoginIssue::*;

// Keep the original error for server and CLI callers.
type Enrollment<T> = Result<T, (LoginIssue, Error)>;

fn failed(reply: ReplyError, stage: LoginIssue) -> (LoginIssue, Error) {
    let issue = match (&reply, stage) {
        (ReplyError::Refused(StatusCode::TOO_MANY_REQUESTS, _), _) => Limited,
        (ReplyError::Refused(StatusCode::GONE, _), ClaimNetwork) => Expired,
        (ReplyError::Refused(..), ClaimNetwork) => ClaimRefused,
        (ReplyError::Refused(..), DirectoryNetwork) => DirectoryRefused,
        (ReplyError::Invalid(_), ClaimNetwork) => ClaimFormat,
        (ReplyError::Invalid(_), DirectoryNetwork) => DirectoryInvalid,
        _ => stage,
    };
    (issue, reply.error())
}

const RECOVER: Duration = Duration::from_millis(500);

/// A visibility change can interrupt setup. Once send starts, only an
/// unambiguous pending answer permits another POST.
async fn prepare<'a>(
    relay: &'a Relay,
    mut visible: Option<&mut watch::Receiver<bool>>,
    recover: bool,
) -> Result<Http<'a>> {
    let mut retry = recover;
    loop {
        if let Some(gate) = &mut visible {
            gate.wait_for(|v| *v).await.map_err(|_| late())?;
        }
        match relay.http().await {
            Ok(http) if visible.as_ref().is_none_or(|gate| *gate.borrow()) => return Ok(http),
            Ok(_) => continue,
            Err(_) if retry => {
                retry = false;
                sleep(RECOVER).await;
            }
            Err(error) => return Err(error),
        }
    }
}

async fn first_directory(relay: &Relay, session: &Session, recover: bool) -> Enrollment<String> {
    let mut retry = recover;
    let patience = if recover { Duration::from_secs(30) } else { relay::PATIENCE };
    let listed = loop {
        let result = match relay.http().await {
            Ok(http) => http.send("devices", Some(&session.token), None::<&()>, patience).await,
            Err(error) => Err(ReplyError::Transport(error)),
        };
        match result {
            Ok(bytes) => break bytes,
            Err(ReplyError::Transport(_)) if retry => {
                retry = false;
                sleep(RECOVER).await;
            }
            Err(error) => return Err(failed(error, DirectoryNetwork)),
        }
    };
    let id = session.identity.id();
    let directory = Directory::read(&listed, &id, None).map_err(|e| (DirectoryInvalid, e))?;
    if directory.account != session.account || (directory.own().pending && directory.root == id) {
        return Err((DirectoryInvalid, strange()));
    }
    Ok(directory.root)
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
    visible: Option<watch::Receiver<bool>>,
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
        Self::start(relay, provider, name, None).await.map_err(|(_, e)| e)
    }

    /// With a foreground receiver, wait for the browser return before claiming.
    /// The caller owns one initially false receiver per attempt.
    pub async fn begin_viewer(
        relay: &Relay,
        provider: &str,
        name: &str,
        visible: Option<watch::Receiver<bool>>,
    ) -> Result<Self, LoginIssue> {
        Self::start(relay, provider, name, visible).await.map_err(|(issue, _)| issue)
    }

    async fn start(
        relay: &Relay,
        provider: &str,
        name: &str,
        visible: Option<watch::Receiver<bool>>,
    ) -> Enrollment<Self> {
        if !matches!(provider, "github" | "google") {
            return Err((LoginIssue::Start, Error::invalid("Sign in with github or google.")));
        }
        if name.trim().is_empty() || name.len() > 160 || name.chars().any(char::is_control) {
            return Err((LoginIssue::Start, Error::invalid("Invalid device name.")));
        }
        let identity = Identity::new().map_err(|e| (LoginIssue::Start, e))?;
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
        let http =
            prepare(relay, None, visible.is_some()).await.map_err(|e| (LoginIssue::Start, e))?;
        let data = Start { provider, id: &id, name, challenge };
        let page = http
            .send("login", None, Some(&data), relay::PATIENCE)
            .await
            .map_err(|e| failed(e, LoginIssue::Start))?;
        let Page { url } =
            serde_json::from_slice(&page).map_err(|_| (LoginIssue::Start, strange()))?;
        let ticket = url.strip_prefix("https://connect.elevenex.app/auth/start/");
        if !ticket.is_some_and(is_opaque) {
            return Err((LoginIssue::Start, strange()));
        }

        Ok(Self {
            identity,
            id,
            url,
            provider: provider.into(),
            verifier,
            visible,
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
        self.redeem(relay).await.map_err(|(_, e)| e)
    }

    pub async fn claim_viewer(self, relay: &Relay) -> Result<Viewer, LoginIssue> {
        self.redeem(relay).await.map(Viewer::new).map_err(|(issue, _)| issue)
    }

    async fn redeem(self, relay: &Relay) -> Enrollment<Session> {
        let Self { identity, provider, verifier, deadline, mut visible, .. } = self;
        let recover = visible.is_some();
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
            let poll = async {
                sleep(AGAIN).await;
                let http = prepare(relay, visible.as_mut(), recover)
                    .await
                    .map_err(|e| (ClaimNetwork, e))?;
                // A suspended runtime can wake with both the timer and I/O ready.
                if Instant::now() >= deadline {
                    return Err((Expired, late()));
                }
                http.send("claim", None, Some(&Claim { verifier: &verifier }), relay::PATIENCE)
                    .await
                    .map_err(|e| failed(e, ClaimNetwork))
            };
            let claimed = tokio::select! {
                biased;
                _ = sleep_until(deadline) => return Err((Expired, late())),
                reply = poll => reply?,
            };
            let claimed: Claimed =
                serde_json::from_slice(&claimed).map_err(|_| (ClaimFormat, strange()))?;
            if claimed.pending && claimed.token.is_none() && claimed.account.is_none() {
                continue;
            }
            let (Some(token), Some(account)) = (claimed.token, claimed.account) else {
                return Err((ClaimFormat, strange()));
            };
            if claimed.pending
                || !is_opaque(&token)
                || !is_account(&account)
                || !account.starts_with(&format!("{provider}:"))
            {
                return Err((ClaimFormat, strange()));
            }
            let mut session = Session { identity, token, account, root: String::new() };
            match first_directory(relay, &session, recover).await {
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

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        net::TcpSocket,
        time::{advance, resume, timeout},
    };

    #[tokio::test(start_paused = true)]
    async fn only_connection_setup_can_recover_before_a_post() -> Result<()> {
        // Reserve loopback without listening. Depending on the OS, connect
        // will either fail now or reach its timeout when we advance the clock.
        let socket = TcpSocket::new_v4()?;
        socket.bind(([127, 0, 0, 1], 0).into())?;
        let relay = Relay::local(socket.local_addr()?.port());
        let (_sender, mut visible) = watch::channel(true);
        let setup = prepare(&relay, Some(&mut visible), true);
        tokio::pin!(setup);
        assert!(futures_util::poll!(&mut setup).is_pending());
        advance(relay::PATIENCE + Duration::from_secs(1)).await;
        assert!(futures_util::poll!(&mut setup).is_pending());
        let _listener = socket.listen(1)?;
        resume();
        timeout(Duration::from_secs(5), setup).await.map_err(|_| late())??;
        Ok(())
    }
}
