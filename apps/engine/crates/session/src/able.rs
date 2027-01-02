//! Which agent can answer, as far as anybody knows without waiting.
//!
//! Only asked while nobody has chosen or used an agent: then the first one in the menu may be
//! signed out, and a conversation with it would fail. What an agent says is kept, and asking
//! goes on in the background, so a slow one holds nobody up.

use base::{Life, Result};
use harness::{Catalog, Harness};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use std::{sync::Arc, time::Duration};
use tokio::{sync::watch, time::Instant};

/// For those that answer at once.
const AT_ONCE: Duration = Duration::from_millis(50);
/// Somebody may sign in meanwhile.
const AGAIN: Duration = Duration::from_secs(20);

#[derive(Clone, Copy, PartialEq, Eq)]
enum Word {
    Asked,
    Able,
    Unable(Instant),
}

pub(crate) struct Able {
    words: Arc<Mutex<FxHashMap<&'static str, Word>>>,
    heard: watch::Sender<()>,
}

impl Default for Able {
    fn default() -> Self {
        Self { words: Arc::default(), heard: watch::channel(()).0 }
    }
}

impl Able {
    /// The first of these, in this order, that is known to be able to answer. `None` if none is
    /// known by now.
    pub async fn first(&self, life: &Life, agents: &[Arc<dyn Harness>]) -> Option<&'static str> {
        let mut heard = self.heard.subscribe();
        for agent in agents {
            self.ask(life, agent);
        }
        let settled = async { while !self.is_settled(agents) && heard.changed().await.is_ok() {} };
        // What is known after that counts, also if somebody in front has not answered.
        drop(tokio::time::timeout(AT_ONCE, settled).await);
        let words = self.words.lock();
        let is_able = |id: &&'static str| words.get(id) == Some(&Word::Able);
        agents.iter().map(|agent| agent.info().id).find(is_able)
    }

    /// Whether nobody who has not answered yet comes before the first one who can.
    fn is_settled(&self, agents: &[Arc<dyn Harness>]) -> bool {
        let words = self.words.lock();
        let mut known = agents.iter().map(|agent| words.get(agent.info().id));
        known.find(|word| !matches!(word, Some(Word::Unable(_)))) != Some(Some(&Word::Asked))
    }

    fn ask(&self, life: &Life, agent: &Arc<dyn Harness>) {
        let id = agent.info().id;
        {
            let mut words = self.words.lock();
            match words.get(id) {
                Some(Word::Asked | Word::Able) => return,
                Some(Word::Unable(at)) if at.elapsed() < AGAIN => return,
                _ => words.insert(id, Word::Asked),
            };
        }
        let (agent, words, heard) = (agent.clone(), self.words.clone(), self.heard.clone());
        life.spawn(async move {
            let word = match can_answer(&agent.catalog(false).await) {
                true => Word::Able,
                false => Word::Unable(Instant::now()),
            };
            words.lock().insert(id, word);
            heard.send_replace(());
        });
    }
}

fn can_answer(catalog: &Result<Arc<Catalog>>) -> bool {
    catalog.as_ref().is_ok_and(|catalog| catalog.unavailable.is_none())
}
