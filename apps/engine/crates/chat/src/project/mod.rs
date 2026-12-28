//! From an [`Item`] of any agent to the row a person sees.
//!
//! A row is a function of the item and, for tools, of its counterpart. Nothing
//! here looks at the rest of the conversation or keeps anything.

mod agents;
mod heading;
mod input;
mod media;
mod outcome;
mod sender;

pub use agents::Index as AgentIndex;
pub use input::Fields;
pub use media::{Shown, Source, file_link, is_upload};
pub use outcome::item_failed;
pub use sender::{Prompt, reference, starts};

use crate::{
    ports::Changes,
    text::{clip_result, cut, line, preview, short_json},
    wire::{
        AgentEntry, ChangeSummary, Heading, Inbound, Invocation, Kind, MediaLine, Notice,
        PART_TEXT, ROW_TEXT, Receipt, Record, ToolLine,
    },
};
use base::{clip_utf16, digest_hex};
use harness::{Body, Delivery, Item, NoticeKind, Phase, Tone, ToolCall, ToolResult};
use rustc_hash::FxHasher;
use std::{
    borrow::Cow,
    hash::Hasher,
    path::{Path, PathBuf},
};

/// What a row depends on besides its item.
#[derive(Clone, Copy)]
pub struct Projector<'a> {
    pub harness: &'a str,
    /// The harness can go back to before a prompt.
    pub can_edit: bool,
    /// Where files of people are kept.
    pub uploads: &'a [PathBuf],
    pub changes: &'a dyn Changes,
    /// See [`Changes::reported`].
    pub root: &'a Path,
}

