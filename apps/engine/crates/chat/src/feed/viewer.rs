//! One reader of a conversation, and what it is sent.

use super::{Cursor, Feed, Lease, News, Shape, Since, Status, changes_row, gone, projector};
use crate::{
    changes::summary,
    context::Context,
    project::{Projector, limited},
    reuse::{Known, Reuse},
    row::{Cache, Row},
    window::{Edge, Limits, OPENING, PAGE, Painter, Window, draw},
    wire::{Kind, Record},
};
use base::{Context as _, Error, Result, SessionId, TaskId};
use harness::ItemId;
use serde::Serialize;
use serde_json::value::{RawValue, to_raw_value};
use std::sync::Arc;
use tokio::{sync::watch, task::spawn_blocking};

/// `SessionChatPage`: a stretch of a conversation, or what is new in it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub task_id: TaskId,
    pub session_id: SessionId,
    /// Go on from here.
    pub cursor: String,
    /// `items` replaces what the reader has.
    pub reset: bool,
    pub items: Vec<Arc<RawValue>>,
    pub events: Vec<Event>,
    pub before: Option<ItemId>,
    pub next: Option<ItemId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub leading_prompt: Option<Option<Arc<RawValue>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<Arc<RawValue>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_version: Option<u8>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub reuse: Vec<Reuse>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Event {
    /// Replace the row with this id, or add it at the end.
    Item { item: Arc<RawValue> },
    /// Add to the text of a row.
    Delta { id: ItemId, text: String },
}

/// `SessionChatStreamPage`: one event of the stream. Its id is `page.cursor`.
#[derive(Clone, Debug, Serialize)]
pub struct Update {
    pub after: Option<String>,
    pub page: Page,
}

/// How much one update may weigh before it is quicker to send a page.
const UPDATE: usize = 1 << 20;

pub struct Viewer {
    context: Arc<Context>,
    lease: Lease,
    status: watch::Receiver<Status>,
    task: TaskId,
    cursor: Option<Cursor>,
    /// As it was given to us, to say what an update follows.
    after: Option<String>,
    /// The state the reader has. `None` until it was sent once.
    state: Option<Arc<RawValue>>,
    /// Sent as an opening, for which the reader may have rows already.
    opening: bool,
    known: Option<Known>,
}

impl Viewer {
    pub fn new(
        context: Arc<Context>,
        lease: Lease,
        task: TaskId,
        after: Option<Cursor>,
        known: Option<Known>,
    ) -> Self {
        Self {
            status: lease.status.subscribe(),
            context,
            lease,
            task,
            opening: after.is_none(),
            after: after.as_ref().map(ToString::to_string),
            cursor: after,
            state: None,
            known,
        }
    }

    /// The next update, made when it is asked for from everything that happened
    /// since the last one. Safe to drop and call again: nothing is lost.
    ///
    /// Ends with an error when the conversation is deleted or the engine stops,
    /// and with the code `archived` when it was archived.
    pub async fn next(&mut self) -> Result<Update> {
        loop {
            // Marked as seen before looking, so that no news falls in between.
            if let Status::Over(error) = &*self.status.borrow_and_update() {
                return Err(error.duplicate());
            }
            if let Some(update) = self.update().await? {
                return Ok(update);
            }
            self.status.changed().await.map_err(|_| gone())?;
        }
    }

    async fn update(&mut self) -> Result<Option<Update>> {
        let feed = Arc::clone(&*self.lease);
        let (news, state, setting) = {
            let shown = &mut *feed.shown.lock();
            if shown.archived {
                return Err(archived());
            }
            let news = match &self.cursor {
                Some(cursor) => match shown.model.since(cursor) {
                    (Since::News(news), at) => {
                        let known = self.state.as_ref();
                        let same = known.is_some_and(|known| Arc::ptr_eq(known, &shown.state));
                        if news.is_empty() && same {
                            return Ok(None);
                        }
                        // A reader never gets the same position twice.
                        let at = if at > cursor.at { at } else { shown.model.after(cursor.at) };
                        Some((news, !same, Cursor { at, ..cursor.clone() }))
                    }
                    (Since::Lost, _) => {
                        if cursor.feed == *shown.model.feed() {
                            shown.model.after(cursor.at);
                        }
                        None
                    }
                },
                None => None,
            };
            (news, shown.state.clone(), shown.setting()?.clone())
        };
        let mut found = None;
        if let Some((news, new_state, cursor)) = news {
            let events = {
                let project = projector(&self.context, &setting);
                let rows = &mut *feed.rows.lock();
                let event = |news| event(project, rows, news);
                news.into_iter().map(event).collect::<Result<Vec<_>>>()?
            };
            if events.iter().map(Event::bytes).sum::<usize>() <= UPDATE {
                let page = Page {
                    cursor: cursor.to_string(),
                    reset: false,
                    events,
                    state: new_state.then(|| state.clone()),
                    ..self.blank()
                };
                found = Some((page, cursor));
            }
        }
        let (page, cursor) = match found {
            Some(found) => found,
            None => self.open(&feed).await?,
        };
        let state = page.state.clone();
        let update = Update { after: self.after.replace(page.cursor.clone()), page };
        self.cursor = Some(cursor);
        self.state = state.or(self.state.take());
        self.opening = false;
        self.known = None;
        Ok(Some(update))
    }

