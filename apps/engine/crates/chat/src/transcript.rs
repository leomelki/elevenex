//! A whole conversation in display order: saved history with the live tail laid
//! over it. Cheap to clone, and unchanged by what happens afterwards.

use crate::project;
use harness::{Body, Item, ItemId, Timeline};
use rustc_hash::FxHashMap;
use session::{Anchor, Entry, Spot, overlay};
use std::{borrow::Cow, ops::Range, sync::Arc};

#[derive(Clone)]
pub struct Transcript {
    saved: Arc<Timeline>,
    /// So many saved items are shown as they are.
    head: usize,
    /// Everything after them, saved or live. Usually no more than one turn.
    rest: Vec<Arc<Item>>,
}

impl Transcript {
    pub(crate) fn new(saved: Arc<Timeline>) -> Self {
        Self { head: saved.items.len(), saved, rest: vec![] }
    }

    /// Lay live entries over saved history. `places` finds saved items.
    pub(crate) fn merge(saved: Arc<Timeline>, live: &[Entry], places: &Places) -> Self {
        let len = saved.items.len();
        let live = &*in_order(live, places);
        let spots = overlay(live, len, |id| places.get(id));
        let mut replaced = FxHashMap::default();
        let mut inserted: Vec<(usize, &Arc<Item>)> = Vec::new();
        let mut head = len;
        for (entry, spot) in live.iter().zip(spots) {
            match spot {
                Spot::Replaces(at) => drop(replaced.insert(at, &entry.item)),
                Spot::Before(at) => inserted.push((at, &entry.item)),
            }
            let (Spot::Replaces(at) | Spot::Before(at)) = spot;
            head = head.min(at);
        }
        // Stable: entries for the same place keep the order they happened in.
        inserted.sort_by_key(|(at, _)| *at);
        let mut inserted = inserted.into_iter().peekable();
        let mut rest = Vec::with_capacity(len - head + live.len());
        for at in head..=len {
            while let Some((_, item)) = inserted.next_if(|(before, _)| *before == at) {
                rest.push(item.clone());
            }
            if let Some(item) = saved.items.get(at) {
                rest.push((*replaced.get(&at).unwrap_or(&item)).clone());
            }
        }
        Self { saved, head, rest }
    }

    pub fn len(&self) -> usize {
        self.head + self.rest.len()
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
    pub fn get(&self, index: usize) -> Option<&Arc<Item>> {
        match index.checked_sub(self.head) {
            None => self.saved.items.get(index),
            Some(after) => self.rest.get(after),
        }
    }
    /// The items with these indices, oldest first.
    pub fn range(&self, range: Range<usize>) -> impl DoubleEndedIterator<Item = &Arc<Item>> {
        let end = range.end.min(self.len());
        let start = range.start.min(end);
        let split = self.head;
        let saved = &self.saved.items[start.min(split)..end.min(split)];
        let rest = &self.rest[start.max(split) - split..end.max(split) - split];
        saved.iter().chain(rest)
    }
    /// Where the item with this id is. Looks from the end, where most readers
    /// are.
    pub fn position(&self, id: &str) -> Option<usize> {
        (0..self.len())
            .rev()
            .zip(self.range(0..self.len()).rev())
            .find_map(|(at, item)| (*item.id == *id).then_some(at))
    }

    /// Where the exchange that contains this index begins: at a prompt, or at
    /// zero if history starts without one.
    pub fn exchange_start(&self, index: usize) -> usize {
        let end = (index + 1).min(self.len());
        let before = self.range(0..end).rev().position(|item| project::starts(item));
        before.map_or(0, |back| end - 1 - back)
    }
    /// Where the next exchange begins, or the end.
    pub fn exchange_end(&self, index: usize) -> usize {
        let from = index + 1;
        let next = self.range(from..self.len()).position(|item| project::starts(item));
        next.map_or(self.len(), |ahead| from + ahead)
    }

    pub(crate) fn saved(&self) -> &Arc<Timeline> {
        &self.saved
    }
    pub(crate) fn head(&self) -> usize {
        self.head
    }
    pub(crate) fn push(&mut self, item: Arc<Item>) {
        self.rest.push(item);
    }
    pub(crate) fn remove(&mut self, index: usize) {
        self.open(index);
        self.rest.remove(index - self.head);
    }
    /// An item to change in place.
    pub(crate) fn get_mut(&mut self, index: usize) -> &mut Arc<Item> {
        self.open(index);
        let at = index - self.head;
        &mut self.rest[at]
    }
    /// Take saved items from `index` on out of the shared history, so that they
    /// can be changed.
    pub(crate) fn open(&mut self, index: usize) {
        if index < self.head {
            self.rest.splice(0..0, self.saved.items[index..self.head].iter().cloned());
            self.head = index;
        }
    }
}

/// The tail anchors a new item to the one reported before it. That can be an old
/// one reported again, such as the call that started an agent which has ended
/// now. What follows such an item really follows what was the end back then,
/// which is what the old item itself is anchored to.
fn in_order<'a>(live: &'a [Entry], places: &Places) -> Cow<'a, [Entry]> {
    let mut live = Cow::Borrowed(live);
    let mut instead: FxHashMap<ItemId, Anchor> = FxHashMap::default();
    for at in 0..live.len() {
        if let Anchor::After(id) = &live[at].anchor
            && let Some(end) = instead.get(id)
        {
            live.to_mut()[at].anchor = end.clone();
        }
        let entry = &live[at];
        if let Some(place) = places.get(&entry.item.id)
            && let Anchor::After(end) = &entry.anchor
            // One that is not saved yet was reported after everything that is.
            && places.get(end).is_none_or(|end| end > place)
        {
            instead.insert(entry.item.id.clone(), entry.anchor.clone());
        }
    }
    live
}

