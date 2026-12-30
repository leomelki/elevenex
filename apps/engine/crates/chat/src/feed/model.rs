//! The current transcript of one conversation, and what changed in it lately.
//!
//! Readers keep a cursor and ask what is new. Nothing is queued for them: the
//! answer is worked out from a short log when they ask, so a slow reader costs
//! nothing and gets one update for everything it missed.
//!
//! # What a reader can be sent
//!
//! The desktop can replace a row, add one at the end, and add to a text. It
//! cannot remove or insert, and it cannot change a turn that it holds folded. So
//! a cursor also names a [`Shape`]: from which item on that reader has single
//! rows. A change it cannot be sent, or that the log no longer has, gets it a
//! new opening.

use crate::{
    changes::{TurnChanges, edits, recorded},
    ports::{Edit, TurnChange},
    project::starts,
    transcript::{Links, Places, Transcript},
    window::Frame,
    wire::ROW_TEXT,
};
use base::{Error, Millis, Result, utf16_len};
use harness::{Body, Item, ItemId, Timeline};
use rustc_hash::FxHashMap;
use session::{Anchor, Change, Entry};
use std::{collections::VecDeque, fmt, str::FromStr, sync::Arc};

const LOG: usize = 4096;
const SHAPES: usize = 64;
/// Rows one update may touch. More than this is quicker to send as a page.
const ROWS: usize = 80;
/// What one delta may add, in UTF-16 units.
const DELTA: usize = 16_000;
/// A text that no longer fits its row is announced again after growing so much.
const GROWTH: usize = 4_000;

/// Where a reader is. As text: `feed:position:shape`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Cursor {
    pub feed: Arc<str>,
    pub at: u64,
    pub shape: u64,
}
impl fmt::Display for Cursor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}:{}", self.feed, self.at, self.shape)
    }
}
impl FromStr for Cursor {
    type Err = Error;
    fn from_str(text: &str) -> Result<Self> {
        let number = |digits: &str| {
            let valid =
                (1..=12).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit());
            valid.then(|| digits.parse().ok()).flatten()
        };
        let read = || {
            let mut parts = text.split(':');
            let feed = parts.next().filter(|feed| {
                feed.len() == 36
                    && feed.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
            })?;
            let (at, shape) = (number(parts.next()?)?, number(parts.next()?)?);
            parts.next().is_none().then(|| Self { feed: feed.into(), at, shape })
        };
        read().ok_or_else(|| Error::invalid("Invalid conversation cursor."))
    }
}

/// What a reader holds after an opening.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Shape {
    /// It has every item from here on as a row of its own.
    pub open: usize,
    /// The row before that is a folded turn, so nothing can be added to it.
    pub folded: bool,
}

/// When a [`Frame`] was taken.
#[derive(Clone, Copy, Debug)]
pub struct Moment {
    at: u64,
    breaks: u64,
}

/// How the running turn relates to the transcript.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Running {
    #[default]
    No,
    /// A prompt is with the agent and has not appeared yet.
    Awaited,
    /// The turn began with this item.
    From(ItemId),
    /// The agent began by itself, which goes on with the last exchange.
    ByItself,
}

/// Something new for one reader, in terms the desktop can apply.
#[derive(Clone, Debug)]
pub enum News {
    Row {
        item: Arc<Item>,
        peer: Option<Arc<Item>>,
    },
    Text {
        id: ItemId,
        more: String,
    },
    /// Files changed by the exchange that begins with `start`.
    Changes {
        start: ItemId,
        at: Millis,
        net: TurnChange,
        edits: Vec<Edit>,
    },
}

