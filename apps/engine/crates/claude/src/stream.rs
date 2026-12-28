//! The reply being written right now.
//!
//! Text arrives in pieces, then once more as a finished block. A request that
//! fails half-way is made again, and what it had produced is withdrawn unless
//! Claude Code finished, and so saved, the block.

use crate::{
    reader::{block_id, phase},
    record::Usage,
};
use base::Millis;
use harness::{Body, Event, Item, ItemId, Phase};
use serde::Deserialize;
use std::{borrow::Cow, sync::Arc};

#[derive(Default)]
pub struct Stream {
    reply: Option<Reply>,
}

struct Reply {
    id: String,
    /// The block now being written.
    block: usize,
    unfinished: Vec<Partial>,
    /// Finished texts. Whether they were the answer is known only at the end.
    texts: Vec<Item>,
    /// What the request took, told when the reply starts.
    usage: Usage,
}
struct Partial {
    id: ItemId,
    thinking: bool,
    text: String,
    /// White space alone is not shown, and not saved either.
    shown: bool,
}

#[derive(Deserialize)]
pub struct StreamEvent<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    index: Option<usize>,
    message: Option<Start<'a>>,
    #[serde(borrow)]
    content_block: Option<Piece<'a>>,
    #[serde(borrow)]
    delta: Option<Piece<'a>>,
    usage: Option<Usage>,
}
#[derive(Deserialize)]
struct Start<'a> {
    id: &'a str,
    usage: Option<Usage>,
}
#[derive(Default, Deserialize)]
#[serde(default)]
struct Piece<'a> {
    #[serde(rename = "type")]
    kind: Option<&'a str>,
    #[serde(borrow)]
    text: Option<Cow<'a, str>>,
    #[serde(borrow)]
    thinking: Option<Cow<'a, str>>,
    stop_reason: Option<&'a str>,
}

impl StreamEvent<'_> {
    /// The API answered; any trouble before this is over.
    pub fn is_start(&self) -> bool {
        self.kind == "message_start"
    }
}

impl Stream {
    pub fn event(&mut self, event: &StreamEvent<'_>, out: &mut Vec<Event>) {
        match event.kind {
            "message_start" => {
                self.abandon(out);
                self.reply = event.message.as_ref().map(|message| Reply {
                    id: message.id.to_owned(),
                    block: 0,
                    unfinished: vec![],
                    texts: vec![],
                    usage: message.usage.unwrap_or_default(),
                });
            }
            "content_block_start" => {
                let (Some(reply), Some(index)) = (&mut self.reply, event.index) else { return };
                reply.block = index;
                let Some(block) = &event.content_block else { return };
                let thinking = block.kind == Some("thinking");
                if thinking || block.kind == Some("text") {
                    let id = block_id(&reply.id, index);
                    let partial = Partial { id, thinking, text: String::new(), shown: false };
                    reply.unfinished.push(partial);
                    reply.append(block, out);
                }
            }
            "content_block_delta" => {
                if let (Some(reply), Some(delta)) = (&mut self.reply, &event.delta) {
                    reply.append(delta, out);
                }
            }
            "message_delta" => {
                let reason = event.delta.as_ref().and_then(|delta| delta.stop_reason);
                if let (Some(reply), Some(phase)) = (&mut self.reply, reason.and_then(phase)) {
                    reply.close(phase, out);
                }
            }
            "message_stop" => {
                // Without a reason before it, the reply was cut short. Claude
                // Code saves what there is as if it had been complete.
                if let Some(reply) = &mut self.reply {
                    reply.close(Phase::Final, out);
                }
                self.abandon(out);
            }
            _ => {}
        }
    }

    /// The tokens in the context once this event ends the reply.
    pub fn usage(&self, event: &StreamEvent<'_>) -> Option<Usage> {
        let (start, end) = (self.reply.as_ref()?.usage, event.usage?);
        Some(Usage {
            input_tokens: end.input_tokens.or(start.input_tokens),
            cache_creation_input_tokens: end
                .cache_creation_input_tokens
                .or(start.cache_creation_input_tokens),
            cache_read_input_tokens: end.cache_read_input_tokens.or(start.cache_read_input_tokens),
            output_tokens: end.output_tokens,
        })
    }

    /// The number of the block that a finished message holds. The message
    /// itself does not say.
    pub fn block(&self, message: &str) -> Option<usize> {
        self.reply.as_ref().filter(|reply| reply.id == message).map(|reply| reply.block)
    }

    /// The reply was stopped, so none of it was the answer.
    pub fn aborted(&mut self) {
        if let Some(reply) = &mut self.reply {
            reply.texts.clear();
        }
    }

    /// A finished block. Only sent when the pieces do not already add up to it.
    pub fn finished(&mut self, item: Item, out: &mut Vec<Event>) {
        let text = match &item.body {
            Body::Assistant { text, .. } | Body::Thinking { text } => text,
            _ => return out.push(Event::Item(Arc::new(item))),
        };
        let partials = self.reply.as_mut().map(|reply| &mut reply.unfinished);
        let streamed = partials.and_then(|partials| {
            let index = partials.iter().position(|partial| partial.id == item.id)?;
            Some(partials.remove(index))
        });
        let complete = streamed.is_some_and(|partial| partial.shown && partial.text == *text);
        if let Some(reply) = &mut self.reply
            && matches!(item.body, Body::Assistant { .. })
        {
            reply.texts.push(item.clone());
        }
        if !complete {
            out.push(Event::Item(Arc::new(item)));
        }
    }

    /// Nothing more comes for this reply. Withdraw what was not finished.
    pub fn abandon(&mut self, out: &mut Vec<Event>) {
        let Some(reply) = self.reply.take() else { return };
        let shown = reply.unfinished.into_iter().filter(|partial| partial.shown);
        out.extend(shown.map(|partial| Event::Remove { id: partial.id }));
    }
}

impl Reply {
    fn close(&mut self, phase: Phase, out: &mut Vec<Event>) {
        for mut item in self.texts.drain(..) {
            if let Body::Assistant { phase: known, .. } = &mut item.body {
                *known = Some(phase);
            }
            out.push(Event::Item(Arc::new(item)));
        }
    }

    fn append(&mut self, piece: &Piece<'_>, out: &mut Vec<Event>) {
        let id = block_id(&self.id, self.block);
        let Some(partial) = self.unfinished.iter_mut().find(|partial| partial.id == id) else {
            return;
        };
        let more = if partial.thinking { &piece.thinking } else { &piece.text };
        let Some(more) = more.as_deref().filter(|more| !more.is_empty()) else { return };
        partial.text.push_str(more);
        if partial.shown {
            out.push(Event::Append { id, text: more.to_owned() });
        } else if !partial.text.trim().is_empty() {
            partial.shown = true;
            let text = partial.text.clone();
            let body = if partial.thinking {
                Body::Thinking { text }
            } else {
                Body::Assistant { text, phase: None, plan: false }
            };
            out.push(Event::Item(Arc::new(Item { id, at: Millis::now(), body })));
        }
    }
}
