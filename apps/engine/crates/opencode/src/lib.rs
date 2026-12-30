//! OpenCode, spoken to through the HTTP server of the installed CLI.
//!
//! ```text
//! lib ── conversation ── turn ── items        what a person sees
//!  │          │            └──── model        what both versions have in common
//!  └──────── hub ── http ── v1 / v2           one process, its events, its words
//! ```

mod catalog;
mod conversation;
mod history;
mod http;
mod hub;
mod items;
mod model;
mod rules;
mod turn;
mod v1;
mod v2;
mod wire;

use crate::{
    hub::{Delivery, Hub, NewSession},
    model::{Action, Broke, Dispatch, Fact, Models, Part, PartKind, Role},
};
use base::{Error, Life, Millis, Result};
use bytes::Bytes;
use harness::{
    AgentPage, Capabilities, Catalog, Command, Conversation, Cut, Events, Fork, Harness, Info,
    ItemId, Later, Launch, OneShot, Outcome, Saved, Timeline,
};
use parking_lot::Mutex;
use proc::Environments;
use std::{path::PathBuf, sync::Arc, time::Duration};

/// Reading a conversation and going back to it a moment later should not start
/// a server twice.
const LINGER: Duration = Duration::from_secs(60);

pub struct OpenCode(harness::ServerPool);

impl harness::SharedServers for OpenCode {
    fn servers(&self) -> &harness::ServerPool {
        &self.0
    }
}

impl OpenCode {
    pub fn new(environments: Environments, life: &Life) -> Self {
        Self::lingering(environments, life, LINGER)
    }

    /// How long an unused server stays is a matter of taste, and of tests.
    pub fn lingering(environments: Environments, life: &Life, linger: Duration) -> Self {
        Self(harness::ServerPool::new("opencode", environments, life, move |life, env| {
            Arc::new(Runtime::new(env, life, linger))
        }))
    }
}

struct Runtime {
    info: Info,
    hub: Arc<Hub>,
    catalog: Mutex<Option<Arc<Catalog>>>,
}

impl Runtime {
    fn new(environments: Environments, life: &Life, linger: Duration) -> Self {
        Self {
            info: Info {
                id: "opencode",
                label: "OpenCode",
                can: Capabilities {
                    steer: true,
                    plan: true,
                    effort: true,
                    fast: false,
                    images: true,
                    fork: true,
                    agents: true,
                },
                permission_modes: rules::MODES.to_vec(),
            },
            hub: Hub::new(environments, life, linger),
            catalog: Mutex::default(),
        }
    }

    async fn read_catalog(&self, refresh: bool) -> Result<Arc<Catalog>> {
        if !refresh && let Some(known) = self.catalog.lock().clone() {
            return Ok(known);
        }
        // The home directory stands for "no project".
        let models = async {
            let lease = self.hub.lease(&self.hub.home().await).await?;
            if refresh {
                self.hub.forget(&lease).await?;
                return Ok(Arc::new(lease.wire().models(&lease.directory).await?));
            }
            lease.models().await
        };
        let catalog = match models.await {
            Ok(models) => Arc::new(models.catalog.clone()),
            // Not installed, or too old. Worth asking again next time.
            Err(error) if error.kind() == base::Kind::Unavailable => {
                let unavailable = Some(error.message().to_owned());
                return Ok(Arc::new(Catalog { unavailable, ..Catalog::default() }));
            }
            Err(error) => return Err(error),
        };
        // Someone may sign in elsewhere, so an empty list is not remembered.
        *self.catalog.lock() = catalog.unavailable.is_none().then(|| catalog.clone());
        Ok(catalog)
    }

    /// Where to cut for "keep this item's turn": before the next prompt.
    async fn fork_before(&self, lease: &hub::Lease, fork: &Fork) -> Result<Option<String>> {
        let item = match &fork.cut {
            Cut::End => return Ok(None),
            Cut::Before(item) | Cut::After(item) => item,
        };
        let timeline = history::timeline(lease, &fork.from.native_id, None).await?;
        let message = items::message_of(item);
        let of_message = |item: &Arc<harness::Item>| items::message_of(&item.id) == message;
        let missing = || {
            Error::not_found("This message is no longer in the conversation.").code("missing-item")
        };
        let last = timeline.items.iter().rposition(of_message).ok_or_else(missing)?;
        if matches!(fork.cut, Cut::Before(_)) {
            return Ok(Some(message.to_owned()));
        }
        let next = timeline.items[last + 1..].iter().find(|item| item.starts_turn());
        Ok(next.map(|item| items::message_of(&item.id).to_owned()))
    }