#[derive(Debug)]
pub enum Since {
    /// In order, each item at most once.
    News(Vec<News>),
    /// It has to start from an opening.
    Lost,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Touch {
    Row(usize),
    /// The text of this item grew from so many bytes.
    Text(usize, usize),
    Changes(usize),
    /// Only the state of the conversation, or nothing at all.
    Other,
}

pub struct Model {
    feed: Arc<str>,
    view: Transcript,
    /// Where items are in saved history, and in the part of `view` after it.
    saved: Places,
    later: FxHashMap<ItemId, usize>,
    links: Links,
    /// The last item that opens an exchange.
    last_start: Option<usize>,
    running: Running,
    changes: Arc<TurnChanges>,
    /// Position after the last entry of the log.
    at: u64,
    log: VecDeque<Touch>,
    /// The highest position any reader was told. Entries after it may merge.
    told: u64,
    shapes: VecDeque<(u64, Shape)>,
    next_shape: u64,
    /// Counts the times that every reader had to start anew.
    breaks: u64,
    /// Counts what makes drawn turns stale, and from where on.
    epoch: u64,
    stale_from: Option<usize>,
    /// Text of this item beyond its row that nobody was told of.
    unsaid: Option<usize>,
    writing: Option<Writing>,
}

/// The text being written, so that its length is not counted again each time.
struct Writing {
    index: usize,
    units: usize,
    /// Length when it was last announced as a whole.
    announced: usize,
}

impl Model {
    pub fn new(feed: Arc<str>) -> Self {
        Self {
            feed,
            view: Transcript::new(Timeline::empty()),
            saved: Places::default(),
            later: FxHashMap::default(),
            links: Links::at(0),
            last_start: None,
            running: Running::No,
            changes: Arc::default(),
            at: 0,
            log: VecDeque::new(),
            told: 0,
            shapes: VecDeque::new(),
            next_shape: 1,
            breaks: 0,
            epoch: 0,
            stale_from: Some(0),
            unsaid: None,
            writing: None,
        }
    }

    pub fn view(&self) -> &Transcript {
        &self.view
    }
    pub fn at(&self) -> u64 {
        self.at
    }
    pub fn feed(&self) -> &Arc<str> {
        &self.feed
    }

    // Changes.

    pub fn apply(&mut self, change: Change) {
        match change {
            Change::Item(entry) => self.put(entry.item),
            Change::Append { id, text } => self.append(&id, &text),
            Change::Remove { id } => {
                if let Some(index) = self.find(&id) {
                    self.stale(index);
                    self.view.remove(index);
                    self.rebuild();
                }
            }
            Change::Prompt { .. } => {}
        }
    }

    fn put(&mut self, item: Arc<Item>) {
        let Some(index) = self.find(&item.id) else {
            let index = self.view.len();
            self.say();
            self.links.add(index, &item);
            if starts(&item) {
                self.last_start = Some(index);
            }
            self.later.insert(item.id.clone(), index);
            self.view.push(item);
            self.touch(index, index);
            return;
        };
        let Some(old) = self.view.get(index) else { return };
        if looks_same(old, &item) {
            return;
        }
        let opens = starts(old) != starts(&item);
        self.stale(index);
        self.links.add(index, &item);
        self.open(index);
        *self.view.get_mut(index) = item;
        self.writing.take_if(|writing| writing.index == index);
        if opens {
            // Exchanges are divided differently now.
            self.rebuild();
        } else {
            self.touch(index, self.view.len());
        }
    }

    fn append(&mut self, id: &str, more: &str) {
        let Some(index) = self.find(id).filter(|_| !more.is_empty()) else { return };
        self.stale(index);
        self.open(index);
        let slot = self.view.get_mut(index);
        let (Body::Assistant { text, .. } | Body::Thinking { text }) =
            &mut Arc::make_mut(slot).body
        else {
            return;
        };
        let from = text.len();
        let known = self.writing.take_if(|writing| writing.index == index);
        let before = known.unwrap_or_else(|| {
            let units = utf16_len(text);
            Writing { index, units, announced: units }
        });
        text.push_str(more);
        let units = before.units + utf16_len(more);
        let mut announced = before.announced;
        if units <= ROW_TEXT {
            announced = units;
            self.log(Touch::Text(index, from));
        } else if before.units <= ROW_TEXT || units - announced >= GROWTH {
            announced = units;
            self.unsaid = None;
            self.log(Touch::Row(index));
        } else {
            self.unsaid = Some(index);
        }
        self.writing = Some(Writing { index, units, announced });
    }

    /// Announce the end of a long text once it is not being written any more.
    fn say(&mut self) {
        if let Some(index) = self.unsaid.take() {
            self.log(Touch::Row(index));
        }
    }

