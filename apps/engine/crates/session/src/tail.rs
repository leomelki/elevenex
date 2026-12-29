//! The live end of a conversation: what the agent reported that its saved
//! history may not contain yet.
//!
//! # Handing over to saved history
//!
//! An item leaves the tail only when all of this holds:
//!
//! 1. it can no longer change: its turn is over, or it is not streamed text;
//! 2. a history read that *began after its last change* contains it;
//! 3. the saved copy is at least as complete, or the agent's process is gone
//!    and will not save more.
//!
//! So a reader that takes the tail **first** and reads history **second**, then
//! merges the two by id, has every item exactly once, however late the agent
//! saves and whoever else is reading. Items the agent never saves stay here,
//! each with an [`Anchor`] that keeps its place among saved ones.

use base::Result;
use harness::{Body, Item, ItemId, Timeline};
use parking_lot::Mutex;
use rustc_hash::{FxBuildHasher, FxHashMap, FxHashSet};
use std::{collections::VecDeque, fmt, hash::BuildHasher, str::FromStr, sync::Arc};

const LOG_CHANGES: usize = 4096;
const LOG_BYTES: usize = 2 << 20;

/// A position in the stream of changes of one conversation. Positions of an
/// earlier engine run, or from before history was rewritten, match nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Cursor {
    life: u64,
    at: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Change {
    /// Add at the end, or replace the one with the same id where it is.
    Item(Entry),
    Append {
        id: ItemId,
        text: String,
    },
    Remove {
        id: ItemId,
    },
    /// This item is the prompt with this id.
    Prompt {
        prompt: Arc<str>,
        item: ItemId,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub item: Arc<Item>,
    pub anchor: Anchor,
    /// The prompt it was sent as, when it came from one of ours.
    pub prompt: Option<Arc<str>>,
}

/// Where an item belongs if saved history does not contain it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Anchor {
    After(ItemId),
    Before(ItemId),
    /// After everything saved.
    End,
}

/// What a reader gets for its cursor.
#[derive(Clone, Debug)]
pub enum Read {
    /// Everything since the cursor, in order. Often empty.
    Changes(Vec<Change>),
    /// The cursor is missing, foreign or too old. Start again: this is the
    /// whole tail, and history has to be read after this moment.
    Tail(Vec<Entry>),
}

/// Where a live entry goes relative to saved history.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Spot {
    /// It is this saved item. Show the live one: it is at least as complete.
    Replaces(usize),
    /// Directly before this saved item, after earlier entries with the same
    /// spot. The length of history means at the end.
    Before(usize),
}

/// Place live entries in saved history. `index_of` finds a saved item by id.
pub fn overlay(live: &[Entry], len: usize, index_of: impl Fn(&str) -> Option<usize>) -> Vec<Spot> {
    // Where the entry after this one would go, as far as its own anchor says.
    let mut after: FxHashMap<&str, Option<usize>> = FxHashMap::default();
    let mut spots: Vec<Option<Spot>> = Vec::with_capacity(live.len());
    for entry in live {
        let spot = match (index_of(&entry.item.id), &entry.anchor) {
            (Some(at), _) => Some(Spot::Replaces(at)),
            (None, Anchor::After(id)) => after
                .get(&**id)
                .copied()
                .unwrap_or_else(|| index_of(id).map(|at| at + 1))
                .map(Spot::Before),
            (None, Anchor::Before(id)) => index_of(id).map(Spot::Before),
            (None, Anchor::End) => None,
        };
        let next = spot.map(|spot| match spot {
            Spot::Replaces(at) => at + 1,
            Spot::Before(at) => at,
        });
        after.insert(&entry.item.id, next);
        spots.push(spot);
    }
    // One without a known neighbour before it goes in front of the one after it.
    let mut next = len;
    for spot in spots.iter_mut().rev() {
        let (Spot::Replaces(at) | Spot::Before(at)) = *spot.get_or_insert(Spot::Before(next));
        next = at;
    }
    spots.into_iter().flatten().collect()
}

pub(crate) struct Tail(Mutex<Inner>);

