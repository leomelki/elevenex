//! What a desktop starts on another machine: it finds the engine there, or
//! starts one, and connects the two until one of them is gone.

use crate::{
    PROTOCOL,
    destination::{self, Target},
    home::{Home, Version},
    key::Key,
    mux::{self, Connect, Link},
    reach::{self, About, As, Following, Place, Stream, Usage},
    start::start,
};
use base::{Error, Result};
use bytes::Bytes;
use futures_util::{FutureExt, future::BoxFuture};
use serde::{Deserialize, Serialize};
use std::{
    pin::pin,
    sync::{Arc, OnceLock},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::mpsc,
    time::{Instant, sleep, timeout},
};

/// Told to the desktop. It connects to nothing before `ready`, and hangs up
/// after `failed`.
#[derive(Serialize)]
#[serde(tag = "news", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum News<'a> {
    /// Somebody is using the engine that the desktop wants to replace.
    Waiting {
        usage: Usage,
        /// It is the one of before, which cannot say who uses it.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        earlier: bool,
        /// A compatible engine can still be used to finish the work holding up the update.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        can_join: bool,
    },
    Ready {
        protocol: u32,
        version: &'a str,
        background: bool,
    },
    /// Nobody is signed in to Windows, so nothing was restarted.
    SignedOut,
    Failed {
        code: &'a str,
        message: &'a str,
    },
}

/// What a person decided at the desktop.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "order", rename_all = "camelCase")]
enum Order {
    /// Do not wait for whoever uses the old engine.
    Update,
    /// Use the compatible engine for this connection only.
    Join,
    /// On Windows: start the engine again where it has a screen.
    ToScreen,
}

/// How a desktop wants to share the server with other versions.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum UpgradePolicy {
    /// Older callers join a busy, compatible engine without a prompt.
    Share,
    /// Wait as an observer by default. The user can opt into sharing instead.
    PreferUpdate,
    /// Development builds require their own engine.
    Exact,
}

/// Which engine is wanted.
pub enum Wanted {
    /// One of the engines installed on the server.
    Home { home: Home, own: Version, policy: UpgradePolicy },
    /// One that runs already: a desktop shares its own.
    Running { place: Place, key: Key },
}

pub async fn run(input: impl AsyncRead + Unpin, output: impl AsyncWrite + Unpin, wanted: Wanted) {
    let link = Link::default();
    let doors = Arc::new(Doors::default());
    let (told, orders) = mpsc::unbounded_channel();
    let mut reading = pin!(mux::read(input, &link, doors.clone(), told));
    let mut writing = pin!(link.write(output));
    let working = work(&link, &doors, wanted, orders);
    let worked = tokio::select! {
        ended = &mut reading => return report("the desktop", ended),
        _ = &mut writing => return,
        worked = working => worked,
    };
    let last_words = async {
        match worked {
            // What the engine answered before it stopped is still on its way.
            Ok(()) => drop(timeout(Duration::from_secs(1), link.quiet()).await),
            Err(error) => {
                let code = error.code_str().unwrap_or("engine-failed");
                let told = link.news(&News::Failed { code, message: error.message() });
                report("the bridge", told.and(Err(error)));
                // The desktop hangs up when it has read this.
                sleep(Duration::from_secs(5)).await;
            }
        }
    };
    tokio::select! {
        _ = reading => {}
        _ = writing => {}
        () = last_words => {}
    }
}

fn report(who: &str, ended: Result<()>) {
    if let Err(error) = ended {
        tracing::warn!(?error, "{who} ended the connection");
    }
}

