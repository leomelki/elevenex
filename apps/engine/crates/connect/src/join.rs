//! Joining an account, letting another device join, and leaving.

use crate::{
    directory::Directory,
    identity::Management,
    login::{AGAIN, Login, PATIENCE, late, manage, mismatch, revoke},
    relay::{REVOKED, Relay},
    session::{Session, Store},
};
use base::{Error, Result};
use tokio::time::{Instant, sleep};

/// The person, at a terminal or at a desktop.
pub trait Ask: Send {
    /// Sign in there. `code` is shown on that page as well.
    fn open(&mut self, url: &str, id: &str, code: &str) -> impl Future<Output = Result<()>> + Send;
    /// The code that an approved device shows for this one.
    fn compare(&mut self, code: &str, id: &str) -> impl Future<Output = Result<String>> + Send;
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
    let login = Login::begin(relay, provider, name).await?;
    let id = login.id().to_owned();
    let deadline = login.deadline;
    ask.open(login.url(), &id, &login.code()).await?;
    let session = login.finish(relay).await?;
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
    manage(relay, session, &device.id, Management::Approve, directory.own().grant.as_deref())
        .await?;
    Ok(device.name.clone())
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
