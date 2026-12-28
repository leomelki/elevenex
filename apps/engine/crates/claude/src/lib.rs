//! Claude Code.
//!
//! The installed `claude` program is spoken to directly over its pipes, with
//! the protocol its Agent SDK uses. Each conversation has one process, which
//! stays while the conversation is open and can be ended whenever
//! [`harness::Event::Work`] is empty and no turn runs: everything else is in
//! the transcript or passed again when it is resumed.
//!
//! | Module | Owns |
//! | --- | --- |
//! | `cli` | Finding the program, its arguments and environment |
//! | `link` | Lines to the process; matching requests with answers |
//! | `live` | What can be asked of a running conversation |
//! | `pump` | What it reports, as events. Uses `stream`, `asks`, `tasks`, `usage` |
//! | `record`, `reader`, `words`, `notices`, `agents` | Messages to items, live and saved alike |
//! | `locate`, `transcript` | Saved conversations, read incrementally |
//! | `page`, `fork` | A subagent's transcript; a copy cut at a message |
//! | `known`, `probe` | Models and commands, without a conversation |

mod agents;
mod asks;
mod cli;
mod fork;
mod known;
mod link;
mod live;
mod locate;
mod notices;
mod page;
mod probe;
mod pump;
mod reader;
mod record;
mod start;
mod stream;
mod tasks;
mod transcript;
mod usage;
mod words;

use crate::{
    cli::Cli,
    known::Known,
    locate::{Home, State},
    page::Pages,
    transcript::Transcript,
};
use base::{Error, Life, Result};
use harness::{
    AgentPage, Capabilities, Catalog, Command, Conversation, Events, Fork, Harness, Info, ItemId,
    Later, Launch, OneShot, Saved, Timeline,
};
use parking_lot::Mutex;
use proc::Environments;
use std::{path::PathBuf, sync::Arc, time::Duration};

/// The installed Claude Code.
pub struct Claude {
    info: Info,
    inner: Arc<Inner>,
}

struct Inner {
    life: Life,
    cli: Cli,
    known: Arc<Known>,
    pages: Pages,
    catalogs: base::Flight<(), Arc<Catalog>>,
    commands: base::Flight<PathBuf, Arc<Vec<Command>>>,
}

impl Claude {
    /// `program` replaces the search for `claude`, for people who keep it in
    /// an unusual place.
    pub fn new(life: &Life, environments: Environments, program: Option<PathBuf>) -> Self {
        let info = Info {
            id: "claude",
            label: "Claude Code",
            can: Capabilities {
                steer: true,
                plan: true,
                effort: true,
                fast: true,
                images: true,
                fork: true,
                agents: true,
            },
            permission_modes: vec![
                "default",
                "auto",
                "acceptEdits",
                "bypassPermissions",
                "dontAsk",
            ],
        };
        let inner = Inner {
            life: life.child(),
            cli: Cli::new(environments, program),
            known: Arc::default(),
            pages: Pages::default(),
            catalogs: base::Flight::new(),
            commands: base::Flight::new(),
        };
        Self { info, inner: Arc::new(inner) }
    }
}

impl Inner {
    async fn home(&self, saved: &Saved) -> Result<Home> {
        Home::of_saved(saved, &*self.cli.environment().await)
    }

    async fn history(
        &self,
        saved: Saved,
        previous: Option<Arc<Timeline>>,
    ) -> Result<Arc<Timeline>> {
        let home = self.home(&saved).await?;
        // A conversation that just started has not saved anything yet.
        let may_be_empty =
            State::of(&saved).empty || self.known.running(&saved.native_id).is_some();
        blocking(move || {
            let known = previous.as_ref().and_then(|previous| {
                previous.bookmark.downcast_ref::<transcript::Shared>().cloned()
            });
            if let Some(known) = known
                && known.lock().path().file_stem().is_some_and(|name| *name == *saved.native_id)
                && let Ok(timeline) = transcript::timeline(&known, previous.as_ref())
            {
                return Ok(timeline);
            }
            let Some(path) = home.find(&saved.native_id, &saved.cwd) else {
                return if may_be_empty { Ok(Timeline::empty()) } else { Err(locate::missing()) };
            };
            let transcript = Arc::new(Mutex::new(Transcript::new(path, None)));
            transcript::timeline(&transcript, None).map_err(transcript::read_error)
        })
        .await
    }

    async fn image(&self, saved: Saved, item: ItemId, index: usize) -> Result<Vec<u8>> {
        let home = self.home(&saved).await?;
        blocking(move || {
            let path = home.find(&saved.native_id, &saved.cwd).ok_or_else(locate::missing)?;
            transcript::image(&path, &item, index)
        })
        .await
    }
}

/// File work, away from the async threads.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| Error::internal("Reading a conversation failed.").source_error(error))?
}

impl Harness for Claude {
    fn info(&self) -> &Info {
        &self.info
    }
    fn catalog(&self, refresh: bool) -> Later<'_, Result<Arc<Catalog>>> {
        Box::pin(self.inner.catalog(refresh))
    }
    fn commands(&self, cwd: PathBuf) -> Later<'_, Result<Vec<Command>>> {
        Box::pin(self.inner.commands(cwd))
    }
    fn start(&self, launch: Launch, events: Events) -> Later<'_, Result<Arc<dyn Conversation>>> {
        Box::pin(self.inner.start(launch, events))
    }
    fn history(
        &self,
        saved: Saved,
        previous: Option<Arc<Timeline>>,
    ) -> Later<'_, Result<Arc<Timeline>>> {
        Box::pin(self.inner.history(saved, previous))
    }
    fn image(&self, saved: Saved, item: ItemId, index: usize) -> Later<'_, Result<Vec<u8>>> {
        Box::pin(self.inner.image(saved, item, index))
    }
    fn agent(
        &self,
        saved: Saved,
        agent_id: Arc<str>,
        before: Option<String>,
    ) -> Later<'_, Result<AgentPage>> {
        Box::pin(self.inner.agent(saved, agent_id, before))
    }
    fn fork(&self, fork: Fork) -> Later<'_, Result<Saved>> {
        Box::pin(self.inner.fork(fork))
    }
    fn complete(&self, request: OneShot) -> Later<'_, Result<String>> {
        Box::pin(self.inner.complete(request))
    }
    fn shutdown(&self) -> Later<'_, ()> {
        Box::pin(async {
            if !self.inner.life.close(Duration::from_secs(15)).await {
                tracing::warn!("a Claude Code process did not end in time");
            }
        })
    }
}