    async fn open(&self, feed: &Arc<Feed>) -> Result<(Page, Cursor)> {
        let limits = if self.opening { OPENING } else { PAGE };
        let opened = window(&self.context, feed, Edge::End, limits).await?;
        Ok(opened.page(self.blank(), self.opening, self.known.as_ref()))
    }

    fn blank(&self) -> Page {
        blank(self.task, self.lease.session)
    }
}

pub fn blank(task_id: TaskId, session_id: SessionId) -> Page {
    Page {
        task_id,
        session_id,
        cursor: String::new(),
        reset: true,
        items: vec![],
        events: vec![],
        before: None,
        next: None,
        leading_prompt: None,
        state: None,
        cache_version: None,
        reuse: vec![],
    }
}

pub fn archived() -> Error {
    Error::conflict("This conversation was archived.").code("archived")
}

/// A window with the state it was drawn under.
pub struct Opened {
    pub window: Window,
    state: Arc<RawValue>,
    cursor: Cursor,
}

impl Opened {
    pub fn page(self, blank: Page, opening: bool, known: Option<&Known>) -> (Page, Cursor) {
        let Window { rows, leading, before, after, .. } = self.window;
        let (rows, reuse) = match known.filter(|_| opening) {
            Some(known) => known.compare(&rows),
            None => (rows, vec![]),
        };
        let json = |row: Arc<Row>| row.json.clone();
        let page = Page {
            cursor: self.cursor.to_string(),
            items: rows.into_iter().map(json).collect(),
            before,
            next: after,
            leading_prompt: Some(leading.map(json)),
            state: Some(self.state),
            cache_version: opening.then_some(1),
            reuse,
            ..blank
        };
        (page, self.cursor)
    }
}

/// Draw a window of what the feed shows right now.
pub async fn window(
    context: &Arc<Context>,
    feed: &Arc<Feed>,
    edge: Edge,
    limits: Limits,
) -> Result<Opened> {
    let (frame, moment, state, setting) = {
        let shown = &mut *feed.shown.lock();
        let (frame, moment) = shown.model.frame();
        (frame, moment, shown.state.clone(), shown.setting()?.clone())
    };
    let (context, feed) = (context.clone(), feed.clone());
    let draw = move || {
        let project = projector(&context, &setting);
        let cache = &mut *feed.rows.lock();
        let window = Painter { project, frame: &frame, cache }.window(edge, limits)?;
        let shape = Shape { open: window.open, folded: window.folded };
        let cursor = feed.shown.lock().model.opened(moment, shape);
        Ok(Opened { window, state, cursor })
    };
    spawn_blocking(draw)
        .await
        .context(base::Kind::Internal, "The conversation could not be drawn.")?
}

fn event(project: Projector<'_>, rows: &mut Cache, news: News) -> Result<Event> {
    Ok(match news {
        News::Row { item, peer } => {
            Event::Item { item: draw(project, rows, &item, peer.as_ref())?.json.clone() }
        }
        News::Text { id, more } => Event::Delta { id, text: more },
        News::Changes { start, at, net, edits } => {
            let changes = summary(project, Some(net), edits.into_iter());
            let record = Record {
                changes: changes.map(|changes| limited(changes, 200)),
                id: changes_row(&start),
                kind: Kind::System,
                timestamp: at,
                ..Record::default()
            };
            Event::Item { item: to_raw_value(&record)?.into() }
        }
    })
}

impl Event {
    fn bytes(&self) -> usize {
        match self {
            Self::Item { item } => item.get().len(),
            Self::Delta { text, .. } => text.len(),
        }
    }
}