struct Inner {
    life: u64,
    /// Position of the last change in `log`.
    at: u64,
    slots: Vec<Slot>,
    index: FxHashMap<ItemId, usize>,
    /// Pi and Antigravity can announce a prompt just before its item.
    prompts: FxHashMap<ItemId, Arc<str>>,
    /// Applied to `slots`, not yet in the log. Deltas of one item merge here.
    fresh: Vec<Change>,
    log: VecDeque<Change>,
    log_weight: usize,
    weight: usize,
    /// The newest item known, live or saved. Anchors the next one.
    last: Option<ItemId>,
    /// Hashes of ids that left for saved history. One reported again is an
    /// update to an old place, and what is new does not follow it.
    released: FxHashSet<u64>,
    turn: u64,
    running: bool,
    epoch: u64,
}

struct Slot {
    entry: Entry,
    turn: u64,
    /// Position of its last change.
    changed: u64,
    /// History of this length did not contain it.
    missed: usize,
}

impl Default for Tail {
    fn default() -> Self {
        Self(Mutex::new(Inner::new(None)))
    }
}

impl Tail {
    /// True if it was not here before.
    pub fn item(&self, item: Arc<Item>) -> bool {
        self.0.lock().item(item)
    }

    /// False if there is no such text to add to.
    pub fn append(&self, id: &ItemId, more: &str) -> bool {
        let mut inner = self.0.lock();
        let inner = &mut *inner;
        let Some(slot) = inner.index.get(id).and_then(|&at| inner.slots.get_mut(at)) else {
            return false;
        };
        match &mut Arc::make_mut(&mut slot.entry.item).body {
            Body::Assistant { text, .. } | Body::Thinking { text } => text.push_str(more),
            _ => return false,
        }
        match inner.fresh.last_mut() {
            Some(Change::Append { id: last, text }) if last == id => text.push_str(more),
            _ => inner.fresh.push(Change::Append { id: id.clone(), text: more.to_owned() }),
        }
        inner.weight += more.len();
        slot.changed = inner.at + inner.fresh.len() as u64;
        true
    }

    pub fn remove(&self, id: &ItemId) {
        let mut inner = self.0.lock();
        let Some(at) = inner.index.get(id).copied() else { return };
        // Whatever followed it now follows what it followed.
        let anchor = inner.slots[at].entry.anchor.clone();
        for slot in &mut inner.slots[at..] {
            if slot.entry.anchor == Anchor::After(id.clone()) {
                slot.entry.anchor = anchor.clone();
            }
        }
        if inner.last.as_ref() == Some(id) {
            inner.last = match anchor {
                Anchor::After(id) => Some(id),
                Anchor::Before(_) | Anchor::End => None,
            };
        }
        inner.keep(|slot| slot.entry.item.id != *id);
        inner.fresh.push(Change::Remove { id: id.clone() });
    }

    /// Link a prompt with the item it became, whichever is reported first.
    pub fn prompt(&self, prompt: &Arc<str>, item: &ItemId) {
        let mut inner = self.0.lock();
        inner.fresh.push(Change::Prompt { prompt: prompt.clone(), item: item.clone() });
        let position = inner.next();
        if let Some(&at) = inner.index.get(item) {
            let slot = &mut inner.slots[at];
            slot.entry.prompt = Some(prompt.clone());
            slot.changed = position;
        } else {
            inner.prompts.insert(item.clone(), prompt.clone());
        }
    }

    pub fn begin_turn(&self) {
        let mut inner = self.0.lock();
        inner.turn += 1;
        inner.running = true;
    }
    pub fn end_turn(&self) {
        let mut inner = self.0.lock();
        inner.running = false;
        inner.prompts.clear();
    }

    /// History was rewritten. Nothing from before applies any more.
    pub fn reset(&self) {
        *self.0.lock() = Inner::new(None);
    }

    /// Make every change so far readable and return the position after it.
    pub fn flush(&self) -> Cursor {
        self.0.lock().flush()
    }

    pub fn read(&self, after: Option<Cursor>) -> (Read, Cursor) {
        let mut inner = self.0.lock();
        let now = inner.flush();
        let known = after.filter(|after| after.life == now.life && after.at <= now.at);
        let missing = known.and_then(|known| usize::try_from(now.at - known.at).ok());
        let read = match missing {
            Some(missing) if missing <= inner.log.len() => {
                let skip = inner.log.len() - missing;
                Read::Changes(inner.log.iter().skip(skip).cloned().collect())
            }
            _ => Read::Tail(inner.slots.iter().map(|slot| slot.entry.clone()).collect()),
        };
        (read, now)
    }

