//! From one message to a lead at work, on a machine where nothing was set up.
//!
//! ```text
//!  POST ─► which repository ─► task + message ─► conversation ─► receipt
//!                                    │
//!          workspace ready, files in ▼
//!                                 keeper ─► Leads::run ─► the conversation has it
//! ```
//!
//! The receipt says where the work will be. From then on the engine holds the
//! message: the window can close, and the engine can restart.

mod keeper;
mod offer;
mod places;
mod request;

pub use places::places;
pub use request::{Receipt, Request};

use crate::leads::Leads;
use base::{Bus, Error, Flight, Life, Result, SessionId, TaskId};
use chat::Chat;
use files::Attachments;
use harness::{Harness, Selection};
use parking_lot::Mutex;
use request::Agent;
use rustc_hash::FxHashSet;
use serde::{Deserialize, Serialize};
use session::{ListQuery, New, Sessions, View};
use std::sync::Arc;
use store::Store;
use work::{NewStart, NewTask, StartWith, Started, Wanted, Work};

pub struct Options {
    pub store: Store,
    pub bus: Bus,
    /// Ends before the conversations do, so that what closing interrupts goes
    /// on at the next start instead of failing.
    pub life: Life,
    pub work: Work,
    pub sessions: Sessions,
    pub chat: Chat,
    pub leads: Leads,
    pub attachments: Attachments,
    pub harnesses: Vec<Arc<dyn Harness>>,
}

#[derive(Clone)]
pub struct Starts(Arc<Inner>);

struct Inner {
    options: Options,
    /// Requests being answered, by their id. Each with the digest of its content.
    running: Flight<String, (String, Receipt)>,
    catalogs: Flight<String, offer::Models>,
    /// Tasks whose message somebody here looks after.
    kept: Mutex<FxHashSet<TaskId>>,
}

/// What the conversation is set to, saved with the message: the engine can stop
/// before there is a conversation.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct Chosen {
    /// `None` leaves everything to the defaults.
    harness: Option<String>,
    selection: Option<Selection>,
    permission_mode: Option<String>,
}

impl Starts {
    pub fn new(mut options: Options) -> Self {
        options.life = options.life.child();
        Self(Arc::new(Inner {
            options,
            running: Flight::new(),
            catalogs: Flight::new(),
            kept: Mutex::default(),
        }))
    }

    /// Look after the messages that an earlier run still held. Leads have to
    /// know by now what became of their own requests in that run.
    pub async fn resume(&self) -> Result<()> {
        for task in self.0.options.work.held_starts().await? {
            self.keep(task);
        }
        Ok(())
    }

    /// Accept a message. Goes on without whoever asked, who may ask again with
    /// the same id.
    pub async fn begin(&self, request: Request) -> Result<Receipt> {
        request.check()?;
        let digest = request.digest()?;
        let (starts, key, wanted) = (self.clone(), request.request_id.clone(), digest.clone());
        let made = self.0.options.life.spawn(async move {
            let maker = starts.clone();
            let make = move || async move {
                let receipt = Box::pin(maker.make(&request, &digest)).await?;
                Ok((digest, receipt))
            };
            starts.0.running.run(key, make).await
        });
        let made = made.await.map_err(|error| {
            Error::internal("Starting stopped unexpectedly.").source_error(error)
        })?;
        let closing = || Error::unavailable("Elevenex is closing.").code("closing");
        let (digest, receipt) = made.ok_or_else(closing)??;
        if digest != wanted {
            return Err(Error::conflict("This request id was already used for another message.")
                .code("request-reused"));
        }
        Ok(receipt)
    }

    async fn make(&self, request: &Request, digest: &str) -> Result<Receipt> {
        let Options { work, .. } = &self.0.options;
        let id = &request.request_id;
        if let Some(known) = work.started(id, digest).await? {
            return self.receipt(known).await;
        }
        // Before anything is made that could not be used.
        let chosen = self.chosen(request).await?;
        let wanted = Wanted {
            project: request.project_id,
            paths: request.paths.clone().unwrap_or_default(),
            text: request.text.clone(),
        };
        let home = Box::pin(work.home_for(wanted)).await?;
        let task = NewTask {
            repo: home.repo,
            name: request.title(),
            start: StartWith::NewBranch { name: None, base: None },
            request_id: id.clone(),
            creator: None,
            temporary: false,
            draft: String::new(),
        };
        let message = NewStart {
            digest: digest.to_owned(),
            text: request.text.clone(),
            files: serde_json::to_string(&request.files)?,
            agent: serde_json::to_string(&chosen)?,
        };
        let task = work.accept_start(task, message).await?;
        let known = work.started(id, digest).await?;
        let known = known.ok_or_else(|| {
            Error::internal("The message was not saved.").code(format!("no-start-{}", task.id))
        })?;
        self.receipt(known).await
    }

    /// Complete what a request made. The same answer each time.
    async fn receipt(&self, known: Started) -> Result<Receipt> {
        let session = match known.session {
            Some(session) => session,
            None => self.converse(known.task).await?,
        };
        self.keep(known.task);
        Ok(Receipt { task: known.task, session, project: known.project, repo: known.repo })
    }

    /// The conversation for a held message, made if there is none.
    async fn converse(&self, task: TaskId) -> Result<SessionId> {
        let Options { work, sessions, life, .. } = &self.0.options;
        let roots = ListQuery { task, view: View::Roots, cursor: None, limit: 1 };
        let session = match sessions.list(roots).await?.rows.first() {
            Some(row) => row.id,
            None => {
                let held = work.held_start(task).await?;
                let agent = held.map(|held| held.agent).unwrap_or_else(|| "{}".into());
                let Chosen { harness, selection, permission_mode } = serde_json::from_str(&agent)?;
                let new = New { task, name: None, harness, selection, parent: None };
                sessions.create_ahead(new, permission_mode).await?.id
            }
        };
        work.attach_start(task, session).await?;
        // Ask the agent now what it offers, so that nobody waits for that later.
        let sessions = sessions.clone();
        life.spawn(async move { drop(sessions.check_choice(session).await) });
        Ok(session)
    }

    /// What was chosen for the agent. A preset is looked up now, because it can
    /// be changed or deleted before the message is sent.
    async fn chosen(&self, request: &Request) -> Result<Chosen> {
        let sessions = &self.0.options.sessions;
        let chosen = match (&request.agent, &request.preset) {
            (Some(Agent { provider, model, reasoning, fast, permission_mode }), _) => Chosen {
                harness: Some(provider.clone()),
                selection: Some(Selection {
                    model: model.clone(),
                    effort: reasoning.clone(),
                    fast: *fast,
                }),
                permission_mode: permission_mode.clone(),
            },
            (None, Some(id)) => {
                let presets = sessions.presets().await?.value;
                let preset = presets.get(id).cloned().ok_or_else(|| {
                    Error::not_found("This preset no longer exists.").code("no-preset")
                })?;
                Chosen {
                    harness: Some(preset.harness),
                    selection: Some(preset.selection),
                    permission_mode: None,
                }
            }
            (None, None) => Chosen::default(),
        };
        if let (Some(harness), Some(selection)) = (&chosen.harness, &chosen.selection) {
            sessions.check_ahead(harness, selection, chosen.permission_mode.as_deref())?;
        }
        Ok(chosen)
    }
}
