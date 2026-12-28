//! Messages to items.
//!
//! Ids come from Claude's own, so that an item streamed live is the same item
//! when the transcript is read later:
//!
//! | Item | Id |
//! | --- | --- |
//! | Text, thinking | API message id and block index, `msg_01…:2` |
//! | Tool call | Its tool use id |
//! | Tool result | The call's id and `:result` |
//! | Prompt, notice | The message's UUID. For a prompt that is the UUID we chose |
//! | End of background work | The id of that run, `task:…` |

use crate::{
    agents::{self, Agents},
    notices,
    record::{Attachment, Block, Message, Origin, Record},
    words::{self, Finished, Peer, Said, notice},
};
use base::Millis;
use harness::{
    Body, Delivery, Execution, Image, Inbound, Item, ItemId, Json, Notice, NoticeKind, Phase, Tone,
    ToolCall, ToolKind, ToolResult, UserMessage, WorkStatus, tool,
};
use memchr::memmem;
use rustc_hash::FxHashMap;
use serde::Deserialize;
use serde_json::value::RawValue;
use std::{borrow::Cow, sync::Arc};

/// Where the bytes of images are.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Images {
    /// In the item, because nothing is saved yet.
    Inline,
    /// In the transcript, to be read when shown.
    Saved,
}

/// Translates one conversation, oldest message first. It remembers what later
/// messages refer back to.
pub struct Reader {
    images: Images,
    /// The API message being read and how many of its blocks have been seen.
    message: Option<(Arc<str>, usize)>,
    /// Calls without a result.
    open: FxHashMap<ItemId, ToolKind>,
    pub agents: Agents,
}

impl Reader {
    pub fn new(images: Images) -> Self {
        Self { images, message: None, open: FxHashMap::default(), agents: Agents::default() }
    }

    /// Items to add, or to put in the place of earlier ones with the same id.
    /// `line` is the text `record` was read from.
    pub fn read(&mut self, record: &Record<'_>, line: &[u8], out: &mut Vec<Item>) {
        let at = record.at();
        match record.kind {
            "assistant" => self.assistant(record, at, out),
            "user" => self.user(record, at, out),
            "attachment" => self.attachment(record, at, out),
            "system" => {
                if let (Some(id), Some(notice)) = (record.uuid, notices::read(record, line)) {
                    out.push(Item { id: id.into(), at, body: Body::Notice(notice) });
                }
            }
            _ => {}
        }
    }

    fn assistant(&mut self, record: &Record<'_>, at: Millis, out: &mut Vec<Item>) {
        let Some(message) = &record.message else { return };
        let Some(id) = message.id.or(record.uuid) else { return };
        let blocks = message.blocks();
        let first = self.block_index(id, blocks.len(), record.block);
        let phase = message.stop_reason.and_then(phase);
        for (offset, block) in blocks.iter().enumerate() {
            let index = first + offset;
            let body = if let Some(text) = &block.text {
                if record.is_command_output() {
                    let command = record.command.as_ref().and_then(|run| run.command.as_deref());
                    let Some(notice) = words::command_output(text, command, Tone::Info) else {
                        continue;
                    };
                    let id = record.uuid.unwrap_or(id).into();
                    out.push(Item { id, at, body: Body::Notice(notice) });
                    continue;
                }
                let filler = message.model == Some("<synthetic>")
                    && matches!(words::read(text, None, false), Said::Nothing);
                if text.trim().is_empty() || filler {
                    continue;
                }
                let text = text.clone().into_owned();
                if record.is_api_error() {
                    Body::Error { text }
                } else {
                    Body::Assistant { text, phase, plan: false }
                }
            } else if let Some(text) = &block.thinking {
                if text.trim().is_empty() {
                    continue;
                }
                Body::Thinking { text: text.clone().into_owned() }
            } else if block.kind.ends_with("tool_use") {
                out.extend(self.call(block, at));
                continue;
            } else if block.kind.ends_with("tool_result") {
                self.result(block, None, at, out);
                continue;
            } else {
                continue;
            };
            out.push(Item { id: block_id(id, index), at, body });
        }
    }

