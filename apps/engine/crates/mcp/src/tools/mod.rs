//! The tools themselves, by what they are about.

mod artefacts;
mod changes;
mod delegation;
mod finish;
pub(crate) mod inbox;
mod person;
mod projects;
mod sessions;
mod shape;
mod tasks;
mod terminals;
mod transcript;
mod waiting;

use crate::{once::Once, tool::Tool};
use base::{Error, Life, Result, SessionId, digest_hex};
use harness::Harness;
use person::Authority;
pub use person::may_run;
use std::{sync::Arc, time::Duration};

pub(crate) struct Engine {
    pub life: Life,
    pub git: git::Git,
    pub work: work::Work,
    pub sessions: session::Sessions,
    pub chat: chat::Chat,
    pub reviews: review::Reviews,
    pub terminals: term::Terminals,
    pub artefacts: files::Artefacts,
    pub harnesses: Vec<Arc<dyn Harness>>,
    /// Conversations made on request, see [`Once`].
    pub made: Once<SessionId>,
}

impl Engine {
    fn harness(&self, id: &str) -> Result<&Arc<dyn Harness>> {
        self.harnesses.iter().find(|harness| harness.info().id == id).ok_or_else(|| {
            let ids: Vec<&str> = self.harnesses.iter().map(|harness| harness.info().id).collect();
            crate::args::wrong(format!("`harness` must be one of {}.", ids.join(", ")))
        })
    }
}

pub(crate) fn all() -> Vec<Tool> {
    let sets = [
        projects::tools(),
        tasks::tools(),
        finish::tools(),
        delegation::tools(),
        waiting::tools(),
        sessions::tools(),
        transcript::tools(),
        terminals::tools(),
        artefacts::tools(),
        changes::tools(),
    ];
    sets.into_iter().flatten().collect()
}

/// The longest one call may wait. Codex gives up after 660 seconds whatever it
/// hears in the meantime.
type Seconds = crate::args::Within<0, 600>;

fn seconds(asked: Option<Seconds>, otherwise: u64) -> Duration {
    Duration::from_secs(asked.map_or(otherwise, |seconds| seconds.0))
}

/// The conversation that calls, and everything it can reach.
#[derive(Clone)]
pub(crate) struct Me {
    pub engine: Arc<Engine>,
    pub id: SessionId,
}

impl Me {
    async fn row(&self) -> Result<session::Row> {
        self.engine.sessions.row(self.id).await
    }

    pub async fn authority(&self) -> Result<Authority> {
        let now = self.engine.sessions.snapshot(self.id).await?;
        Ok(Authority::of(&now, self.engine.harness(&now.harness)?.info()))
    }

    /// Do something with several steps to its end, also when nobody waits for
    /// the reply any more.
    async fn carry_out<T: Send + 'static>(
        &self,
        work: impl Future<Output = Result<T>> + Send + 'static,
    ) -> Result<T> {
        match self.engine.life.spawn(work).await {
            Ok(Some(outcome)) => outcome,
            Ok(None) => Err(Error::unavailable("Elevenex is closing.").code("closing")),
            Err(error) => {
                Err(Error::internal("This stopped unexpectedly. Look before you try it again.")
                    .source_error(error))
            }
        }
    }

    /// A request id as services that know nothing of conversations take it: two
    /// agents may well choose the same word.
    fn request(&self, id: &str) -> Result<String> {
        check_request(id)?;
        Ok(format!("{}:{}", self.id, &digest_hex([id.as_bytes()])[..32]))
    }
}

fn check_request(id: &str) -> Result<()> {
    let fine = (1..=128).contains(&id.len()) && !id.trim().is_empty();
    fine.then_some(())
        .ok_or_else(|| crate::args::wrong("`requestId` must have 1 to 128 characters.".into()))
}

const REQUEST: &str = "Any id. Repeat it with the same arguments if the reply was lost.";