    /// Let go of what `saved` contains, given that reading it began after
    /// `from`. `over` says the agent is gone and saves nothing more.
    pub fn release(&self, saved: &Timeline, from: Cursor, over: bool) {
        let wanted = self.0.lock().releasable(saved, from);
        let Some(start) = wanted.values().min().copied() else { return };
        // Scan without the lock: history may hold a hundred thousand items.
        let mut found = FxHashMap::default();
        for item in saved.items.iter().skip(start).rev() {
            if wanted.contains_key(&item.id) {
                found.entry(item.id.clone()).or_insert_with(|| item.clone());
                if found.len() == wanted.len() {
                    break;
                }
            }
        }
        self.0.lock().release(&wanted, &found, from, saved.items.len(), over);
    }

    pub fn is_empty(&self) -> bool {
        self.0.lock().slots.is_empty()
    }
    pub fn weight(&self) -> usize {
        self.0.lock().weight
    }

    /// The answer the current turn ended with.
    pub fn reply(&self) -> Option<(ItemId, String)> {
        let inner = self.0.lock();
        let said = |last_word: bool| {
            inner.turn_items().rev().find_map(|item| match &item.body {
                Body::Assistant { text, phase, .. }
                    if !text.trim().is_empty()
                        && !(last_word && *phase == Some(harness::Phase::Commentary)) =>
                {
                    Some((item.id.clone(), text.trim().to_owned()))
                }
                _ => None,
            })
        };
        said(true).or_else(|| said(false))
    }

    /// Inbox can deliver an answer on behalf of an owner. A progress update
    /// or plan in a turn with no final message must never become that answer.
    pub fn final_answer(&self) -> Option<String> {
        let inner = self.0.lock();
        inner.turn_items().rev().find_map(|item| match &item.body {
            Body::Assistant { text, phase: None | Some(harness::Phase::Final), plan: false }
                if !text.trim().is_empty() =>
            {
                Some(text.trim().to_owned())
            }
            _ => None,
        })
    }

    /// The item the current turn began with.
    pub fn first(&self) -> Option<ItemId> {
        self.0.lock().turn_items().next().map(|item| item.id.clone())
    }
}

impl Inner {
    fn new(last: Option<ItemId>) -> Self {
        // 48 random bits: unique across engine runs, exact in JavaScript.
        let life = u64::from_str_radix(&base::hex_token(6), 16).unwrap_or_default();
        Self {
            life,
            at: 0,
            slots: Vec::new(),
            index: FxHashMap::default(),
            prompts: FxHashMap::default(),
            fresh: Vec::new(),
            log: VecDeque::new(),
            log_weight: 0,
            weight: 0,
            last,
            released: FxHashSet::default(),
            turn: 0,
            running: false,
            epoch: 0,
        }
    }

    /// Position of the change most recently added to `fresh`.
    fn next(&self) -> u64 {
        self.at + self.fresh.len() as u64
    }

    fn turn_items(&self) -> impl DoubleEndedIterator<Item = &Arc<Item>> {
        self.slots.iter().filter(|slot| slot.turn == self.turn).map(|slot| &slot.entry.item)
    }

    fn item(&mut self, item: Arc<Item>) -> bool {
        self.weight += item.weight();
        let entry = match self.index.get(&item.id) {
            Some(&at) => {
                let entry = &mut self.slots[at].entry;
                self.weight = self.weight.saturating_sub(entry.item.weight());
                entry.item = item;
                entry.clone()
            }
            None => Entry {
                anchor: self.last.clone().map_or(Anchor::End, Anchor::After),
                prompt: self.prompts.remove(&item.id),
                item,
            },
        };
        self.fresh.push(Change::Item(entry.clone()));
        let changed = self.next();
        if let Some(&at) = self.index.get(&entry.item.id) {
            self.slots[at].changed = changed;
            return false;
        }
        if !self.released.contains(&FxBuildHasher.hash_one(&entry.item.id)) {
            self.last = Some(entry.item.id.clone());
        }
        self.index.insert(entry.item.id.clone(), self.slots.len());
        self.slots.push(Slot { entry, turn: self.turn, changed, missed: 0 });
        true
    }

