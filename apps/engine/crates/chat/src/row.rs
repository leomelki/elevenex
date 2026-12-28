//! Rows ready to send, and the few that are worth keeping.

use crate::wire::Record;
use base::Result;
use harness::{Item, ItemId};
use rustc_hash::FxHashMap;
use serde_json::value::{RawValue, to_raw_value};
use std::sync::Arc;

/// One row as text. The text is canonical: its keys are in order.
#[derive(Clone, Debug)]
pub struct Row {
    pub id: ItemId,
    pub json: Arc<RawValue>,
    /// It opens an exchange.
    pub starts: bool,
    /// Rows it stands for in the count of an opening.
    pub records: usize,
    /// For a folded turn, the last item it covers.
    pub end: Option<ItemId>,
    /// Text that may still grow.
    pub grows: bool,
}

impl Row {
    pub fn new(record: &Record<'_>, starts: bool) -> Result<Self> {
        let folded = record.completed_turn.as_ref();
        Ok(Self {
            id: record.id.clone(),
            json: to_raw_value(record)?.into(),
            starts,
            records: 1 + folded.map_or(0, |turn| turn.reply.len()),
            end: folded.map(|turn| turn.end_id.clone()),
            grows: matches!(
                record.kind,
                crate::wire::Kind::Assistant | crate::wire::Kind::Thinking
            ),
        })
    }
    pub fn bytes(&self) -> usize {
        self.json.get().len()
    }
}

/// Rows drawn lately, for several readers of one conversation and for reading
/// it again.
#[derive(Default)]
pub struct Cache {
    /// Rows used since the last sweep, and those from before it.
    fresh: FxHashMap<ItemId, Kept>,
    stale: FxHashMap<ItemId, Kept>,
    weight: usize,
    folded: Folded,
}
struct Kept {
    row: Arc<Row>,
    /// What it was drawn from. A row is good for exactly these.
    item: Arc<Item>,
    peer: Option<Arc<Item>>,
}

/// Folded turns by where they begin. Drawing one reads the whole turn.
#[derive(Default)]
struct Folded {
    /// Of the transcript they were drawn from.
    epoch: u64,
    turns: FxHashMap<usize, (usize, Option<Arc<Row>>)>,
    weight: usize,
}

const ROWS: usize = 6 << 20;
const FOLDED: usize = 6 << 20;

impl Cache {
    pub fn row(
        &mut self,
        item: &Arc<Item>,
        peer: Option<&Arc<Item>>,
        draw: impl FnOnce() -> Result<Row>,
    ) -> Result<Arc<Row>> {
        let good = |kept: &Kept| {
            Arc::ptr_eq(&kept.item, item)
                && match (&kept.peer, peer) {
                    (Some(a), Some(b)) => Arc::ptr_eq(a, b),
                    (None, None) => true,
                    _ => false,
                }
        };
        if let Some(kept) = self.fresh.get(&item.id).filter(|kept| good(kept)) {
            return Ok(kept.row.clone());
        }
        let kept = match self.stale.remove(&item.id).filter(good) {
            Some(kept) => kept,
            None => Kept { row: Arc::new(draw()?), item: item.clone(), peer: peer.cloned() },
        };
        let row = kept.row.clone();
        self.weight += row.bytes() + 200;
        self.fresh.insert(item.id.clone(), kept);
        if self.weight > ROWS {
            self.stale = std::mem::take(&mut self.fresh);
            self.weight = 0;
        }
        Ok(row)
    }

    /// The transcript changed at `from`. What lies before it stays good.
    pub fn changed(&mut self, from: usize, epoch: u64) {
        let folded = &mut self.folded;
        folded.epoch = epoch;
        folded.turns.retain(|_, (end, row)| {
            let good = *end <= from;
            if !good {
                folded.weight -= row.as_ref().map_or(0, |row| row.bytes());
            }
            good
        });
    }

    /// The folded turn at `start..end`, or that it cannot be folded.
    pub fn folded(
        &mut self,
        (start, end): (usize, usize),
        epoch: u64,
        draw: impl FnOnce() -> Result<Option<Row>>,
    ) -> Result<Option<Arc<Row>>> {
        let folded = &mut self.folded;
        if folded.epoch != epoch {
            return Ok(draw()?.map(Arc::new));
        }
        if let Some((known, row)) = folded.turns.get(&start)
            && *known == end
        {
            return Ok(row.clone());
        }
        let row = draw()?.map(Arc::new);
        if folded.weight > FOLDED {
            folded.turns.clear();
            folded.weight = 0;
        }
        folded.weight += row.as_ref().map_or(0, |row| row.bytes());
        if let Some((_, Some(old))) = folded.turns.insert(start, (end, row.clone())) {
            folded.weight -= old.bytes();
        }
        Ok(row)
    }
}
