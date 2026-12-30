//! A finished turn as one row: the prompt, the reply, and numbers about the work
//! in between. The work itself is read when someone unfolds it.

use crate::{
    changes::{TurnChanges, edits, recorded, summary},
    project::{AgentIndex, Line, Projector, fingerprint, item_failed, limited, starts},
    row::Row,
    transcript::{Links, Transcript},
    wire::{CompletedTurn, PART_TEXT, ROW_TEXT, Record, Seconds},
};
use base::{Result, digest_hex};
use harness::{Body, Item, NoticeKind, Phase, Tone, ToolKind};
use rustc_hash::FxHashSet;
use serde::Serialize;
use serde_json::value::{RawValue, to_raw_value};
use std::{collections::BTreeMap, ops::Range, sync::Arc};

/// Files named in the row. The review lists them all.
pub const FILES: usize = 3;
const REPLIES: usize = 8;
const REPLY_BYTES: usize = 128 << 10;

/// A finished turn, opened up.
pub struct Turn<'a> {
    view: &'a Transcript,
    range: Range<usize>,
    items: Vec<&'a Arc<Item>>,
    links: Links,
    /// Where the reply is within `items`.
    reply: Range<usize>,
}

impl<'a> Turn<'a> {
    /// `None` for a turn that reads better as it is: there is no work to hide,
    /// or the reply is too long to be shown with the prompt.
    pub fn new(view: &'a Transcript, range: Range<usize>) -> Option<Self> {
        let items: Vec<_> = view.range(range.clone()).collect();
        if items.len() < 2 || !starts(items[0]) {
            return None;
        }
        let links = Links::within(view, range.clone());
        let mut turn = Self { view, range, items, links, reply: 0..0 };
        turn.reply = turn.find_reply()?;
        let has_work = turn.hidden().next().is_some();
        has_work.then_some(turn)
    }