impl Projector<'_> {
    /// The row of an item. Tools carry a heading; their evidence stays here
    /// until someone opens it. `peer` is the result of a call or the call of a
    /// result.
    pub fn row<'a>(&self, item: &'a Item, peer: Option<&Item>) -> Record<'a> {
        match (&item.body, peer.map(|peer| (peer, &peer.body))) {
            (Body::Call(call), Some((result_item, Body::Result(result)))) => Record {
                agent: agents::of_call(self.harness, item, call, Some(result_item)),
                receipt: Some(self.receipt(result_item, result, call)),
                ..self.call(item, call)
            },
            (Body::Call(call), _) => self.call(item, call),
            (Body::Result(result), Some((call_item, Body::Call(call)))) => {
                let titles = heading::of_call(call);
                Record {
                    agent: agents::of_result(self.harness, call_item, item),
                    invocation: Some(Invocation {
                        id: call_item.id.clone(),
                        tool_details: Heading {
                            meta: titles.meta,
                            revision: evidence_revision(call_item),
                            summary: Some(titles.summary),
                        },
                        tool_kind: Some(call.kind.as_str()),
                    }),
                    ..self.result(item, result, Some(call))
                }
            }
            (Body::Result(result), _) => self.result(item, result, None),
            _ => self.message(item, ROW_TEXT),
        }
    }

    /// Anything but a tool, with at most `units` of its text.
    pub fn message<'a>(&self, item: &'a Item, units: usize) -> Record<'a> {
        let base = Record { id: item.id.clone(), timestamp: item.at, ..Record::default() };
        let said = |kind, text: &'a str| {
            let (text, text_source) = preview(text, units);
            let truncated = text_source.is_some();
            Record { kind, text: text.into(), text_source, truncated, ..base.clone() }
        };
        match &item.body {
            Body::User(message) => {
                let prompt = Prompt::of(message);
                let mentions = prompt.mentions();
                let Prompt { envelope, sender } = prompt;
                let files = &envelope.attachments;
                let media =
                    media::of_message(item, &envelope.text, &message.images, files, self.uploads);
                let editable = message.editable
                    && self.can_edit
                    && sender.is_none()
                    && !envelope.text.trim().is_empty();
                let (text, text_source) = preview(&envelope.text, units);
                Record {
                    editable,
                    media: media.refs(),
                    mentions,
                    sender,
                    truncated: text_source.is_some(),
                    text: Cow::Owned(text.to_owned()),
                    text_source,
                    ..base
                }
            }
            Body::Assistant { text, phase, .. } => Record {
                assistant_phase: phase.map(|phase| match phase {
                    Phase::Commentary => "commentary",
                    Phase::Final => "final",
                }),
                media: media::of_answer(text).refs(),
                ..said(Kind::Assistant, text)
            },
            Body::Thinking { text } => said(Kind::Thinking, text),
            Body::Error { text } => Record { error: true, ..said(Kind::Error, text) },
            Body::Notice(notice) => self.notice(item, notice, units),
            // Callers send tools elsewhere. If one did not, show what it is.
            Body::Call(call) => self.call(item, call),
            Body::Result(result) => self.result(item, result, None),
        }
    }

    fn notice(&self, item: &Item, notice: &harness::Notice, units: usize) -> Record<'static> {
        let title = line(&notice.title, 240).unwrap_or_else(|| "Notice".into());
        let detail = notice.detail.trim();
        let whole = if detail.is_empty() { title.clone() } else { format!("{title}\n\n{detail}") };
        let (text, text_source) = preview(&whole, units);
        let inbound = notice.inbound.as_ref().filter(|_| notice.kind == NoticeKind::Agent);
        Record {
            agent: agents::of_notice(item, notice),
            error: notice.tone == Tone::Danger,
            id: item.id.clone(),
            kind: Kind::System,
            notice: Some(Notice {
                inbound: inbound.map(inbound_wire),
                kind: notice_kind(notice.kind),
                title,
                tone: match notice.tone {
                    Tone::Info => "info",
                    Tone::Success => "success",
                    Tone::Warning => "warning",
                    Tone::Danger => "danger",
                },
            }),
            truncated: text_source.is_some(),
            text: Cow::Owned(text.to_owned()),
            text_source,
            timestamp: item.at,
            ..Record::default()
        }
    }

    fn call(&self, item: &Item, call: &ToolCall) -> Record<'static> {
        let titles = heading::of_call(call);
        Record {
            agent: agents::of_call(self.harness, item, call, None),
            tool_details: Some(Heading {
                meta: titles.meta,
                revision: evidence_revision(item),
                summary: Some(titles.summary),
            }),
            ..tool(item, Kind::ToolUse, Some(call))
        }
    }

    fn result(&self, item: &Item, result: &ToolResult, call: Option<&ToolCall>) -> Record<'static> {
        let outcome = outcome::of_result(result, call);
        let kind = call.map(|call| call.kind);
        let meta = heading::of_result(kind, result, outcome.failed, outcome.execution.as_ref());
        Record {
            changes: self.changed(result, call, outcome.failed),
            error: outcome.failed,
            media: media::of_result(item, &result.images).refs(),
            tool_details: Some(Heading { meta, revision: evidence_revision(item), summary: None }),
            tool_id: Some(result.call_id.clone()),
            ..tool(item, Kind::ToolResult, call)
        }
    }

    fn changed(
        &self,
        result: &ToolResult,
        call: Option<&ToolCall>,
        failed: bool,
    ) -> Option<ChangeSummary> {
        let call = call.filter(|call| call.kind.may_write() && !failed)?;
        let changes = self.changes.reported(&[(call, result)], self.root)?;
        Some(limited(changes, 200))
    }

    fn receipt(&self, item: &Item, result: &ToolResult, call: &ToolCall) -> Receipt {
        let outcome = outcome::of_result(result, Some(call));
        let meta =
            heading::of_result(Some(call.kind), result, outcome.failed, outcome.execution.as_ref());
        Receipt {
            error: outcome.failed,
            id: item.id.clone(),
            tool_details: Heading { meta, revision: evidence_revision(item), summary: None },
        }
    }

    /// The evidence behind a tool's heading: its input, or its output. `None`
    /// for anything else.
    pub fn evidence<'a>(&self, item: &'a Item, call: Option<&ToolCall>) -> Option<Record<'a>> {
        match &item.body {
            Body::Call(call) => {
                let (input, truncated) = short_json(call.input.as_str(), PART_TEXT);
                let execution = outcome::of_call(call);
                Some(Record {
                    execution,
                    input,
                    truncated,
                    ..tool(item, Kind::ToolUse, Some(call))
                })
            }
            Body::Result(result) => {
                let outcome = outcome::of_result(result, call);
                let (text, truncated) = clip_result(&result.text, PART_TEXT);
                Some(Record {
                    error: outcome.failed,
                    execution: outcome.execution,
                    text: text.into(),
                    tool_id: Some(result.call_id.clone()),
                    truncated,
                    ..tool(item, Kind::ToolResult, call)
                })
            }
            _ => None,
        }
    }

    /// A tool in the activity of a folded turn. `None` for a result that its
    /// call already stands for.
    pub fn line(&self, item: &Item, peer: Option<&Item>) -> Option<Line> {
        match (&item.body, peer.map(|peer| (peer, &peer.body))) {
            (Body::Call(call), peer) => {
                let result = match peer {
                    Some((item, Body::Result(result))) => Some((item, result)),
                    _ => None,
                };
                let outcome = result.map(|(_, result)| outcome::of_result(result, Some(call)));
                let failed = outcome.as_ref().is_some_and(|outcome| outcome.failed);
                let titles = heading::of_call(call);
                let meta = result.zip(outcome.as_ref()).and_then(|((_, result), outcome)| {
                    let execution = outcome.execution.as_ref();
                    heading::of_result(Some(call.kind), result, failed, execution)
                });
                let row = ToolLine {
                    agent: agents::of_call(self.harness, item, call, result.map(|(item, _)| item)),
                    error: failed,
                    id: item.id.clone(),
                    kind: "call",
                    result_id: result.map(|(item, _)| item.id.clone()),
                    tool_kind: Some(call.kind.as_str()),
                    tool_name: Some(cut(&call.title, 1000)),
                    label: titles.summary,
                    media: vec![],
                    meta: meta.or(titles.meta),
                };
                Some(Line::Tool(Box::new(row)))
            }
            (Body::Result(result), peer) => {
                let call = match peer {
                    Some((item, Body::Call(call))) => Some((item, call)),
                    _ => None,
                };
                let outcome = outcome::of_result(result, call.map(|(_, call)| call));
                let media = if outcome.failed {
                    vec![]
                } else {
                    media::of_result(item, &result.images).refs()
                };
                let agent = call
                    .and_then(|(call, _)| agents::of_result(self.harness, call, item))
                    .filter(has_reply);
                if let Some((call, _)) = call
                    && agent.is_none()
                {
                    return (!media.is_empty()).then(|| {
                        Line::Media(MediaLine {
                            call_id: call.id.clone(),
                            id: item.id.clone(),
                            kind: "media",
                            media,
                        })
                    });
                }
                let kind = call.map(|(_, call)| call.kind);
                let execution = outcome.execution.as_ref();
                let meta = heading::of_result(kind, result, outcome.failed, execution);
                let row = ToolLine {
                    agent,
                    error: outcome.failed,
                    id: item.id.clone(),
                    kind: "result",
                    media,
                    tool_kind: kind.map(harness::ToolKind::as_str),
                    tool_name: None,
                    label: "Tool result".into(),
                    meta,
                    result_id: None,
                };
                Some(Line::Tool(Box::new(row)))
            }
            _ => None,
        }
    }

    pub fn agent(&self, item: &Item, peer: Option<&Item>) -> Option<AgentEntry> {
        match &item.body {
            Body::Call(call) => agents::of_call(self.harness, item, call, peer),
            Body::Notice(notice) => agents::of_notice(item, notice),
            _ => None,
        }
    }

    pub fn shown(&self, item: &Item) -> Shown {
        match &item.body {
            Body::User(message) => {
                let envelope = Prompt::of(message).envelope;
                let files = &envelope.attachments;
                media::of_message(item, &envelope.text, &message.images, files, self.uploads)
            }
            Body::Assistant { text, .. } => media::of_answer(text),
            Body::Result(result) => media::of_result(item, &result.images),
            _ => Shown::default(),
        }
    }
}

