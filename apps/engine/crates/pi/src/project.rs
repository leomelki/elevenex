//! Turns Pi's messages into items.
//!
//! The live stream and the session file carry the same message objects, so
//! both go through here. That is why live and saved items agree, ids included:
//! an id is the message's role and its own timestamp.

use base::{Millis, digest_hex};
use harness::{
    Body, Execution, Image, Item, ItemId, Json, Notice, NoticeKind, Phase, Tone, ToolCall,
    ToolResult, UserMessage, tool::Classified,
};
use serde::{Deserialize, Deserializer, de};
use serde_json::{Value, json, value::RawValue};
use std::{borrow::Cow, fmt, sync::Arc};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message<'a> {
    #[serde(borrow)]
    pub role: Cow<'a, str>,
    #[serde(borrow, default)]
    pub content: Blocks<'a>,
    #[serde(default)]
    pub timestamp: Option<Value>,
    #[serde(default)]
    pub stop_reason: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
    #[serde(default)]
    pub tool_call_id: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(borrow, default)]
    pub details: Option<&'a RawValue>,
    #[serde(default)]
    pub is_error: bool,
    /// The next three belong to commands the person ran with `!` in a terminal.
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub output: Option<String>,
    #[serde(default)]
    pub exit_code: Option<i64>,
}

/// Message content: one string, or a list of typed blocks.
#[derive(Default)]
pub struct Blocks<'a>(pub Vec<Block<'a>>);

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Block<'a> {
    #[serde(borrow, default)]
    pub r#type: Cow<'a, str>,
    #[serde(borrow, default)]
    pub text: Cow<'a, str>,
    #[serde(borrow, default)]
    pub thinking: Cow<'a, str>,
    #[serde(borrow, default)]
    pub data: Cow<'a, str>,
    #[serde(borrow, default)]
    pub mime_type: Cow<'a, str>,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub arguments: Value,
}

impl<'de: 'a, 'a> Deserialize<'de> for Blocks<'a> {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl<'de> de::Visitor<'de> for Visitor {
            type Value = Blocks<'de>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("text or a list of blocks")
            }
            fn visit_str<E: de::Error>(self, text: &str) -> Result<Self::Value, E> {
                let text = Cow::Owned(text.to_owned());
                Ok(Blocks(vec![Block { r#type: "text".into(), text, ..Block::default() }]))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(Blocks::default())
            }
            fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut blocks = Vec::new();
                while let Some(block) = seq.next_element()? {
                    blocks.push(block);
                }
                Ok(Blocks(blocks))
            }
        }
        de.deserialize_any(Visitor)
    }
}

impl Blocks<'_> {
    pub fn text(&self) -> String {
        let texts = self.0.iter().filter(|block| block.r#type == "text");
        texts.map(|block| block.text.as_ref()).collect::<Vec<_>>().join("\n")
    }
    pub fn images(&self) -> impl Iterator<Item = &Block<'_>> {
        self.0.iter().filter(|block| block.r#type == "image")
    }
}

impl Message<'_> {
    /// Milliseconds since 1970. Files written by old versions lack it.
    pub fn at(&self) -> Option<Millis> {
        match self.timestamp.as_ref()? {
            Value::Number(number) => number.as_f64().map(|at| Millis(at as i64)),
            Value::String(text) => Millis::parse(text),
            _ => None,
        }
    }
}

/// One item, and whether it takes the place of an earlier one.
#[derive(Debug)]
pub struct Row {
    pub item: Item,
    pub replaces: bool,
}

impl From<Item> for Row {
    fn from(item: Item) -> Self {
        Self { item, replaces: false }
    }
}

#[derive(Clone)]
struct Call {
    native: String,
    id: Arc<str>,
}

/// Follows one conversation in order. Cloned to resume reading a file later.
#[derive(Clone)]
pub struct Projector {
    /// Live images are carried along; saved ones are read when looked at.
    live: bool,
    /// The newest timestamp per role and how often it was used, because two
    /// messages can share a millisecond.
    last: [(i64, u32); 3],
    /// The id of a reply that is being streamed.
    open: Option<String>,
    /// Tool calls of the newest reply.
    calls: Vec<Call>,
    /// The newest reply failed. If another follows, Pi was retrying.
    failed: Option<Item>,
    after_tools: bool,
}

impl Projector {
    pub fn new(live: bool) -> Self {
        Self {
            live,
            last: [(i64::MIN, 0); 3],
            open: None,
            calls: Vec::new(),
            failed: None,
            after_tools: false,
        }
    }

    fn id(&mut self, role: char, at: Millis) -> String {
        let last = &mut self.last[usize::from(role == 'a') + 2 * usize::from(role == 'b')];
        *last = if last.0 == at.0 { (at.0, last.1 + 1) } else { (at.0, 1) };
        match last.1 {
            1 => format!("{role}{}", at.0),
            count => format!("{role}{}-{count}", at.0),
        }
    }

