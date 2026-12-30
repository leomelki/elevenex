//! A bounded stretch of a conversation: what a reader sees when it opens one,
//! and the pages before and after.
//!
//! Finished turns are folded into one row each. The turn that is running, and
//! any stretch that begins or ends inside a turn, is sent item by item.

use crate::{
    changes::{TurnChanges, edits, recorded, summary},
    folded::{self, Turn},
    project::{Projector, limited, starts},
    row::{Cache, Row},
    transcript::{Links, Transcript},
    wire::ROW_TEXT,
};
use base::Result;
use harness::ItemId;
use rustc_hash::FxHashSet;
use std::sync::Arc;

/// A conversation at one moment, for drawing outside any lock.
#[derive(Clone)]
pub struct Frame {
    pub view: Transcript,
    /// Turns that end by here are over.
    pub over: usize,
    pub changes: Arc<TurnChanges>,
    /// Tells whether [`Cache`] still speaks of this transcript.
    pub epoch: u64,
}

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Rows, with each reply of a folded turn counted as one.
    pub rows: usize,
    pub turns: usize,
    pub bytes: usize,
}
/// Everything a person is likely to scroll through at first.
pub const OPENING: Limits = Limits { rows: 2048, turns: 80, bytes: 2 << 20 };
/// A step further, or the end again after losing track.
pub const PAGE: Limits = Limits { rows: 80, turns: 40, bytes: 512 << 10 };

#[derive(Clone, Copy, Debug)]
pub enum Edge {
    /// The newest rows.
    End,
    /// The rows that end before this item.
    Before(usize),
    /// The rows that begin with this item.
    From(usize),
}

pub struct Window {
    /// Oldest first.
    pub rows: Vec<Arc<Row>>,
    /// The prompt of the turn that the first row is in the middle of.
    pub leading: Option<Arc<Row>>,
    /// Pass it back for the rows before these. `None` at the beginning.
    pub before: Option<ItemId>,
    /// The same for the rows after these. `None` at the live end.
    pub after: Option<ItemId>,
    /// From this item on, everything was sent item by item.
    pub open: usize,
    /// The row before `open` is a folded turn.
    pub folded: bool,
}

pub struct Painter<'a> {
    pub project: Projector<'a>,
    pub frame: &'a Frame,
    pub cache: &'a mut Cache,
}

impl Painter<'_> {
    pub fn window(&mut self, edge: Edge, limits: Limits) -> Result<Window> {
        let view = &self.frame.view;
        let forward = matches!(edge, Edge::From(_));
        let (first, last) = match edge {
            Edge::End => (0, view.len()),
            Edge::Before(end) => (0, end.min(view.len())),
            Edge::From(start) => (start.min(view.len()), view.len()),
        };
        let mut links = Links::at(if forward { first } else { last });
        let mut taken: Vec<Arc<Row>> = Vec::new();
        // The desktop refuses a page that repeats an id.
        let mut seen: FxHashSet<ItemId> = FxHashSet::default();
        let (mut records, mut turns, mut bytes) = (0, 0, 2);
        let (mut open, mut folded) = (last, false);
        let mut at = if forward { first } else { last };
        while if forward { at < last } else { at > first } {
            let whole = self.whole_turn(at, forward, first);
            let row = match whole {
                Some((start, end)) => self.folded(start, end)?,
                None => None,
            };
            let (row, next) = match (row, whole) {
                (Some(row), Some((start, end))) => (row, if forward { end } else { start }),
                _ => {
                    let index = if forward { at } else { at - 1 };
                    let row = self.single(index, &mut links)?;
                    (row, if forward { at + 1 } else { at - 1 })
                }
            };
            records += row.records;
            turns += usize::from(row.starts);
            bytes += row.bytes() + 1;
            let full = records > limits.rows || turns > limits.turns || bytes > limits.bytes;
            if full && !taken.is_empty() {
                break;
            }
            if !folded && row.end.is_none() {
                open = next.min(open);
            }
            folded |= row.end.is_some();
            if seen.insert(row.id.clone()) {
                taken.push(row);
            }
            at = next;
        }
        if !forward {
            taken.reverse();
        }
        let begins = if forward { first } else { at };
        let leading = match view.get(begins) {
            Some(item) if !taken.is_empty() && !starts(item) => {
                let start = view.exchange_start(begins);
                match view.get(start) {
                    Some(item) if starts(item) => Some(self.prompt(start)?),
                    _ => None,
                }
            }
            _ => None,
        };
        let reaches_end = if forward { at == last } else { matches!(edge, Edge::End) };
        let id = |row: &Arc<Row>| row.end.clone().unwrap_or_else(|| row.id.clone());
        Ok(Window {
            before: taken.first().filter(|_| begins > 0).map(|row| row.id.clone()),
            after: taken.last().filter(|_| !reaches_end).map(id),
            leading,
            rows: taken,
            open,
            folded,
        })
    }

    /// The finished turn that ends at `at`, or begins there when going forward.
    fn whole_turn(&self, at: usize, forward: bool, first: usize) -> Option<(usize, usize)> {
        let view = &self.frame.view;
        let is_start = |at: usize| view.get(at).is_none_or(|item| starts(item));
        if !is_start(at) {
            return None;
        }
        let (start, end) =
            if forward { (at, view.exchange_end(at)) } else { (view.exchange_start(at - 1), at) };
        (start >= first && end <= self.frame.over).then_some((start, end))
    }

    fn folded(&mut self, start: usize, end: usize) -> Result<Option<Arc<Row>>> {
        let (project, frame) = (self.project, self.frame);
        self.cache.folded((start, end), frame.epoch, || match Turn::new(&frame.view, start..end) {
            Some(turn) => turn.row(project, &frame.changes),
            None => Ok(None),
        })
    }

    fn single(&mut self, index: usize, links: &mut Links) -> Result<Arc<Row>> {
        let view = &self.frame.view;
        let Some(item) = view.get(index) else {
            return Err(base::Error::internal("A row outside the conversation was asked for."));
        };
        let changes = (starts(item) && !self.frame.changes.is_empty()).then(|| {
            let range = index..view.exchange_end(index);
            if range.end > self.frame.over {
                return None;
            }
            let net = recorded(view.range(range.clone()), &self.frame.changes)?;
            let links = Links::within(view, range.clone());
            summary(self.project, Some(net), edits(view, range, &links))
        });
        if let Some(changes) = changes.flatten() {
            // A turn that is sent item by item carries its changes on the prompt.
            let changes = Some(limited(changes, folded::FILES));
            let record = crate::wire::Record {
                turn_changes: changes,
                ..self.project.row(item, None, ROW_TEXT)
            };
            return Ok(Arc::new(Row::new(&record, true)?));
        }
        let peer = links.peer(view, index).and_then(|peer| view.get(peer));
        draw(self.project, self.cache, item, peer)
    }

    fn prompt(&mut self, index: usize) -> Result<Arc<Row>> {
        self.single(index, &mut Links::at(index))
    }
}

pub fn draw(
    project: Projector<'_>,
    cache: &mut Cache,
    item: &Arc<harness::Item>,
    peer: Option<&Arc<harness::Item>>,
) -> Result<Arc<Row>> {
    let peer_item = peer.map(|peer| &**peer);
    cache.row(item, peer, || Row::new(&project.row(item, peer_item, ROW_TEXT), starts(item)))
}