    /// Claude Code saves each block of a reply as its own record. Newer
    /// versions number them; before that their order is the number.
    fn block_index(&mut self, id: &str, count: usize, known: Option<usize>) -> usize {
        let seen = match &self.message {
            Some((current, seen)) if **current == *id => *seen,
            _ => 0,
        };
        let first = known.unwrap_or(seen);
        self.message = Some((id.into(), first + count));
        first
    }

    fn call(&mut self, block: &Block<'_>, at: Millis) -> Option<Item> {
        let id: ItemId = block.id?.into();
        let name = block.name.as_deref().unwrap_or_default();
        let input = block.input.and_then(|raw| serde_json::from_str(raw.get()).ok());
        let tool = tool::classify(name, input.unwrap_or_default());
        let mut call = ToolCall {
            call_id: id.clone(),
            kind: tool.kind,
            title: tool.title.into(),
            name: name.into(),
            input: Json::from_value(&tool.input),
            agent: None,
        };
        self.agents.address(&mut call);
        self.open.insert(id.clone(), call.kind);
        let item = Item { id, at, body: Body::Call(call) };
        self.agents.called(&item);
        Some(item)
    }

    fn user(&mut self, record: &Record<'_>, at: Millis, out: &mut Vec<Item>) {
        let (Some(id), Some(message)) = (record.uuid, &record.message) else { return };
        if record.is_summary() {
            return;
        }
        let blocks = message.blocks();
        let (results, said): (Vec<_>, Vec<_>) =
            blocks.into_iter().partition(|block| block.kind.ends_with("tool_result"));
        for block in &results {
            self.result(block, record.outcome, at, out);
        }
        let run = record.origin.as_ref().and_then(|origin| origin.run);
        let context =
            Context { id, at, origin: record.origin.as_ref(), meta: record.is_meta(), run };
        self.said(&said, &context, false, out);
    }

    /// Messages that joined a running turn are filed as attachments.
    fn attachment(&mut self, record: &Record<'_>, at: Millis, out: &mut Vec<Item>) {
        let (Some(id), Some(raw)) = (record.uuid, record.attachment) else { return };
        // Most attachments are long lists of tools and skills for the model.
        let mentions = |kind: &str| memmem::find(raw.get().as_bytes(), kind.as_bytes()).is_some();
        if !mentions("\"queued_command\"") && !mentions("\"hook_") {
            return;
        }
        let Ok(attachment) = serde_json::from_str::<Attachment<'_>>(raw.get()) else { return };
        if let Some(notice) = notices::hook(&attachment) {
            out.push(Item { id: id.into(), at, body: Body::Notice(notice) });
        }
        let Some(prompt) = attachment.prompt else { return };
        let context = Context {
            id: attachment.source_uuid.unwrap_or(id),
            at,
            origin: attachment.origin.as_ref(),
            meta: attachment.meta == Some(true),
            run: attachment.run,
        };
        self.said(&Block::list(prompt), &context, true, out);
    }