    /// A reply starts streaming. Returns the prefix of its items' ids.
    pub fn begin(&mut self, at: Millis) -> String {
        let id = self.id('a', at);
        self.open = Some(id.clone());
        self.calls.clear();
        id
    }

    /// `at` is used when the message has no time of its own.
    pub fn message(&mut self, message: &Message, at: Millis) -> Vec<Row> {
        let at = message.at().unwrap_or(at);
        match message.role.as_ref() {
            "user" => {
                self.failed = None;
                let id = self.id('u', at).into();
                let steered = std::mem::take(&mut self.after_tools);
                let body = Body::User(UserMessage {
                    text: message.content.text(),
                    images: self.images(&message.content),
                    editable: !steered,
                    steered,
                });
                vec![Item { id, at, body }.into()]
            }
            "assistant" => self.reply(message, at),
            "toolResult" => {
                self.after_tools = true;
                let native = message.tool_call_id.as_deref().unwrap_or_default();
                let name = message.tool_name.as_deref().unwrap_or_default();
                let result = (&message.content, message.details, message.is_error);
                vec![self.result(native, name, result, at).into()]
            }
            "bashExecution" => {
                let id = self.id('b', at);
                let input = json!({ "command": message.command });
                let call = call_item(id.clone().into(), at, "bash", input);
                let result = ToolResult {
                    call_id: id.as_str().into(),
                    text: message.output.clone().unwrap_or_default(),
                    failed: message.exit_code.is_some_and(|code| code != 0),
                    images: vec![],
                    execution: Some(Execution {
                        exit_code: message.exit_code,
                        output_is_text: true,
                        ..Execution::default()
                    }),
                    detail: None,
                };
                let id = format!("{id}:result").into();
                vec![call.into(), Item { id, at, body: Body::Result(result) }.into()]
            }
            _ => vec![],
        }
    }

    fn reply(&mut self, message: &Message, at: Millis) -> Vec<Row> {
        let mut rows = Vec::new();
        if let Some(item) = self.retrying() {
            rows.push(Row { item, replaces: true });
        }
        self.after_tools = false;
        self.calls.clear();
        let id = self.open.take().unwrap_or_else(|| self.id('a', at));
        let stop = message.stop_reason.as_deref().unwrap_or("stop");
        let phase = match stop {
            "toolUse" => Some(Phase::Commentary),
            "stop" | "length" => Some(Phase::Final),
            _ => None,
        };
        for (index, block) in message.content.0.iter().enumerate() {
            let item = |body| Item { id: format!("{id}:{index}").into(), at, body };
            match block.r#type.as_ref() {
                "text" if !block.text.is_empty() => {
                    let text = block.text.clone().into_owned();
                    rows.push(item(Body::Assistant { text, phase, plan: false }).into());
                }
                "thinking" if !block.thinking.is_empty() => {
                    rows.push(item(Body::Thinking { text: block.thinking.clone().into() }).into());
                }
                "toolCall" => rows.push(self.call(&id, index, block, at).into()),
                _ => {}
            }
        }
        match stop {
            "aborted" => {
                let id = format!("{id}:stopped");
                rows.push(
                    notice(id, at, NoticeKind::Interruption, Tone::Info, "Stopped", "").into(),
                )
            }
            "error" => {
                let text = failure(message);
                let item =
                    Item { id: format!("{id}:error").into(), at, body: Body::Error { text } };
                self.failed = Some(item.clone());
                rows.push(item.into());
            }
            _ => {}
        }
        rows
    }

    /// The failed reply is being tried again: show that instead of an error.
    pub fn retrying(&mut self) -> Option<Item> {
        let Item { id, at, body } = self.failed.take()?;
        let Body::Error { text } = body else { return None };
        let title = "The request failed and was tried again";
        Some(notice(id.to_string(), at, NoticeKind::Retry, Tone::Warning, title, &text))
    }

    /// A tool call at `index` in the reply with this id.
    pub fn call(&mut self, reply: &str, index: usize, block: &Block, at: Millis) -> Item {
        let id: Arc<str> = format!("{reply}:{index}").into();
        let native = block.id.clone().unwrap_or_default();
        if !self.calls.iter().any(|call| call.id == id) {
            self.calls.push(Call { native, id: id.clone() });
        }
        call_item(id, at, block.name.as_deref().unwrap_or_default(), block.arguments.clone())
    }

    /// Our id for one of the newest reply's calls.
    pub fn call_id(&self, native: &str) -> Option<Arc<str>> {
        self.calls.iter().find(|call| call.native == native).map(|call| call.id.clone())
    }

    /// The outcome of a call so far. Reported again as it grows.
    pub fn result(
        &self,
        native: &str,
        name: &str,
        (content, details, failed): (&Blocks, Option<&RawValue>, bool),
        at: Millis,
    ) -> Item {
        let call_id = self.call_id(native).unwrap_or_else(|| native.into());
        let text = content.text();
        let result = ToolResult {
            execution: (name == "bash").then(|| execution(&text, failed)),
            images: self.images(content),
            // An empty object says nothing.
            detail: details.filter(|raw| raw.get().len() > 2).map(Json::from_raw),
            call_id: call_id.clone(),
            text,
            failed,
        };
        Item { id: format!("{call_id}:result").into(), at, body: Body::Result(result) }
    }

    fn images(&self, content: &Blocks) -> Vec<Image> {
        let images = content.images().enumerate();
        images
            .map(|(index, block)| {
                let mime = block.mime_type.as_ref().into();
                if self.live {
                    Image::Inline { mime, data: block.data.as_ref().into() }
                } else {
                    Image::Saved { mime, index }
                }
            })
            .collect()
    }
}

