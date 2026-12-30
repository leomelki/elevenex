//! Joining an account, letting another device join, and leaving.

use crate::{
    directory::Directory,
    identity::{Identity, Management, comparison, encode, is_account, is_opaque, random},
    relay::{REVOKED, Relay},
    session::{Session, Store},
};
use base::{Error, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tokio::time::{Instant, sleep};

/// A person signs in, looks at two computers and compares codes.
const PATIENCE: Duration = Duration::from_secs(10 * 60);
const AGAIN: Duration = Duration::from_millis(1800);

/// The person, at a terminal or at a desktop.
pub trait Ask: Send {
    /// Sign in there. `code` is shown on that page as well.
    fn open(&mut self, url: &str, id: &str, code: &str) -> impl Future<Output = Result<()>> + Send;
    /// The code that an approved device shows for this one.
    fn compare(&mut self, code: &str, id: &str) -> impl Future<Output = Result<String>> + Send;
}

fn late() -> Error {
    Error::timeout("Nobody answered in time. Start again.")
}
fn mismatch() -> Error {
    Error::forbidden("The codes differ, so another device may be in between. Nothing was changed.")
}

/// Make this machine a device of the account. `expected` is the account of the
/// desktop that asks for it: signing in to another one must not give that one a
/// server. Nothing is kept before every check has passed.
pub async fn join(
    relay: &Relay,
    store: &Store,
    provider: &str,
    name: &str,
    expected: Option<&str>,
    ask: &mut impl Ask,
) -> Result<String> {
    if !["github", "google"].contains(&provider) {
        return Err(Error::invalid("Sign in with github or google."));
    }
    if let Some(known) = store.load()? {
        match relay.directory(&known).await {
            Ok(directory) if !directory.own().pending => {
                return Err(Error::conflict(
                    "This server is already part of an account. Sign out here first.",
                )
                .code("already-joined"));
            }
            // It was removed from the account, or never approved.
            Ok(_) => {}
            Err(error) if error.has_code(REVOKED) => {}
            Err(error) => return Err(error),
        }
    }
    let identity = Identity::new()?;
    let id = identity.id();
    let deadline = Instant::now() + PATIENCE;
    let session = sign_in(relay, identity, provider, name, deadline, ask).await?;
    let joined = async {
        if expected.is_some_and(|expected| expected != session.account) {
            return Err(Error::forbidden("This is another account than the one of the desktop."));
        }
        let directory = relay.directory(&session).await?;
        if session.root == id {
            // The first device approves itself. A desktop has an account already.
            return if expected.is_none() { Ok(()) } else { Err(mismatch()) };
        }
        let code = directory.code(&id)?;
        if ask.compare(&code, &id).await? != code {
            return Err(mismatch());
        }
        until(relay, &session, deadline, |directory| !directory.own().pending).await.map(drop)
    };
    match joined.await {
        Ok(()) => {
            store.save(&session)?;
            Ok(id)
        }
        Err(error) => {
            let _ = revoke(relay, &session).await;
            Err(error)
        }
    }
}

async fn sign_in(
    relay: &Relay,
    identity: Identity,
    provider: &str,
    name: &str,
    deadline: Instant,
    ask: &mut impl Ask,
) -> Result<Session> {
    #[derive(Serialize)]
    struct Login<'a> {
        provider: &'a str,
        id: &'a str,
        name: &'a str,
        challenge: String,
    }
    #[derive(Deserialize)]
    struct Page {
        url: String,
    }
    #[derive(Serialize)]
    struct Claim<'a> {
        verifier: &'a str,
    }
    #[derive(Deserialize)]
    struct Claimed {
        #[serde(default)]
        pending: bool,
        token: Option<String>,
        account: Option<String>,
    }
    let strange = || Error::invalid("Elevenex Connect answered in an unknown way.");
    let (id, verifier) = (identity.id(), encode(&random()));
    let challenge = encode(&Sha256::digest(&verifier));
    let page =
        relay.request("login", None, Some(&Login { provider, id: &id, name, challenge })).await?;
    let Page { url } = serde_json::from_slice(&page).map_err(|_| strange())?;
    let ticket = url.strip_prefix("https://connect.elevenex.app/auth/start/");
    if !ticket.is_some_and(is_opaque) {
        return Err(strange());
    }
    ask.open(&url, &id, &comparison(&id)).await?;
    loop {
        if Instant::now() > deadline {
            return Err(late());
        }
        sleep(AGAIN).await;
        let claimed = relay.request("claim", None, Some(&Claim { verifier: &verifier })).await?;
        let claimed: Claimed = serde_json::from_slice(&claimed).map_err(|_| strange())?;
        if claimed.pending {
            continue;
        }
        let (Some(token), Some(account)) = (claimed.token, claimed.account) else {
            return Err(strange());
        };
        if !is_opaque(&token)
            || !is_account(&account)
            || !account.starts_with(&format!("{provider}:"))
        {
            return Err(strange());
        }
        let mut session = Session { identity, token, account, root: String::new() };
        let listed = async {
            let listed = relay.request("devices", Some(&session.token), None::<&()>).await?;
            Directory::read(&listed, &id, None).and_then(|directory| {
                if directory.account == session.account {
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

async fn until(
    relay: &Relay,
    session: &Session,
    deadline: Instant,
    wanted: impl Fn(&Directory) -> bool,
) -> Result<Directory> {
    loop {
        let directory = relay.directory(session).await?;
        if wanted(&directory) {
            return Ok(directory);
        }
        if Instant::now() > deadline {
            return Err(late());
        }
        sleep(AGAIN).await;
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

/// Let another device join: the one whose code the person types. For accounts
/// that began with a server.
pub async fn approve(
    relay: &Relay,
    session: &Session,
    mut show: impl FnMut(&[(String, String)]),
    ask: impl AsyncFnOnce() -> Result<String>,
) -> Result<String> {
    let deadline = Instant::now() + PATIENCE;
    let is_there =
        |directory: &Directory| directory.waiting().is_ok_and(|waiting| !waiting.is_empty());
    let directory = until(relay, session, deadline, is_there).await?;
    let waiting = directory.waiting()?;
    let shown: Vec<_> =
        waiting.iter().map(|(code, device)| (code.clone(), device.name.clone())).collect();
    show(&shown);
    let typed = ask().await?;
    let mut matching = waiting.iter().filter(|(code, _)| *code == typed);
    let (Some((_, device)), None) = (matching.next(), matching.next()) else {
        return Err(mismatch());
    };
    let (account, root) = (&session.account, &session.root);
    let grant =
        session.identity.approve(account, root, directory.own().grant.as_deref(), &device.id)?;
    let signed = session.identity.management(account, Management::Approve, &device.id)?;
    let manage = Manage {
        id: &device.id,
        cert: signed.cert,
        signature: signed.signature,
        grant: Some(grant),
    };
    relay.request("approve", Some(&session.token), Some(&manage)).await?;
    Ok(device.name.clone())
}

async fn revoke(relay: &Relay, session: &Session) -> Result<()> {
    let id = session.identity.id();
    let signed = session.identity.management(&session.account, Management::Revoke, &id)?;
    let manage = Manage { id: &id, cert: signed.cert, signature: signed.signature, grant: None };
    match relay.request("revoke", Some(&session.token), Some(&manage)).await {
        // Somebody else was faster.
        Err(error) if !error.has_code(REVOKED) => Err(error),
        _ => Ok(()),
    }
}

/// Leave the account. Here nothing is left even if the service cannot be told.
pub async fn leave(relay: &Relay, store: &Store) -> Result<()> {
    let Some(session) = store.load()? else { return Ok(()) };
    let told = revoke(relay, &session).await;
    store.forget()?;
    told.map_err(|error| {
        Error::unavailable("This server left the account, but Elevenex Connect could not be told. Remove it on another device.")
            .source_error(error)
    })
}