    /// Take over history that was read anew, with the live entries that go with
    /// it.
    pub fn replace(&mut self, saved: Arc<Timeline>, mut live: Vec<Entry>, changes: TurnChanges) {
        // Without live entries nothing has to be found yet.
        if !live.is_empty() {
            self.saved.cover(&saved);
        }
        // We watched where unsaved items were added. What the tail notes about
        // that can point to an item that was reported again since.
        for entry in &mut live {
            if self.saved.get(&entry.item.id).is_none()
                && let Some(&index) = self.later.get(&entry.item.id)
                && let Some(before) = index.checked_sub(1).and_then(|before| self.view.get(before))
            {
                entry.anchor = Anchor::After(before.id.clone());
            }
        }
        let new = Transcript::merge(saved, &live, &self.saved);
        let old = std::mem::replace(&mut self.view, new);
        // Two reads that found the same history share it.
        let shared = if Arc::ptr_eq(old.saved(), self.view.saved()) {
            old.head().min(self.view.head())
        } else {
            0
        };
        let mut follows = old.len() <= self.view.len();
        let mut first = old.len().min(self.view.len());
        let mut touched = Vec::new();
        let pairs = old.range(shared..old.len()).zip(self.view.range(shared..old.len()));
        for (index, (before, now)) in (shared..).zip(pairs) {
            if Arc::ptr_eq(before, now) {
                continue;
            }
            first = first.min(index);
            if before.id != now.id || starts(before) != starts(now) {
                follows = false;
                break;
            }
            if !looks_same(before, now) {
                touched.push(index);
            }
        }
        self.stale(first);
        if follows {
            self.reindex(old.len());
            touched.extend(old.len()..self.view.len());
            touched.into_iter().for_each(|index| self.touch(index, old.len()));
        } else {
            self.rebuild();
        }
        self.set_changes(changes);
    }

    fn set_changes(&mut self, changes: TurnChanges) {
        if changes == *self.changes {
            return;
        }
        let before = std::mem::replace(&mut self.changes, Arc::new(changes));
        if self.shapes.is_empty() {
            // Nobody has seen anything yet.
            self.stale(0);
            return;
        }
        let changed = self
            .changes
            .iter()
            .filter_map(|(id, summary)| (before.get(id) != Some(summary)).then_some(id));
        // A vanished comparison also invalidates its folded row. A reader
        // holding the old marker will need an opening to remove it.
        let removed = before.keys().filter(|id| !self.changes.contains_key(*id));
        let places = changed.chain(removed).filter_map(|id| self.view.position(id));
        let mut starts: Vec<_> = places.map(|index| self.view.exchange_start(index)).collect();
        starts.sort_unstable();
        starts.dedup();
        for start in starts {
            self.stale(start);
            self.log(Touch::Changes(start));
        }
    }

    /// The history shown is another one now, even if it reads the same.
    pub fn restart(&mut self) {
        self.stale(0);
        self.rebuild();
    }
    pub fn breaks(&self) -> u64 {
        self.breaks
    }

    /// What the running turn is, from the state of the conversation.
    pub fn set_running(&mut self, running: Running) {
        if running == Running::No {
            self.say();
        }
        self.running = running;
    }

    /// The state changed: give it a position of its own.
    pub fn state_changed(&mut self) {
        self.log(Touch::Other);
    }

    // Reading.

    /// The transcript for drawing, and the position it is of.
    pub fn frame(&mut self) -> (Frame, Moment) {
        self.told = self.at;
        let frame = Frame {
            view: self.view.clone(),
            over: self.over(),
            changes: self.changes.clone(),
            epoch: self.epoch,
        };
        (frame, Moment { at: self.at, breaks: self.breaks })
    }

    /// Since when drawn turns are out of date, with the epoch that follows.
    pub fn take_stale(&mut self) -> Option<(usize, u64)> {
        self.stale_from.take().map(|from| (from, self.epoch))
    }

    /// The items before this one belong to turns that are over.
    fn over(&self) -> usize {
        match &self.running {
            Running::No | Running::Awaited => self.view.len(),
            Running::From(id) => {
                let index = self.view.position(id);
                index.map_or(self.view.len(), |index| self.view.exchange_start(index))
            }
            Running::ByItself => self.last_start.unwrap_or(0),
        }
    }