    fn flush(&mut self) -> Cursor {
        for change in self.fresh.drain(..) {
            self.at += 1;
            self.log_weight += weigh(&change);
            self.log.push_back(change);
        }
        while self.log.len() > LOG_CHANGES || self.log_weight > LOG_BYTES {
            let Some(old) = self.log.pop_front() else { break };
            self.log_weight -= weigh(&old);
        }
        Cursor { life: self.life, at: self.at }
    }

    fn may_leave(&self, slot: &Slot, from: Cursor) -> bool {
        let streams =
            matches!(slot.entry.item.body, Body::Assistant { .. } | Body::Thinking { .. });
        let over = !self.running || slot.turn < self.turn;
        from.life == self.life && slot.changed <= from.at && (over || !streams)
    }

    /// Ids that may leave, with how much of `saved` was searched before.
    fn releasable(&mut self, saved: &Timeline, from: Cursor) -> FxHashMap<ItemId, usize> {
        if from.life != self.life {
            return FxHashMap::default();
        }
        let rewritten = self.epoch != saved.epoch;
        self.epoch = saved.epoch;
        if rewritten {
            self.released.clear();
        }
        if self.last.is_none() {
            self.last = saved.items.last().map(|item| item.id.clone());
        }
        for slot in &mut self.slots {
            if rewritten || slot.missed > saved.items.len() {
                slot.missed = 0;
            }
        }
        let leaving = self.slots.iter().filter(|slot| self.may_leave(slot, from));
        leaving.map(|slot| (slot.entry.item.id.clone(), slot.missed)).collect()
    }

    fn release(
        &mut self,
        wanted: &FxHashMap<ItemId, usize>,
        found: &FxHashMap<ItemId, Arc<Item>>,
        from: Cursor,
        searched: usize,
        over: bool,
    ) {
        let mut leaving = FxHashSet::default();
        for at in 0..self.slots.len() {
            let slot = &self.slots[at];
            let id = &slot.entry.item.id;
            // It may have changed while history was searched.
            if !wanted.contains_key(id) || !self.may_leave(slot, from) {
                continue;
            }
            match found.get(id) {
                Some(saved) if over || covers(saved, &slot.entry.item) => {
                    leaving.insert(id.clone());
                }
                Some(_) => {}
                None => self.slots[at].missed = searched,
            }
        }
        // An entry with nothing before it is held in place by what comes after.
        let mut next = None;
        for slot in self.slots.iter_mut().rev() {
            if leaving.contains(&slot.entry.item.id) {
                next = Some(slot.entry.item.id.clone());
            } else if slot.entry.anchor == Anchor::End
                && let Some(next) = &next
            {
                slot.entry.anchor = Anchor::Before(next.clone());
            }
        }
        if !leaving.is_empty() {
            self.released.extend(leaving.iter().map(|id| FxBuildHasher.hash_one(id)));
            self.keep(|slot| !leaving.contains(&slot.entry.item.id));
        }
    }

    fn keep(&mut self, kept: impl Fn(&Slot) -> bool) {
        self.slots.retain(kept);
        self.weight = self.slots.iter().map(|slot| slot.entry.item.weight()).sum();
        self.index = (0..).zip(&self.slots).map(|(at, s)| (s.entry.item.id.clone(), at)).collect();
    }
}

/// Whether the saved copy says at least as much as the live one.
fn covers(saved: &Item, live: &Item) -> bool {
    let text = |item: &Item| match &item.body {
        Body::Assistant { text, .. } | Body::Thinking { text } | Body::Error { text } => {
            text.trim().len()
        }
        Body::Result(result) => result.text.trim().len(),
        Body::User(_) | Body::Call(_) | Body::Notice(_) => 0,
    };
    text(saved) >= text(live)
}

fn weigh(change: &Change) -> usize {
    match change {
        Change::Item(entry) => entry.item.weight(),
        Change::Append { text, .. } => text.len() + 48,
        Change::Remove { .. } | Change::Prompt { .. } => 48,
    }
}

impl fmt::Display for Cursor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}", self.life, self.at)
    }
}
impl FromStr for Cursor {
    type Err = base::Error;
    fn from_str(text: &str) -> Result<Self> {
        text.split_once('.')
            .and_then(|(life, at)| Some(Self { life: life.parse().ok()?, at: at.parse().ok()? }))
            .ok_or_else(|| base::Error::invalid("Invalid conversation cursor."))
    }
}

#[cfg(test)]
mod tests;