    async fn run_once(&self, request: &OneShot) -> Result<String> {
        // Away from the project there are no instructions to load, which makes
        // it cheaper. Only a model the project defines has to run there.
        let mut lease = self.hub.lease(&self.hub.home().await).await?;
        let mut models: Arc<Models> = lease.models().await?;
        if request.model.as_ref().is_some_and(|model| !models.limits.contains_key(model)) {
            lease = self.hub.lease(&request.cwd).await?;
            models = lease.models().await?;
        }
        if let Some(reason) = &models.catalog.unavailable {
            return Err(Error::unavailable(reason.clone()).code("no-provider"));
        }
        let wire = lease.wire();
        // Deletes the session on every way out, cancellation included.
        let scratch = lease.create(NewSession::Empty(rules::nothing())).await?;
        let id = scratch.id().clone();
        let mut mail = lease.server.listen(&id);
        let part = Part { id: "prt_0".into(), kind: PartKind::Text(request.prompt.clone()) };
        wire.dispatch(&Dispatch {
            session: id.clone(),
            directory: lease.directory.clone(),
            message: conversation::message_id(&base::uuid(), Millis::now()),
            parts: vec![part],
            action: Action::Prompt,
            plan: false,
            model: request.model.clone().or_else(|| models.small.clone()),
            effort: None,
            instructions: None,
        })
        .await?;
        let failed = |message: &str| Error::unavailable(message.to_owned()).code("one-shot-failed");
        loop {
            match mail.next().await {
                Delivery::Fact(session, fact) if session == id => match fact {
                    Fact::Idle(Some(Outcome::Failed { message })) | Fact::Failed(message) => {
                        return Err(failed(&message));
                    }
                    Fact::Idle(_) => break,
                    _ => {}
                },
                Delivery::Gap if !wire.active(&lease.directory).await?.contains(&id) => break,
                Delivery::Down => return Err(failed("OpenCode stopped.")),
                _ => {}
            }
        }
        for (_, message) in wire.page(&id, None, 5).await?.messages.into_iter().rev() {
            let Role::Assistant(step) = message.role else { continue };
            if let Some(Broke::Failed(error)) = step.end.and_then(|end| end.broke) {
                return Err(failed(&error));
            }
            let text = message.parts.into_iter().filter_map(|part| match part.kind {
                PartKind::Text(text) => Some(text),
                _ => None,
            });
            let text = text.collect::<String>().trim().to_owned();
            if !text.is_empty() {
                return Ok(text);
            }
        }
        Err(failed("OpenCode gave no answer."))
    }
}

impl Harness for Runtime {
    fn info(&self) -> &Info {
        &self.info
    }

    fn catalog(&self, refresh: bool) -> Later<'_, Result<Arc<Catalog>>> {
        Box::pin(self.read_catalog(refresh))
    }

    fn commands(&self, cwd: PathBuf) -> Later<'_, Result<Vec<Command>>> {
        Box::pin(async move {
            let lease = self.hub.lease(&cwd).await?;
            let mut commands = lease.wire().commands(&lease.directory).await?;
            // Prompts our own tool server might offer belong to one conversation.
            commands.retain(|command| !command.name.starts_with("elevenex-"));
            commands.push(Command {
                name: "compact".into(),
                description: "Summarize the conversation to free up context".into(),
                argument_hint: None,
                kind: "builtin",
            });
            Ok(commands)
        })
    }

    fn start(&self, launch: Launch, events: Events) -> Later<'_, Result<Arc<dyn Conversation>>> {
        Box::pin(async move {
            let lease = self.hub.lease(&launch.cwd).await?;
            let live = conversation::start(lease, launch, events).await?;
            Ok(Arc::new(live) as Arc<dyn Conversation>)
        })
    }

    fn history(
        &self,
        saved: Saved,
        previous: Option<Arc<Timeline>>,
    ) -> Later<'_, Result<Arc<Timeline>>> {
        Box::pin(async move {
            let lease = self.hub.lease(&saved.cwd).await?;
            history::timeline(&lease, &saved.native_id, previous).await
        })
    }

    fn image(&self, saved: Saved, item: ItemId, index: usize) -> Later<'_, Result<Vec<u8>>> {
        Box::pin(async move {
            let lease = self.hub.lease(&saved.cwd).await?;
            history::picture(lease.wire(), &saved.native_id, &item, index).await
        })
    }

    fn agent(
        &self,
        saved: Saved,
        agent_id: Arc<str>,
        before: Option<String>,
    ) -> Later<'_, Result<AgentPage>> {
        Box::pin(async move {
            let lease = self.hub.lease(&saved.cwd).await?;
            history::agent(&lease, &saved.native_id, agent_id, before).await
        })
    }

    fn fork(&self, fork: Fork) -> Later<'_, Result<Saved>> {
        Box::pin(async move {
            let lease = self.hub.lease(&fork.from.cwd).await?;
            let wire = lease.wire();
            let before = self.fork_before(&lease, &fork).await?;
            let scratch =
                lease.create(NewSession::Fork { id: fork.from.native_id, before }).await?;
            let copy = scratch.id().clone();
            let directory = wire.session(&copy).await?.directory;
            let wanted = fork.cwd.to_string_lossy();
            if !conversation::same_directory(&directory, &wanted) {
                wire.relocate(&copy, &wanted).await?;
            }
            scratch.keep();
            Ok(Saved { native_id: copy.to_string(), state: None, cwd: fork.cwd })
        })
    }

    fn complete(&self, request: OneShot) -> Later<'_, Result<String>> {
        Box::pin(async move {
            tokio::time::timeout(request.limit, self.run_once(&request)).await.unwrap_or_else(|_| {
                Err(Error::timeout("OpenCode did not answer in time.").code("one-shot-timeout"))
            })
        })
    }

    fn shutdown(&self) -> Later<'_, ()> {
        Box::pin(self.hub.close())
    }
}

/// Parse a reply, away from the async threads when it is large.
async fn blocking<T: Send + 'static>(
    body: Bytes,
    parse: impl FnOnce(&[u8]) -> serde_json::Result<T> + Send + 'static,
) -> http::Reply<T> {
    let parsed = if body.len() > 256 * 1024 {
        let task = tokio::task::spawn_blocking(move || parse(&body));
        task.await.map_err(|error| {
            let error = Error::internal("A reply could not be read.").source_error(error);
            http::Failure::Lost(error)
        })?
    } else {
        parse(&body)
    };
    parsed.map_err(|error| {
        let error = Error::internal("OpenCode sent an unexpected reply.").source_error(error);
        http::Failure::Lost(error)
    })
}