    /// The prompt whose exchange is being worked on. A person can add prompts to
    /// a running turn, and each opens an exchange of its own.
    pub fn active(&self) -> Option<&ItemId> {
        let last = self.last_start?;
        let is_running = match &self.running {
            Running::No | Running::Awaited => false,
            Running::ByItself => true,
            Running::From(id) => self.view.position(id).is_some_and(|index| index <= last),
        };
        self.view.get(last).filter(|_| is_running).map(|item| &item.id)
    }

    /// A cursor for a reader that got an opening of this shape, drawn at this
    /// position. A shape from before a break is worth nothing any more.
    pub fn opened(&mut self, moment: Moment, shape: Shape) -> Cursor {
        let (feed, at) = (self.feed.clone(), moment.at);
        if moment.breaks != self.breaks {
            return Cursor { feed, at, shape: 0 };
        }
        let known = self.shapes.iter().find(|(_, known)| *known == shape).map(|(id, _)| *id);
        let id = known.unwrap_or_else(|| {
            let id = self.next_shape;
            self.next_shape += 1;
            if self.shapes.len() == SHAPES {
                self.shapes.pop_front();
            }
            self.shapes.push_back((id, shape));
            id
        });
        Cursor { feed, at, shape: id }
    }

    /// Every position is told once per reader, so make sure there is a new one.
    pub fn after(&mut self, at: u64) -> u64 {
        // A position in the future was never issued. It gets an opening at
        // the current position without advancing the feed for other readers.
        if self.at == at {
            self.told = self.at;
            self.log(Touch::Other);
        }
        self.told = self.at;
        self.at
    }

    fn log_start(&self) -> u64 {
        self.at - self.log.len() as u64
    }

    /// Whether a reader can go on from here at all.
    pub fn knows(&self, cursor: &Cursor) -> bool {
        cursor.feed == self.feed
            && (self.log_start()..=self.at).contains(&cursor.at)
            && self.shapes.iter().any(|(id, _)| *id == cursor.shape)
    }

    /// Everything since a cursor, and the position after it.
    pub fn since(&mut self, cursor: &Cursor) -> (Since, u64) {
        if !self.knows(cursor) {
            return (Since::Lost, self.at);
        }
        let news = self.collect(cursor);
        self.told = self.at;
        (news.map_or(Since::Lost, Since::News), self.at)
    }

    fn collect(&mut self, cursor: &Cursor) -> Option<Vec<News>> {
        let shape = self.shapes.iter().find(|(id, _)| *id == cursor.shape)?.1;
        let skip = usize::try_from(cursor.at - self.log_start()).ok()?;
        // The first touch of each item gives it its place in the update.
        let mut touched: Vec<Touch> = Vec::new();
        for touch in self.log.range(skip..) {
            let same = |known: &&mut Touch| match (known, touch) {
                (Touch::Row(a) | Touch::Text(a, _), Touch::Row(b) | Touch::Text(b, _)) => a == b,
                (a, b) => **a == *b,
            };
            if let Some(known) = touched.iter_mut().rev().find(same) {
                if matches!(touch, Touch::Row(_)) {
                    *known = *touch;
                }
            } else if touched.len() == ROWS {
                return None;
            } else if *touch != Touch::Other {
                touched.push(*touch);
            }
        }
        touched.into_iter().map(|touch| self.news(touch, shape)).collect()
    }