    fn peer(&self, at: usize) -> Option<&'a Arc<Item>> {
        self.view.get(self.links.known(self.range.start + at, self.items[at])?)
    }

    /// The last thing said, with what was said directly before it. Commentary
    /// counts only if there was no answer, as in a turn that was stopped.
    fn find_reply(&self) -> Option<Range<usize>> {
        let said = |at: usize| match &self.items[at].body {
            Body::Assistant { text, phase, .. } => Some((!text.trim().is_empty(), *phase)),
            _ => None,
        };
        let spoken = |at: &usize| matches!(said(*at), Some((true, _)));
        let last = |wanted: fn(Option<Phase>) -> bool| {
            (1..self.items.len())
                .rev()
                .filter(spoken)
                .find(|at| said(*at).is_some_and(|(_, p)| wanted(p)))
        };
        let answer = last(|phase| phase != Some(Phase::Commentary)).or_else(|| last(|_| true));
        let Some(end) = answer.map(|at| at + 1) else { return Some(1..1) };
        let phase = said(end - 1)?.1;
        let (mut start, mut blocks) = (end, 0);
        for at in (1..end).rev() {
            match said(at) {
                Some((_, same)) if same == phase => {
                    start = at;
                    blocks += 1;
                    if blocks > REPLIES {
                        return None;
                    }
                }
                Some(_) => break,
                // A receipt updates its call and does not divide what is said,
                // unless it brings pictures.
                None => match (&self.items[at].body, self.peer(at)) {
                    (Body::Result(result), Some(call))
                        if result.images.is_empty() || {
                            let call = match &call.body {
                                Body::Call(call) => Some(call),
                                _ => None,
                            };
                            item_failed(self.items[at], call)
                        } => {}
                    _ => break,
                },
            }
        }
        Some(start..end)
    }

    fn is_reply(&self, at: usize) -> bool {
        self.reply.contains(&at) && matches!(self.items[at].body, Body::Assistant { .. })
    }
    /// Everything between prompt and reply, and after it.
    fn hidden(&self) -> impl Iterator<Item = usize> + '_ {
        (1..self.items.len()).filter(|at| !self.is_reply(*at))
    }

    /// Names this turn with everything its activity shows.
    pub fn revision(&self) -> String {
        let mut parts: Vec<u8> = Vec::with_capacity(self.items.len() * 8 + 16);
        for number in [self.reply.start as u64, self.reply.end as u64] {
            parts.extend(number.to_le_bytes());
        }
        for item in &self.items {
            parts.extend(fingerprint(item).to_le_bytes());
        }
        digest_hex([b"turn".as_slice(), &parts])
    }

    pub fn row(&self, project: Projector<'_>, changes: &TurnChanges) -> Result<Option<Row>> {
        let reply: Vec<Record<'_>> = self
            .reply
            .clone()
            .filter(|at| self.is_reply(*at))
            .map(|at| project.row(self.items[at], None, PART_TEXT))
            .collect();
        let mut agents = AgentIndex::default();
        let mut counts: BTreeMap<&'static str, usize> = BTreeMap::new();
        let (mut failures, mut events, mut before_reply, mut total) = (0, 0, 0, 0);
        for at in self.hidden() {
            total += 1;
            before_reply += usize::from(at < self.reply.start);
            let (item, peer) = (self.items[at], self.peer(at));
            let peer = peer.map(|peer| &**peer);
            if let Some(entry) = project.agent(item, peer) {
                agents.add(entry);
            }
            let call = match (&item.body, peer.map(|peer| &peer.body)) {
                // Its call counts for both.
                (Body::Result(_), Some(_)) => continue,
                (Body::Notice(notice), _) => {
                    events += 1;
                    failures += usize::from(notice.tone == Tone::Danger);
                    continue;
                }
                // A message from another agent that joined the work.
                (Body::User(_), _) => {
                    events += 1;
                    continue;
                }
                (Body::Call(call), _) => Some(call),
                _ => None,
            };
            let category = match (&item.body, call) {
                (_, Some(call)) => Some(category(call.kind)),
                (Body::Result(_) | Body::Error { .. }, _) => Some("tool"),
                _ => None,
            };
            if let Some(category) = category {
                *counts.entry(category).or_default() += 1;
            }
            let failed = match (call, peer) {
                (Some(call), Some(result)) => item_failed(result, Some(call)),
                _ => item_failed(item, None),
            };
            failures += usize::from(failed);
        }
        let last = self.items.iter().rev().find_map(|item| match &item.body {
            Body::Assistant { text, .. } if !text.trim().is_empty() => Some(false),
            Body::Error { .. } => Some(false),
            Body::Notice(notice) if notice.kind == NoticeKind::Interruption => {
                Some(notice.tone != Tone::Danger)
            }
            _ => None,
        });
        let end = self.items[self.items.len() - 1];
        let turn = CompletedTurn {
            agents: agents.entries(),
            before_reply,
            changes: summary(
                project,
                recorded(self.items.iter().copied(), changes),
                edits(self.view, self.range.clone(), &self.links),
            )
            .map(|changes| limited(changes, FILES)),
            counts,
            duration: Some(Seconds(worked(&self.items))),
            end_id: end.id.clone(),
            events,
            failures,
            interrupted: last == Some(true),
            reply,
            revision: self.revision(),
            total,
        };
        let record =
            Record { completed_turn: Some(turn), ..project.row(self.items[0], None, ROW_TEXT) };
        let row = Row::new(&record, true)?;
        // Measured with the prompt, which has its own limit and is always sent.
        Ok((row.bytes() < REPLY_BYTES + ROW_TEXT).then_some(row))
    }

    /// The hidden work from `offset` on, as short lines in their order.
    pub fn activity(&self, project: Projector<'_>, offset: usize) -> Result<Activity> {
        let hidden: Vec<usize> = self.hidden().collect();
        let whole = Budget { slots: 32_768, bytes: (4 << 20) - (16 << 10) };
        let part = Budget { slots: 8_192, bytes: (1 << 20) - (16 << 10) };
        let mut budget = if offset == 0 { whole } else { part };
        loop {
            let mut timeline = Vec::new();
            let mut seen = FxHashSet::default();
            let mut bytes = 2;
            for &at in hidden.iter().skip(offset).take(budget.slots) {
                let row = self.line(project, at)?;
                bytes += row.get().len() + 1;
                if bytes > budget.bytes && !timeline.is_empty() {
                    break;
                }
                // The desktop refuses a page that repeats an id.
                let repeated = row.get() != "null" && !seen.insert(&self.items[at].id);
                timeline.push(if repeated { to_raw_value(&())? } else { row });
            }
            let next = offset + timeline.len();
            let next_offset = (next < hidden.len()).then_some(next);
            // The larger budget is only for a reply that holds everything.
            if next_offset.is_some() && budget.slots == whole.slots {
                budget = part;
                continue;
            }
            return Ok(Activity { timeline, next_offset, total: hidden.len() });
        }
    }

    fn line(&self, project: Projector<'_>, at: usize) -> Result<Box<RawValue>> {
        let (item, peer) = (self.items[at], self.peer(at).map(|peer| &**peer));
        Ok(match &item.body {
            Body::Call(_) | Body::Result(_) => match project.line(item, peer) {
                Some(Line::Tool(line)) => to_raw_value(&line)?,
                Some(Line::Media(line)) => to_raw_value(&line)?,
                None => to_raw_value(&())?,
            },
            _ => to_raw_value(&project.row(item, None, ROW_TEXT))?,
        })
    }

    /// A tool of this turn with its counterpart, by the id its line had.
    pub fn tool(&self, id: &str) -> Option<(&'a Arc<Item>, Option<&'a Arc<Item>>)> {
        let at = self.hidden().find(|at| *self.items[*at].id == *id)?;
        Some((self.items[at], self.peer(at)))
    }
}

#[derive(Clone, Copy)]
struct Budget {
    slots: usize,
    bytes: usize,
}

/// A part of a turn's activity. A result that its call stands for is `null`, so
/// that offsets count every item.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub timeline: Vec<Box<RawValue>>,
    pub next_offset: Option<usize>,
    pub total: usize,
}

fn category(kind: ToolKind) -> &'static str {
    match kind {
        ToolKind::Read | ToolKind::ViewImage => "read",
        ToolKind::Write => "create",
        ToolKind::Edit | ToolKind::FileChanges | ToolKind::EditNotebook => "edit",
        ToolKind::Shell => "run",
        ToolKind::Grep => "search",
        ToolKind::Glob => "list",
        ToolKind::WebFetch | ToolKind::WebSearch => "web",
        ToolKind::Ask => "ask",
        _ => "tool",
    }
}

/// Milliseconds of work, from the prompt to the last item. When the agent had
/// answered and another agent's message set it going again, the wait before the
/// message is left out. The desktop counts a live turn in the same way.
fn worked(items: &[&Arc<Item>]) -> i64 {
    let Some((first, rest)) = items.split_first() else { return 0 };
    let (mut worked, mut latest, mut settled) = (0, first.at.0, false);
    for item in rest {
        if item.at.0 > latest {
            if !(settled && matches!(item.body, Body::User(_))) {
                worked += item.at.0 - latest;
            }
            latest = item.at.0;
        }
        match &item.body {
            Body::Notice(_) => {}
            Body::Assistant { phase, .. } => settled = *phase != Some(Phase::Commentary),
            _ => settled = false,
        }
    }
    worked
}

#[cfg(test)]
mod tests;