/// Ends when the engine is gone. The desktop connects again and gets a new one.
async fn work(
    link: &Link,
    doors: &Doors,
    wanted: Wanted,
    mut orders: mpsc::UnboundedReceiver<Bytes>,
) -> Result<()> {
    #[cfg(unix)]
    let _agent = match &wanted {
        Wanted::Home { home, .. } => crate::agent::Lent::new(home),
        Wanted::Running { .. } => None,
    };
    let (place, key, (mut following, about)) = match wanted {
        Wanted::Running { place, key } => {
            let stream = place.connect(&key).await?.ok_or_else(gone)?;
            let found = Following::begin(stream, As::Desktop).await?;
            (place, key, found)
        }
        Wanted::Home { home, own, policy } => {
            let key = home.prepare()?;
            let place = home.place(&key)?;
            let search = Search { home: &home, own: &own, policy, place: &place, key: &key };
            let found = search.find(link, &mut orders).await?;
            let running = found.1.engine.as_deref().and_then(|name| name.parse().ok());
            let keep: Vec<&Version> = std::iter::once(&own).chain(&running).collect();
            home.tidy(&keep);
            (place, key, found)
        }
    };
    // Once.
    let _ = doors.0.set((place.clone(), key.clone()));
    let About { protocol, version, background, .. } = &about;
    link.news(&News::Ready { protocol: *protocol, version, background: *background })?;
    loop {
        tokio::select! {
            changed = following.next() => match changed? {
                Some(_) => {}
                None => return Ok(()),
            },
            order = next(&mut orders) => match order {
                Order::ToScreen if about.background => {
                    if !signed_in().await {
                        link.news(&News::SignedOut)?;
                    } else if let Some(stream) = place.connect(&key).await? {
                        reach::stop(stream, true).await?;
                    }
                }
                // Too late to matter, or not for this system.
                Order::ToScreen | Order::Update | Order::Join => {}
            }
        }
    }
}

#[cfg(windows)]
use crate::start::signed_in;
#[cfg(unix)]
async fn signed_in() -> bool {
    true
}

/// Orders of another version that this one does not know change nothing.
async fn next(orders: &mut mpsc::UnboundedReceiver<Bytes>) -> Order {
    while let Some(order) = orders.recv().await {
        if let Ok(order) = serde_json::from_slice(&order) {
            return order;
        }
    }
    std::future::pending().await
}

fn gone() -> Error {
    Error::unavailable("The engine on this machine has stopped.").code("engine-gone")
}

#[derive(Debug, PartialEq, Eq)]
enum Verdict {
    /// Use the engine that runs.
    Join,
    /// Take the place of the engine if nobody uses it, and join it otherwise.
    Refresh,
    /// The desktop cannot talk to it.
    Replace,
    /// The desktop is the one that is too old.
    Refuse,
}

/// What to do about an engine that runs already. An engine never makes place for
/// an older one, which could not read its data.
fn judge(own: &Version, exact: bool, best: &Version, about: &About) -> Verdict {
    let running: Option<Version> = about.engine.as_deref().and_then(|name| name.parse().ok());
    if running.as_ref() == Some(own) {
        return Verdict::Join;
    }
    let newer = running.as_ref().is_some_and(|running| running.age(own).is_gt());
    match (about.protocol == own.protocol, newer) {
        (false, true) => Verdict::Refuse,
        (false, false) => Verdict::Replace,
        (true, false) if exact => Verdict::Replace,
        (true, _) if running.is_some_and(|running| best.age(&running).is_gt()) => Verdict::Refresh,
        (true, _) => Verdict::Join,
    }
}

struct Search<'a> {
    home: &'a Home,
    own: &'a Version,
    policy: UpgradePolicy,
    place: &'a Place,
    key: &'a Key,
}