pub enum Line {
    Tool(Box<ToolLine>),
    Media(MediaLine),
}

fn has_reply(entry: &AgentEntry) -> bool {
    entry.result.as_ref().is_some_and(|result| result.reply.is_some())
}

fn tool(item: &Item, kind: Kind, call: Option<&ToolCall>) -> Record<'static> {
    Record {
        id: item.id.clone(),
        kind,
        timestamp: item.at,
        tool_id: call.map(|call| call.call_id.clone()),
        tool_kind: call.map(|call| call.kind.as_str()),
        tool_name: call.map(|call| cut(&call.title, 1000)),
        ..Record::default()
    }
}

/// In UTF-16 units.
const NOTICE: usize = 1000;

/// Keep the first files and say how many there are.
pub fn limited(mut changes: ChangeSummary, files: usize) -> ChangeSummary {
    if changes.files.len() > files {
        let sum = |count: fn(&crate::wire::ChangedFile) -> u64| {
            changes.files.iter().map(count).sum::<u64>()
        };
        let all = crate::wire::LineTotals {
            added: sum(|file| file.added),
            deleted: sum(|file| file.deleted),
        };
        changes.line_totals.get_or_insert(all);
        changes.total = changes.total.max(changes.files.len());
        changes.files.truncate(files);
    }
    if let Some(notice) = &mut changes.notice {
        *notice = clip_utf16(notice, NOTICE).text.to_owned();
    }
    changes
}

