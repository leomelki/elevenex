//! The service: finding feeds and reading from them.

use crate::{
    context::{Catalogs, Context, Limits},
    feed::{self, Cursor, Ending, Feed, Lease, Page, Viewer, archived, blank, exchange_of, window},
    ports::{Changes, MediaFiles},
    reuse::Known,
    transcript::Transcript,
    window::{Edge, OPENING, PAGE},
};
use base::{Bus, Error, Life, Result, SessionId, TaskId};
use harness::Harness;
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use session::{Sessions, Workplace};
use std::{path::PathBuf, sync::Arc};

pub struct Options {
    pub sessions: Sessions,
    pub bus: Bus,
    pub life: Life,
    /// The same as `sessions` has, in the same order.
    pub harnesses: Vec<Arc<dyn Harness>>,
    pub workplace: Arc<dyn Workplace>,
    pub changes: Arc<dyn Changes>,
    pub media: Arc<dyn MediaFiles>,
    /// Where files that people attach are kept, as `files::Attachments` names
    /// them in prompts: absolute and without links. More than one if messages
    /// were written while they were kept somewhere else.
    pub uploads: Vec<PathBuf>,
    pub limits: Limits,
}

/// Conversations as the desktop shows them. Cheap to clone.
#[derive(Clone)]
pub struct Chat(pub(crate) Arc<Inner>);

pub(crate) struct Inner {
    pub context: Arc<Context>,
    /// Every conversation in use, those used last at the end.
    feeds: Mutex<Vec<Arc<Feed>>>,
}

impl Chat {
    pub fn new(options: Options) -> Self {
        let context = Context {
            sessions: options.sessions,
            bus: options.bus,
            life: options.life.child(),
            harnesses: options.harnesses,
            workplace: options.workplace,
            changes: options.changes,
            media: options.media,
            uploads: options.uploads,
            limits: options.limits,
            catalogs: Catalogs::default(),
        };
        Self(Arc::new(Inner { context: Arc::new(context), feeds: Mutex::default() }))
    }

    /// The end of a conversation, with as much before it as opens quickly.
    /// `known` describes the rows that the reader still has, as the desktop
    /// writes it; they are named instead of sent.
    pub async fn open(
        &self,
        task: TaskId,
        session: SessionId,
        known: Option<&str>,
    ) -> Result<Page> {
        let known = known.map(Known::parse).transpose()?;
        let feed = self.feed(task, session, true).await?;
        let opened = window(self.context(), &feed, Edge::End, OPENING).await?;
        Ok(opened.page(blank(task, session), true, known.as_ref()).0)
    }

    /// The rows before the first one a reader has, by its id.
    pub async fn before(&self, task: TaskId, session: SessionId, item: &str) -> Result<Page> {
        self.page(task, session, item, |view, at, is_mark| {
            Edge::Before(if is_mark { view.exchange_end(at) } else { at })
        })
        .await
    }

    /// The rows after the last one a reader has. For a folded turn that is the
    /// id it ends with.
    pub async fn after(&self, task: TaskId, session: SessionId, item: &str) -> Result<Page> {
        self.page(task, session, item, |view, at, is_mark| {
            Edge::From(if is_mark { view.exchange_end(at) } else { at + 1 })
        })
        .await
    }

    async fn page(
        &self,
        task: TaskId,
        session: SessionId,
        item: &str,
        edge: impl Fn(&Transcript, usize, bool) -> Edge,
    ) -> Result<Page> {
        let feed = self.feed(task, session, false).await?;
        let edge = {
            let shown = feed.shown.lock();
            let (view, id) = (shown.model.view(), exchange_of(item));
            view.position(id).map(|at| edge(view, at, id.len() < item.len()))
        };
        let edge = edge.ok_or_else(|| {
            Error::invalid("History changed. Return to the latest messages.").code("history-moved")
        })?;
        let opened = window(self.context(), &feed, edge, PAGE).await?;
        let (page, _) = opened.page(blank(task, session), false, None);
        Ok(Page { reset: false, ..page })
    }

    /// Follow a conversation from a cursor, or from an opening.
    pub async fn watch(
        &self,
        task: TaskId,
        session: SessionId,
        after: Option<&str>,
        known: Option<&str>,
    ) -> Result<Viewer> {
        let after = after.map(str::parse::<Cursor>).transpose()?;
        let known = known.map(Known::parse).transpose()?;
        let feed = self.feed(task, session, after.is_none()).await?;
        if feed.shown.lock().archived {
            return Err(archived());
        }
        Ok(Viewer::new(self.context().clone(), feed, task, after, known))
    }

    /// Everything that was said and done, saved or not.
    pub async fn transcript(&self, session: SessionId) -> Result<Transcript> {
        let feed = self.lease(session);
        feed.ready(true).await?;
        Ok(feed.shown.lock().model.view().clone())
    }

    pub(crate) fn context(&self) -> &Arc<Context> {
        &self.0.context
    }

    /// The feed of a conversation of this task, ready to read.
    pub(crate) async fn feed(
        &self,
        task: TaskId,
        session: SessionId,
        latest: bool,
    ) -> Result<Lease> {
        let feed = self.lease(session);
        feed.ready(latest).await?;
        feed.shown.lock().check(task)?;
        Ok(feed)
    }

    fn lease(&self, session: SessionId) -> Lease {
        let mut feeds = self.0.feeds.lock();
        if let Some(at) = feeds.iter().position(|feed| feed.session == session && !feed.is_over()) {
            let feed = feeds.remove(at);
            feeds.push(feed.clone());
            return feed.lease();
        }
        let (feed, asks) = Feed::new(session);
        feeds.push(feed.clone());
        make_room(&feeds, self.context().limits.idle_history);
        let lease = feed.lease();
        let inner = self.0.clone();
        let retire = move |feed: &Arc<Feed>| {
            // Under the lock that hands out leases, so nobody gets a dead one.
            let mut feeds = inner.feeds.lock();
            let unused = !feed.is_used();
            if unused {
                feeds.retain(|known| !Arc::ptr_eq(known, feed));
            }
            unused
        };
        let (context, inner) = (self.context().clone(), self.0.clone());
        let ending = Ending::new(feed.clone());
        self.context().life.spawn(async move {
            feed::start(context, ending, asks, retire).await;
            inner.feeds.lock().retain(|known| !Arc::ptr_eq(known, &feed));
        });
        lease
    }

    /// Bytes of history held for each conversation in use.
    pub fn held(&self) -> FxHashMap<SessionId, usize> {
        self.0.feeds.lock().iter().map(|feed| (feed.session, feed.weight())).collect()
    }
}

/// Let go of conversations nobody reads, oldest first, until the rest is small
/// enough.
fn make_room(feeds: &[Arc<Feed>], limit: usize) {
    let idle = feeds.iter().filter(|feed| !feed.is_used());
    let mut held: usize = idle.clone().map(|feed| feed.weight()).sum();
    for feed in idle {
        if held <= limit {
            return;
        }
        held -= feed.weight();
        feed.dismissed.notify_one();
    }
}