impl Search<'_> {
    async fn find(
        &self,
        link: &Link,
        orders: &mut mpsc::UnboundedReceiver<Bytes>,
    ) -> Result<(Following, About)> {
        // An engine that stops while it is looked at is met again a moment later.
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            match self.look(link, orders).await {
                Ok(Some(found)) => return Ok(found),
                Err(error) if error.code_str() == Some("engine-failed") => return Err(error),
                Err(error) if Instant::now() > deadline || error.has_code("too-old") => {
                    return Err(error);
                }
                Ok(None) | Err(_) => sleep(Duration::from_millis(30)).await,
            }
        }
    }

    /// `None` if things have changed and somebody has to look again.
    async fn look(
        &self,
        link: &Link,
        orders: &mut mpsc::UnboundedReceiver<Bytes>,
    ) -> Result<Option<(Following, About)>> {
        let exact = self.policy == UpgradePolicy::Exact;
        let best = if exact { self.own.clone() } else { self.home.best(self.own) };
        let Some(stream) = self.place.connect(self.key).await? else {
            self.outlive_the_earlier(link, orders).await?;
            start(self.home, &best, self.place, self.key).await?;
            return Ok(None);
        };
        let (mut following, mut about) = Following::begin(stream, As::Onlooker).await?;
        let verdict = judge(self.own, exact, &best, &about);
        if verdict == Verdict::Refuse {
            return Err(Error::conflict(
                "This machine runs a newer version of Elevenex. Update Elevenex on this computer to use it.",
            )
            .code("too-old"));
        }
        let mut anyway = false;
        let can_join = verdict == Verdict::Refresh;
        // A desktop lease would itself keep the old engine in use. Observe usage
        // until the last real user leaves, then let the server recheck it at stop.
        let share_busy = can_join && self.policy == UpgradePolicy::Share;
        while verdict != Verdict::Join && (!share_busy || about.usage.is_none()) {
            if anyway || about.usage.is_none() {
                let Some(stream) = self.place.connect(self.key).await? else { return Ok(None) };
                if reach::stop(stream, anyway).await? {
                    // It gives its agents time to save.
                    let _ = timeout(Duration::from_secs(10), async {
                        while let Ok(Some(_)) = following.next().await {}
                    })
                    .await;
                    return Ok(None);
                }
                if about.usage.is_none() {
                    // Somebody came. Gone again by now, they are no change that
                    // anybody is told of.
                    return Ok(None);
                }
            }
            link.news(&News::Waiting { usage: about.usage, earlier: false, can_join })?;
            tokio::select! {
                changed = following.next() => match changed? {
                    Some(changed) => about = changed,
                    None => return Ok(None),
                },
                order = next(orders) => match order {
                    Order::Join if can_join => break,
                    Order::Update => anyway = true,
                    Order::Join | Order::ToScreen => {}
                }
            }
        }
        drop(following);
        let Some(stream) = self.place.connect(self.key).await? else { return Ok(None) };
        let joined = Following::begin(stream, As::Desktop).await?;
        // The socket may now belong to another version. Do not carry a decision
        // to use the previous engine across a restart.
        if joined.1.engine != about.engine || joined.1.protocol != about.protocol {
            return Ok(None);
        }
        Ok(Some(joined))
    }

    /// Agents may be at work in it, so a person decides.
    async fn outlive_the_earlier(
        &self,
        link: &Link,
        orders: &mut mpsc::UnboundedReceiver<Bytes>,
    ) -> Result<()> {
        let Some(earlier) = crate::earlier::Earlier::of(self.home) else { return Ok(()) };
        let mut asked = None;
        while let Some(owner) = earlier.running().await {
            if asked.is_some_and(|previous| previous != owner) {
                return Err(Error::conflict(
                    "Another earlier version of Elevenex started on this server. Connect again to update it.",
                )
                .code("engine-failed"));
            }
            if asked.is_none() {
                link.news(&News::Waiting {
                    usage: Usage::default(),
                    earlier: true,
                    can_join: false,
                })?;
                asked = Some(owner);
            }
            tokio::select! {
                // Somebody at the server may end it as well.
                () = sleep(Duration::from_secs(2)) => {}
                order = next(orders) => if order == Order::Update {
                    earlier.stop(owner).await?;
                }
            }
        }
        Ok(())
    }
}

/// What the desktop's channels lead to.
#[derive(Default)]
struct Doors(OnceLock<(Place, Key)>);

impl Connect for Doors {
    fn connect(&self, target: String) -> BoxFuture<'static, Result<Stream>> {
        let engine = self.0.get().cloned();
        async move {
            Ok(match Target::parse(&target)? {
                Target::Engine => {
                    let (place, key) = engine.ok_or_else(gone)?;
                    place.connect(&key).await?.ok_or_else(gone)?
                }
                Target::Local(address) => Box::new(destination::local(address).await?),
                Target::Web(host, port) => Box::new(destination::web(&host, port).await?),
            })
        }
        .boxed()
    }
}