fn inbound_wire(inbound: &harness::Inbound) -> Inbound {
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_');
    let agent_id = inbound.agent_id.clone();
    Inbound {
        agent_id: agent_id.filter(|id| (1..=256).contains(&id.len()) && id.chars().all(plain)),
        delivery: match inbound.delivery {
            Delivery::Message => "message",
            Delivery::Assignment => "assignment",
            Delivery::Completed => "completed",
            Delivery::Failed => "failed",
            Delivery::Stopped => "stopped",
            Delivery::Unavailable => "unavailable",
        },
        name: inbound.name.as_deref().and_then(|name| line(name, 240)),
        withheld: inbound.withheld,
    }
}

fn notice_kind(kind: NoticeKind) -> &'static str {
    match kind {
        NoticeKind::Skill => "skill",
        NoticeKind::Interruption => "interruption",
        NoticeKind::Background => "background",
        NoticeKind::Compaction => "compaction",
        NoticeKind::Permission => "permission",
        NoticeKind::Hook => "hook",
        NoticeKind::Retry => "retry",
        NoticeKind::Notification => "notification",
        NoticeKind::Model => "model",
        NoticeKind::Agent => "agent",
    }
}

/// Names the exact evidence behind a tool row.
pub fn evidence_revision(item: &Item) -> String {
    digest_hex([item.id.as_bytes(), &fingerprint(item).to_le_bytes()])
}

/// A number that changes with anything a row or its evidence shows. Quick, and
/// the same in every run, so that a cached opening stays valid. The time is left
/// out, and where an image is stored: both may differ between what an agent
/// reports and what it saves a moment later.
pub fn fingerprint(item: &Item) -> u64 {
    let mut hash = FxHasher::default();
    let hash = &mut hash;
    let text = |hash: &mut FxHasher, text: &str| {
        hash.write_usize(text.len());
        hash.write(text.as_bytes());
    };
    let maybe = |hash: &mut FxHasher, value: Option<&str>| {
        hash.write_u8(u8::from(value.is_some()));
        text(hash, value.unwrap_or_default());
    };
    text(hash, &item.id);
    match &item.body {
        Body::User(message) => {
            hash.write_u8(1);
            text(hash, &message.text);
            hash.write_usize(message.images.len());
            hash.write_u8(u8::from(message.editable) << 1 | u8::from(message.steered));
        }
        Body::Assistant { text: said, phase, plan } => {
            hash.write_u8(2);
            text(hash, said);
            hash.write_u8(phase.map_or(0, |phase| phase as u8 + 1) << 1 | u8::from(*plan));
        }
        Body::Thinking { text: said } => {
            hash.write_u8(3);
            text(hash, said);
        }
        Body::Call(call) => {
            hash.write_u8(4);
            for part in [&call.call_id, &call.title, &call.name] {
                text(hash, part);
            }
            hash.write_u8(call.kind as u8);
            text(hash, call.input.as_str());
            if let Some(agent) = &call.agent {
                text(hash, &agent.id);
                maybe(hash, agent.model.as_deref());
                hash.write_u8(agent.status.map_or(0, |status| status as u8 + 1));
                maybe(hash, agent.detail.as_deref());
            }
        }
        Body::Result(result) => {
            hash.write_u8(5);
            text(hash, &result.call_id);
            text(hash, &result.text);
            hash.write_u8(u8::from(result.failed));
            hash.write_usize(result.images.len());
            if let Some(known) = &result.execution {
                hash.write_i64(known.exit_code.unwrap_or(i64::MIN));
                maybe(hash, known.cwd.as_deref());
                hash.write_u8(known.interrupted.map_or(0, |yes| u8::from(yes) + 1));
                hash.write_u8(u8::from(known.output_is_text));
            }
            maybe(hash, result.detail.as_ref().map(harness::Json::as_str));
        }
        Body::Notice(notice) => {
            hash.write_u8(6);
            hash.write_u8(notice.kind as u8);
            hash.write_u8(notice.tone as u8);
            text(hash, &notice.title);
            text(hash, &notice.detail);
            if let Some(inbound) = &notice.inbound {
                maybe(hash, inbound.name.as_deref());
                maybe(hash, inbound.agent_id.as_deref());
                hash.write_u8(inbound.delivery as u8);
                hash.write_u8(u8::from(inbound.withheld));
            }
        }
        Body::Error { text: said } => {
            hash.write_u8(7);
            text(hash, said);
        }
    }
    hash.finish()
}