fn call_item(id: ItemId, at: Millis, name: &str, arguments: Value) -> Item {
    let Classified { kind, title, input } = classify(name, arguments);
    let body = Body::Call(ToolCall {
        call_id: id.clone(),
        kind,
        title: title.as_ref().into(),
        name: name.into(),
        input: Json::from_value(&input),
        agent: None,
    });
    Item { id, at, body }
}

pub fn classify(name: &str, mut arguments: Value) -> Classified {
    // Pi's own spelling of edits: a list, even for a single replacement.
    if name == "edit" {
        let rename = |edit: &mut Value| {
            let Some(edit) = edit.as_object_mut() else { return };
            for (from, to) in [("oldText", "old_string"), ("newText", "new_string")] {
                if let Some(text) = edit.remove(from) {
                    edit.insert(to.into(), text);
                }
            }
        };
        rename(&mut arguments);
        if let Some(Value::Array(edits)) = arguments.get_mut("edits") {
            edits.iter_mut().for_each(rename);
            if let [Value::Object(only)] = edits.as_mut_slice() {
                let only = std::mem::take(only);
                if let Some(arguments) = arguments.as_object_mut() {
                    arguments.remove("edits");
                    arguments.extend(only);
                }
            }
        }
    }
    match name {
        "find" => Classified { title: "Find".into(), ..harness::tool::classify("glob", arguments) },
        _ => harness::tool::classify(name, arguments),
    }
}

/// Pi reports a non-zero exit as an error whose text ends with the code.
fn execution(text: &str, failed: bool) -> Execution {
    if !failed {
        return Execution { exit_code: Some(0), output_is_text: true, ..Execution::default() };
    }
    let last = text.trim_end().lines().next_back().unwrap_or_default();
    Execution {
        exit_code: last.strip_prefix("Command exited with code ").and_then(|c| c.parse().ok()),
        interrupted: (last == "Command aborted").then_some(true),
        ..Execution::default()
    }
}

pub fn notice(
    id: String,
    at: Millis,
    kind: NoticeKind,
    tone: Tone,
    title: &str,
    detail: &str,
) -> Item {
    let (title, detail) = (title.to_owned(), detail.to_owned());
    let body = Body::Notice(Notice { kind, tone, title, detail, inbound: None });
    Item { id: id.into(), at, body }
}

/// A finished compaction. The live event lacks the saved entry's id, so the
/// item is named after what both carry.
pub fn compaction(summary: &str, tokens_before: Option<u64>, at: Millis) -> Item {
    let name = &digest_hex([summary.as_bytes()])[..16];
    let detail = tokens_before.map(|n| format!("{n} tokens before")).unwrap_or_default();
    let title = "Context compacted";
    notice(format!("c{name}"), at, NoticeKind::Compaction, Tone::Info, title, &detail)
}

/// The error of a failed reply, in words.
pub fn failure(message: &Message) -> String {
    match message.error_message.as_deref().map(str::trim) {
        Some(text) if !text.is_empty() => readable(text),
        _ => "Pi could not complete the request.".into(),
    }
}

/// Providers answer with a status and a JSON body. Keep the status and the
/// message inside the body; leave anything else as it is.
fn readable(text: &str) -> String {
    let inner = |start: usize| {
        let body: Value = serde_json::from_str(&text[start..]).ok()?;
        let message = body["message"].as_str().or_else(|| body["error"]["message"].as_str())?;
        let message = message.trim();
        let prefix = text[..start].trim().trim_end_matches(':').trim_end();
        let shown = if prefix.is_empty() { message.into() } else { format!("{prefix}: {message}") };
        (!message.is_empty()).then_some(shown)
    };
    text.find('{').and_then(inner).unwrap_or_else(|| text.to_owned())
}