/// What this program says about itself to whoever installs it.
pub fn describe(version: &str, built: u64) -> String {
    serde_json::json!({ "version": version, "protocol": PROTOCOL, "built": built }).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_engine_makes_place_only_for_a_newer_one() {
        let version = |protocol: u32, built: u64, digit: char| Version {
            protocol,
            built,
            digest: digit.to_string().repeat(16),
        };
        let about = |version: &Version| About {
            version: String::new(),
            protocol: version.protocol,
            engine: Some(version.to_string()),
            background: false,
            usage: Usage::default(),
        };
        let own = version(2, 20, 'a');
        let twin = version(2, 20, 'b');
        for (running, exact, verdict) in [
            (&own, false, Verdict::Join),
            (&own, true, Verdict::Join),
            // Of the same commit, but not the one that was just built.
            (&twin, false, Verdict::Join),
            (&twin, true, Verdict::Replace),
            (&version(2, 10, 'c'), false, Verdict::Refresh),
            (&version(2, 10, 'c'), true, Verdict::Replace),
            (&version(2, 30, 'c'), false, Verdict::Join),
            (&version(2, 30, 'c'), true, Verdict::Join),
            (&version(1, 10, 'c'), false, Verdict::Replace),
            (&version(3, 30, 'c'), false, Verdict::Refuse),
        ] {
            assert_eq!(judge(&own, exact, &own, &about(running)), verdict, "{running} {exact}");
        }
        // Another desktop left a newer one that this one can use.
        let best = version(2, 40, 'd');
        assert_eq!(judge(&own, false, &best, &about(&own)), Verdict::Join);
        assert_eq!(judge(&own, false, &best, &about(&version(2, 30, 'c'))), Verdict::Refresh);
    }

    /// Answers each connection with the next of these: an engine that says what
    /// it is, or the status of a refusal.
    async fn scripted(answers: Vec<std::result::Result<About, u16>>) -> Place {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let mut open = Vec::new();
            for answer in answers {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut read = [0; 4096];
                // First it becomes a connection of the desktop, then it is asked.
                assert!(stream.read(&mut read).await.unwrap() > 0);
                stream.write_all(b"HTTP/1.1 101 Switching Protocols\r\n\r\n").await.unwrap();
                assert!(stream.read(&mut read).await.unwrap() > 0);
                let reply = match answer {
                    Ok(about) => {
                        let about = serde_json::to_string(&about).unwrap();
                        format!("HTTP/1.1 200 OK\r\n\r\ndata: {about}\n\n")
                    }
                    Err(status) => format!("HTTP/1.1 {status} No\r\ncontent-length: 0\r\n\r\n"),
                };
                stream.write_all(reply.as_bytes()).await.unwrap();
                open.push(stream);
            }
            std::future::pending::<()>().await;
        });
        Place::Port(port)
    }

    #[tokio::test]
    async fn somebody_who_came_and_went_does_not_hold_up_an_update() {
        let version = |built: u64, digit: char| Version {
            protocol: 1,
            built,
            digest: digit.to_string().repeat(16),
        };
        let about = |version: &Version| About {
            version: String::new(),
            protocol: version.protocol,
            engine: Some(version.to_string()),
            background: false,
            usage: Usage::default(),
        };
        let (old, own) = (version(10, 'a'), version(20, 'b'));
        // Nobody used the old one, somebody did when it was to stop, and by then
        // nobody did again: there is no change to be told of.
        let place =
            scripted(vec![Ok(about(&old)), Err(409), Ok(about(&own)), Ok(about(&own))]).await;
        let folder = testkit::folder().unwrap();
        let (home, key) = (Home::at(folder.path().to_owned()), Key::random());
        let search = Search {
            home: &home,
            own: &own,
            policy: UpgradePolicy::Exact,
            place: &place,
            key: &key,
        };
        let (_told, mut orders) = mpsc::unbounded_channel();
        let link = Link::default();
        let found = timeout(Duration::from_secs(5), search.find(&link, &mut orders)).await;
        let (_, found) = found.expect("it waits for news that never come").unwrap();
        assert_eq!(found.engine, Some(own.to_string()));
    }
}