    fn said(
        &mut self,
        blocks: &[Block<'_>],
        context: &Context<'_>,
        steered: bool,
        out: &mut Vec<Item>,
    ) {
        let mut words = String::new();
        for (index, block) in blocks.iter().enumerate() {
            let Some(text) = &block.text else { continue };
            let notice = match words::read(text, context.origin, context.meta) {
                Said::Person(text) => {
                    join(&mut words, &text);
                    continue;
                }
                Said::Nothing => continue,
                Said::Finished(end) => {
                    self.finished(&end, context.run, context.at, out);
                    continue;
                }
                Said::Notice(notice) => notice,
                Said::Peer(peer) => self.peer(peer),
            };
            let id = match blocks.len() {
                1 => context.id.into(),
                _ => block_id(context.id, index),
            };
            out.push(Item { id, at: context.at, body: Body::Notice(notice) });
        }
        let images = self.pictures(blocks);
        // Images alone can also come from Claude Code, as context for the model.
        if !words.trim().is_empty() || (!images.is_empty() && !context.meta) {
            let message = UserMessage { text: words, images, editable: !steered, steered };
            out.push(Item { id: context.id.into(), at: context.at, body: Body::User(message) });
        }
    }

    fn pictures(&self, blocks: &[Block<'_>]) -> Vec<Image> {
        let sources = blocks.iter().filter(|block| block.kind == "image");
        sources
            .filter_map(|block| block.source.as_ref())
            .enumerate()
            .filter_map(|(index, source)| {
                let mime = source.media_type?.into();
                Some(match self.images {
                    Images::Saved => Image::Saved { mime, index },
                    Images::Inline => {
                        let data: Cow<'_, str> = serde_json::from_str(source.data?.get()).ok()?;
                        Image::Inline { mime, data: data.into() }
                    }
                })
            })
            .collect()
    }

    fn result(
        &mut self,
        block: &Block<'_>,
        outcome: Option<&RawValue>,
        at: Millis,
        out: &mut Vec<Item>,
    ) {
        let Some(call) = block.tool_use_id else { return };
        let blocks = block.content.map(Block::list).unwrap_or_default();
        let mut text = String::new();
        for part in &blocks {
            match (&part.text, &part.tool_name) {
                (Some(words), _) | (None, Some(words)) => join(&mut text, words),
                _ => {}
            }
        }
        let failed = block.is_error == Some(true);
        out.extend(self.agents.answered(call, outcome, &text, failed));
        let kind = self.open.remove(call);
        let result = ToolResult {
            call_id: call.into(),
            failed,
            images: self.pictures(&blocks),
            execution: kind
                .filter(|kind| matches!(kind, ToolKind::Shell | ToolKind::Read))
                .and_then(|_| execution(outcome, &text, failed)),
            detail: kind.and_then(|kind| detail(kind, outcome)),
            text,
        };
        out.push(Item { id: format!("{call}:result").into(), at, body: Body::Result(result) });
    }

    /// Background work ended. Also used for the live event, which says the same.
    pub fn finished(
        &mut self,
        end: &Finished<'_>,
        run: Option<&str>,
        at: Millis,
        out: &mut Vec<Item>,
    ) {
        let (status, tone, delivery, outcome) = match end.status {
            "completed" => (WorkStatus::Completed, Tone::Success, Delivery::Completed, "finished"),
            "failed" => (WorkStatus::Error, Tone::Danger, Delivery::Failed, "failed"),
            _ => (WorkStatus::Stopped, Tone::Info, Delivery::Stopped, "stopped"),
        };
        let id = match run {
            Some(run) => format!("task:{run}"),
            None => format!("task:{}:{}", end.task, end.status),
        };
        let agent = self.agents.find(end.task, end.call);
        let body = match agent {
            Some(agent) => {
                out.extend(self.agents.finished(&agent, status));
                let detail = agents::report(end.report.unwrap_or_default());
                let mut notice =
                    notice(NoticeKind::Agent, tone, format!("Agent {outcome}"), &detail);
                notice.inbound = Some(Inbound {
                    name: self.agents.label(&agent).map(|label| label.to_string()),
                    agent_id: Some(agent),
                    delivery,
                    withheld: false,
                });
                notice
            }
            None => {
                let title = format!("Background task {outcome}");
                notice(NoticeKind::Background, tone, title, end.summary)
            }
        };
        out.push(Item { id: id.into(), at, body: Body::Notice(body) });
    }

    fn peer(&self, peer: Peer<'_>) -> Notice {
        let agent = match peer.agent {
            Some(agent) => Some(agent.into()),
            None => peer.from.as_deref().and_then(|from| self.agents.named(from)),
        };
        let label = agent.as_deref().and_then(|agent| self.agents.label(agent));
        let name = label
            .map(|label| label.to_string())
            .or_else(|| peer.name.map(Cow::into_owned))
            // An id is not a name anyone would recognize.
            .or_else(|| peer.from.filter(|from| !looks_random(from)).map(Cow::into_owned));
        let what = if peer.report { "Report" } else { "Message" };
        let title = format!("{what} from {}", name.as_deref().unwrap_or("an agent"));
        let mut notice = notice(NoticeKind::Agent, Tone::Info, title, &peer.body);
        notice.inbound = Some(Inbound {
            name,
            agent_id: agent,
            delivery: if peer.report { Delivery::Completed } else { Delivery::Message },
            withheld: peer.body.is_empty(),
        });
        notice
    }
}

struct Context<'a> {
    id: &'a str,
    at: Millis,
    origin: Option<&'a Origin<'a>>,
    meta: bool,
    run: Option<&'a str>,
}

pub fn block_id(message: &str, index: usize) -> ItemId {
    format!("{message}:{index}").into()
}

/// Whether the agent said this on the way or as its answer.
pub fn phase(stop_reason: &str) -> Option<Phase> {
    match stop_reason {
        "tool_use" | "pause_turn" => Some(Phase::Commentary),
        "end_turn" | "stop_sequence" | "max_tokens" => Some(Phase::Final),
        _ => None,
    }
}

/// Separate texts become separate lines.
pub fn join(text: &mut String, more: &str) {
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(more);
}

fn looks_random(name: &str) -> bool {
    name.len() >= 12 && name.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

fn execution(outcome: Option<&RawValue>, text: &str, failed: bool) -> Option<Execution> {
    #[derive(Deserialize)]
    struct Output<'a> {
        #[serde(borrow)]
        stdout: Option<&'a RawValue>,
        interrupted: Option<bool>,
        #[serde(borrow, rename = "backgroundTaskId")]
        detached: Option<&'a RawValue>,
    }
    if failed {
        let code = text.strip_prefix("Exit code ")?.lines().next()?.trim().parse().ok();
        return Some(Execution { exit_code: code, ..Execution::default() });
    }
    let output: Output<'_> = serde_json::from_str(outcome?.get()).ok()?;
    output.stdout?;
    let ended = output.detached.is_none() && output.interrupted != Some(true);
    Some(Execution {
        exit_code: ended.then_some(0),
        cwd: None,
        interrupted: output.interrupted,
        output_is_text: ended && !text.starts_with("(Bash completed with no output)"),
    })
}

/// The parts of a tool's structured result that its text does not say: the
/// patch an edit made, or the answers to a question. The rest repeats file
/// contents and is left out.
fn detail(kind: ToolKind, outcome: Option<&RawValue>) -> Option<Json> {
    #[derive(Deserialize, serde::Serialize)]
    struct Detail<'a> {
        #[serde(borrow, rename = "filePath", skip_serializing_if = "Option::is_none")]
        path: Option<&'a RawValue>,
        #[serde(borrow, rename = "structuredPatch", skip_serializing_if = "Option::is_none")]
        patch: Option<&'a RawValue>,
        #[serde(borrow, skip_serializing_if = "Option::is_none")]
        answers: Option<&'a RawValue>,
    }
    use ToolKind as K;
    if !matches!(kind, K::Write | K::Edit | K::EditNotebook | K::Ask) {
        return None;
    }
    let detail: Detail<'_> = serde_json::from_str(outcome?.get()).ok()?;
    if detail.patch.is_none() && detail.answers.is_none() {
        return None;
    }
    serde_json::value::to_raw_value(&detail).ok().map(|raw| Json::from_raw(&raw))
}

/// The base64 text of the image with this index in a saved item.
pub fn saved_image(record: &Record<'_>, item: &str, index: usize) -> Option<String> {
    let message = record.message.as_ref();
    let blocks = match (message, record.attachment) {
        (Some(message), _) => message.blocks(),
        (None, Some(raw)) => {
            let attachment: Attachment<'_> = serde_json::from_str(raw.get()).ok()?;
            attachment.prompt.filter(|_| attachment.source_uuid == Some(item)).map(Block::list)?
        }
        _ => return None,
    };
    let blocks = match item.strip_suffix(":result") {
        Some(call) => {
            let result = blocks.iter().find(|block| block.tool_use_id == Some(call))?;
            Block::list(result.content?)
        }
        // The id may also be here as the parent of another message.
        None if message.is_some() && record.uuid != Some(item) => return None,
        None => blocks,
    };
    let mut sources = blocks.iter().filter(|b| b.kind == "image").filter_map(|b| b.source.as_ref());
    serde_json::from_str(sources.nth(index)?.data?.get()).ok()
}

/// Whether the model wrote this message, rather than Claude Code itself.
pub fn is_reply(message: &Message<'_>) -> bool {
    message.model != Some("<synthetic>")
}
