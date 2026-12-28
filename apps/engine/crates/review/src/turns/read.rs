//! Reading back what turns changed.

use super::{Turns, record};
use crate::{
    changes::{
        Changes, ChangesPage, ChangesRead, Content, Source, Summary, content, join, revision,
    },
    reported::Reported,
};
use base::{Result, SessionId};
use harness::ItemId;

impl Turns {
    /// What is known of each turn. A turn is given by the items its runs began
    /// with: usually one, and more where the agent went on by itself. `None`
    /// if nothing was recorded, for example because it still runs.
    pub async fn captured(
        &self,
        session: SessionId,
        turns: Vec<Vec<ItemId>>,
    ) -> Result<Vec<Option<Captured>>> {
        let read = move |db: &store::Connection| {
            turns.iter().map(|runs| find(db, session, runs)).collect()
        };
        self.0.store.read(read).await
    }

    /// Every finished turn on record, by the item it began with, oldest first.
    /// [`Topic::Changes`](base::Topic::Changes) announces a new one.
    pub async fn recorded(&self, session: SessionId) -> Result<Vec<(ItemId, Captured)>> {
        self.0.store.read(move |db| record::all(db, session)).await
    }

    /// One page of a turn's changes, and the lines of one file. Without a
    /// record of the checkout it shows what the agent reported, and says so.
    pub async fn page(
        &self,
        session: SessionId,
        turn: &str,
        runs: Vec<ItemId>,
        reported: &Reported,
        read: &ChangesRead,
    ) -> Result<ChangesPage> {
        let (kind, changes, version) = match read.source {
            Source::Provider => ("provider", reported.changes.clone(), Vec::new()),
            Source::Net => {
                let mut captured = self.0.store.read(move |db| find(db, session, &runs)).await?;
                let version =
                    captured.as_mut().map(|c| std::mem::take(&mut c.version)).unwrap_or_default();
                ("net", Captured::with(captured, reported), version)
            }
        };
        let (conversation, digest) = (session.to_string(), &reported.digest);
        let parts = [conversation.as_bytes(), turn.as_bytes(), &version, digest.as_bytes()];
        let revision = revision(kind, parts);
        let plan = changes.page(turn, revision, read)?;
        let mut page = plan.page;
        page.summary.sources = reported.sources();
        if let Some((path, details)) = plan.chosen {
            let from = read.line_offset;
            let lines = move |db: &store::Connection| {
                let text = record::read(db, &details.patches)?;
                Ok::<Content, store::Fault>(content(path, &text, details.note.as_deref(), from))
            };
            page.content = Some(self.0.store.read(lines).await?);
        }
        Ok(page)
    }
}

/// What the checkout says about a turn.
#[derive(Clone, Debug)]
pub struct Captured {
    /// `None` when it is not known; the notice says why.
    pub(super) changes: Option<Changes>,
    pub(super) notice: Option<String>,
    /// Row id and time of each run, in order.
    pub(super) version: Vec<u8>,
}

impl Captured {
    /// Whether the checkout was compared. If not, the notice says why.
    pub fn is_known(&self) -> bool {
        self.changes.is_some()
    }

    /// What to show with the turn. `reported` fills in where the checkout was
    /// not compared, and adds files outside it.
    pub fn summary(captured: Option<Self>, reported: &Reported) -> Option<Summary> {
        if captured.is_none() && reported.is_empty() {
            return None;
        }
        let mut summary = Self::with(captured, reported).summary(0);
        summary.sources = reported.sources();
        Some(summary)
    }

    fn with(captured: Option<Self>, reported: &Reported) -> Changes {
        match captured {
            Some(Self { changes: Some(changes), .. }) => changes.then(reported.elsewhere()),
            Some(Self { changes: None, notice, .. }) => {
                let changes = reported.changes.clone();
                Changes { notice: join(notice, changes.notice.clone()), ..changes }
            }
            None => reported.changes.clone(),
        }
    }
}

fn find(
    db: &store::Connection,
    session: SessionId,
    runs: &[ItemId],
) -> store::Outcome<Option<Captured>> {
    let mut all: Option<Captured> = None;
    for run in runs {
        let Some(run) = record::find(db, session, run)? else { continue };
        if let Some(before) = &mut all {
            // Without one of the runs the whole is not known.
            before.changes = before.changes.take().zip(run.changes).map(|(a, b)| a.then(b));
            before.notice = join(before.notice.take(), run.notice);
            before.version.extend(run.version);
        } else {
            all = Some(run);
        }
    }
    Ok(all)
}