    fn news(&mut self, touch: Touch, shape: Shape) -> Option<News> {
        let index = match touch {
            Touch::Row(index) | Touch::Text(index, _) => index,
            Touch::Changes(start) => {
                // They stand after the last item of their exchange, which has to
                // be the end of the conversation as well.
                let is_last = self.last_start.unwrap_or(0) == start;
                let holds = if shape.folded { start >= shape.open } else { true };
                let end = self.view.len();
                if !(is_last && holds) {
                    return None;
                }
                let net = recorded(self.view.range(start..end), &self.changes)?;
                let (item, last) = (self.view.get(start)?, self.view.get(end - 1)?);
                let links = Links::within(&self.view, start..end);
                let edits = edits(&self.view, start..end, &links).collect();
                return Some(News::Changes { start: item.id.clone(), at: last.at, net, edits });
            }
            Touch::Other => return None,
        };
        // Only what the reader holds as a single row, or right after those.
        let start = self.last_start.filter(|start| *start <= index);
        let start = start.unwrap_or_else(|| self.view.exchange_start(index));
        if index < shape.open || (shape.folded && start < shape.open) {
            return None;
        }
        let item = self.view.get(index)?.clone();
        if let Touch::Text(_, from) = touch
            && let Body::Assistant { text, .. } | Body::Thinking { text } = &item.body
            && let Some(more) = text.get(from..)
            && utf16_len(more) <= DELTA
        {
            return Some(News::Text { id: item.id.clone(), more: more.to_owned() });
        }
        let peer = self.links.peer(&self.view, index).and_then(|peer| self.view.get(peer)).cloned();
        Some(News::Row { item, peer })
    }

    // Parts.

    fn find(&mut self, id: &str) -> Option<usize> {
        if let Some(&index) = self.later.get(id) {
            return Some(index);
        }
        self.saved.cover(self.view.saved());
        self.saved.get(id).filter(|index| *index < self.view.head())
    }

    /// Make this item one that can be changed.
    fn open(&mut self, index: usize) {
        let head = self.view.head();
        self.view.open(index);
        self.note_later(index..head);
    }
    fn note_later(&mut self, range: std::ops::Range<usize>) {
        let items = self.view.range(range.clone());
        self.later.extend(range.zip(items).map(|(index, item)| (item.id.clone(), index)));
    }

    /// This row changed. So did its counterpart, which quotes it. `known` items
    /// were there before: new ones have to be announced in their order, each in
    /// its turn.
    fn touch(&mut self, index: usize, known: usize) {
        if let Some(peer) = self.links.peer(&self.view, index).filter(|peer| *peer < known) {
            self.stale(peer);
            self.log(Touch::Row(peer));
        }
        self.log(Touch::Row(index));
    }

    fn log(&mut self, touch: Touch) {
        if self.at > self.told
            && let Some(last) = self.log.back_mut()
        {
            // Nobody saw the state between the two.
            match (&*last, touch) {
                (Touch::Text(a, _) | Touch::Row(a), Touch::Text(b, _)) if *a == b => return,
                (a, b) if *a == b => return,
                (Touch::Other, _) => {
                    *last = touch;
                    return;
                }
                _ => {}
            }
        }
        self.log.push_back(touch);
        self.at += 1;
        if self.log.len() > LOG {
            self.log.pop_front();
        }
    }

    fn stale(&mut self, index: usize) {
        self.epoch += 1;
        self.stale_from = Some(self.stale_from.map_or(index, |from| from.min(index)));
    }

    /// No reader can follow from what it has. Everyone starts anew.
    fn rebuild(&mut self) {
        self.at += 1;
        self.breaks += 1;
        self.log.clear();
        self.shapes.clear();
        self.unsaid = None;
        self.last_start = None;
        self.reindex(0);
    }

    /// Note where things are after the items from `first` on were replaced.
    fn reindex(&mut self, first: usize) {
        self.writing = None;
        self.links = Links::at(self.view.len());
        self.later.clear();
        self.note_later(self.view.head()..self.view.len());
        let found = self.view.range(first..self.view.len()).rev().position(|item| starts(item));
        if let Some(back) = found {
            self.last_start = Some(self.view.len() - 1 - back);
        }
    }
}

/// Whether a person would see the same. Agents may save a moment later than they
/// said, and keep pictures elsewhere; neither is worth sending a row again.
fn looks_same(a: &Item, b: &Item) -> bool {
    match (&a.body, &b.body) {
        (Body::User(a), Body::User(b)) => {
            (&a.text, a.editable, a.steered, a.images.len())
                == (&b.text, b.editable, b.steered, b.images.len())
        }
        (Body::Result(a), Body::Result(b)) => {
            (&a.call_id, a.failed, a.images.len(), &a.execution, &a.detail, &a.text)
                == (&b.call_id, b.failed, b.images.len(), &b.execution, &b.detail, &b.text)
        }
        (a, b) => a == b,
    }
}

#[cfg(test)]
mod tests;