/// Where each saved item is. Built when first needed, then extended: within one
/// epoch a timeline only grows at the end.
#[derive(Default)]
pub(crate) struct Places {
    epoch: u64,
    /// The items indexed so far end with this one.
    last: Option<ItemId>,
    map: FxHashMap<ItemId, usize>,
    indexed: usize,
}
impl Places {
    pub fn get(&self, id: &str) -> Option<usize> {
        self.map.get(id).copied()
    }
    pub fn cover(&mut self, saved: &Timeline) {
        // Another history may count its epochs from the same number.
        let known = self.indexed.checked_sub(1).and_then(|last| saved.items.get(last));
        if self.epoch != saved.epoch || known.map(|item| &item.id) != self.last.as_ref() {
            *self = Self { epoch: saved.epoch, ..Self::default() };
        }
        self.map.reserve(saved.items.len() - self.indexed);
        for (index, item) in saved.items.iter().enumerate().skip(self.indexed) {
            self.map.insert(item.id.clone(), index);
        }
        self.indexed = saved.items.len();
        self.last = saved.items.last().map(|item| item.id.clone());
    }
}

/// Which result belongs to which call, for a stretch of a transcript that grows
/// in either direction as far as a question needs it to.
#[derive(Default)]
pub(crate) struct Links {
    from: usize,
    to: usize,
    pairs: FxHashMap<Arc<str>, Pair>,
}
#[derive(Clone, Copy, Default)]
struct Pair {
    call: Option<usize>,
    result: Option<usize>,
}

/// Counterparts are close to each other. This many items are looked at at once.
const STEP: usize = 64;

impl Links {
    pub fn at(index: usize) -> Self {
        Self { from: index, to: index, pairs: FxHashMap::default() }
    }
    /// The stretch itself and nothing around it.
    pub fn within(view: &Transcript, range: Range<usize>) -> Self {
        let mut links = Self::at(range.start);
        links.forward(view, range.end);
        links
    }

    /// An item was added at the end of the stretch.
    pub fn add(&mut self, index: usize, item: &Item) {
        self.to = self.to.max(index + 1);
        // Of repeated ids the later one counts.
        self.note(index, item, true);
    }
    fn note(&mut self, index: usize, item: &Item, later: bool) {
        let (id, call) = match &item.body {
            Body::Call(call) => (&call.call_id, true),
            Body::Result(result) => (&result.call_id, false),
            _ => return,
        };
        let pair = self.pairs.entry(id.clone()).or_default();
        let place = if call { &mut pair.call } else { &mut pair.result };
        if later || place.is_none() {
            *place = Some(index);
        }
    }
    fn forward(&mut self, view: &Transcript, to: usize) {
        for (index, item) in (self.to..to).zip(view.range(self.to..to)) {
            self.note(index, item, true);
        }
        self.to = self.to.max(to);
    }
    fn back(&mut self, view: &Transcript, from: usize) {
        for (index, item) in (from..self.from).rev().zip(view.range(from..self.from).rev()) {
            self.note(index, item, false);
        }
        self.from = self.from.min(from);
    }

    /// The counterpart of the item at `index`, inside the stretch.
    pub fn known(&self, index: usize, item: &Item) -> Option<usize> {
        let peer = match &item.body {
            Body::Call(call) => self.pairs.get(&call.call_id)?.result,
            Body::Result(result) => self.pairs.get(&result.call_id)?.call,
            _ => None,
        };
        peer.filter(|peer| *peer != index)
    }

    /// The counterpart, wherever it is.
    pub fn peer(&mut self, view: &Transcript, index: usize) -> Option<usize> {
        let item = view.get(index)?;
        let is_call = match &item.body {
            Body::Call(_) => true,
            Body::Result(_) => false,
            _ => return None,
        };
        if index < self.from {
            self.back(view, index);
        }
        if index >= self.to {
            self.forward(view, index + 1);
        }
        let mut step = STEP;
        loop {
            if let Some(peer) = self.known(index, item) {
                return Some(peer);
            }
            if is_call && self.to < view.len() {
                self.forward(view, (self.to + step).min(view.len()));
            } else if !is_call && self.from > 0 {
                self.back(view, self.from.saturating_sub(step));
            } else {
                return None;
            }
            step *= 2;
        }
    }
}
