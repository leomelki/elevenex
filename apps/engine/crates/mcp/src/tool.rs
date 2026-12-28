//! A tool: its name, what it takes, what it may do, and the function behind it.

use crate::{
    args::{Args, Values},
    tools::Me,
};
use base::{Error, Kind, Result, SessionId};
use harness::Later;
use serde_json::{Map, Value, json};

/// How far the consequences of a tool go. Decides what a conversation in plan
/// mode may use, and tells clients what to ask the person about.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Effect {
    /// Changes nothing.
    Reads,
    /// Changes only what Elevenex keeps for the person, such as a name or a
    /// saved document. Fine while planning.
    Notes,
    /// Starts or changes work.
    Acts,
    /// Ends something that somebody may still want.
    Ends,
}

/// What a client is told about a tool.
#[derive(Clone, Debug)]
pub struct Info {
    pub name: &'static str,
    /// For the model: what it does and when to use it.
    pub about: &'static str,
    /// The JSON Schema of its arguments, an object.
    pub schema: Value,
    pub effect: Effect,
}

/// Tools of a feature this crate does not know. The calling conversation is
/// certain; what it may do there is for the implementation to check. Dropping
/// the future means that nobody waits any more, not that the work is unwanted.
pub trait ToolSet: Send + Sync + 'static {
    /// Asked once, at start-up.
    fn list(&self) -> Vec<Info>;
    fn call<'a>(
        &'a self,
        caller: SessionId,
        name: &'a str,
        arguments: Map<String, Value>,
    ) -> Later<'a, Result<Answer>>;
}

/// What a tool found or did. Sent as `{"data": …}`.
#[derive(Clone, Debug, Default)]
pub struct Answer {
    pub data: Value,
    pub pictures: Vec<Picture>,
}
#[derive(Clone, Debug)]
pub struct Picture {
    pub mime: String,
    pub bytes: bytes::Bytes,
}
impl From<Value> for Answer {
    fn from(data: Value) -> Self {
        Self { data, pictures: vec![] }
    }
}

type Handler = Box<dyn Fn(Me, Values) -> Later<'static, Result<Answer>> + Send + Sync>;

pub(crate) struct Tool {
    pub info: Info,
    pub run: Handler,
}

impl Tool {
    pub fn new<A, F, Fut, T>(
        name: &'static str,
        effect: Effect,
        about: &'static str,
        handler: F,
    ) -> Self
    where
        A: Args + Send + 'static,
        F: Fn(Me, A) -> Fut + Copy + Send + Sync + 'static,
        Fut: Future<Output = Result<T>> + Send + 'static,
        T: Into<Answer>,
    {
        let run: Handler = Box::new(move |me, values| {
            Box::pin(async move { Ok(handler(me, A::read(values)?).await?.into()) })
        });
        Self { info: Info { name, about, schema: A::schema(), effect }, run }
    }
}

impl Info {
    pub(crate) fn describe(&self) -> Value {
        let mut hints = Map::new();
        match self.effect {
            Effect::Reads => drop(hints.insert("readOnlyHint".into(), true.into())),
            // Left out, a client has to expect the worst.
            Effect::Notes | Effect::Acts => {
                hints.insert("destructiveHint".into(), false.into());
            }
            Effect::Ends => drop(hints.insert("destructiveHint".into(), true.into())),
        }
        json!({
            "name": self.name,
            "description": self.about,
            "inputSchema": self.schema,
            "annotations": hints,
        })
    }
}

/// The result of `tools/call`. The model reads the text; a failure is one it
/// can react to, so it is a result as well.
pub(crate) fn result(outcome: Result<Answer>) -> Value {
    use base64::{Engine, prelude::BASE64_STANDARD};
    match outcome {
        Ok(Answer { data, pictures }) => {
            let text = json!({ "data": without_nulls(data) }).to_string();
            let mut content = vec![json!({ "type": "text", "text": text })];
            content.extend(pictures.into_iter().map(|picture| {
                let data = BASE64_STANDARD.encode(&picture.bytes);
                json!({ "type": "image", "data": data, "mimeType": picture.mime })
            }));
            json!({ "content": content })
        }
        Err(error) => {
            let told = json!({ "error": { "code": code(&error), "message": error.message() } });
            json!({ "content": [{ "type": "text", "text": told.to_string() }], "isError": true })
        }
    }
}

/// Every token counts, and what is missing says the same.
fn without_nulls(value: Value) -> Value {
    match value {
        Value::Object(fields) => {
            let known = fields.into_iter().filter(|(_, value)| !value.is_null());
            known.map(|(name, value)| (name, without_nulls(value))).collect()
        }
        Value::Array(items) => items.into_iter().map(without_nulls).collect(),
        value => value,
    }
}

pub(crate) fn code(error: &Error) -> &str {
    error.code_str().unwrap_or(match error.kind() {
        Kind::Invalid => "invalid",
        Kind::Forbidden => "forbidden",
        Kind::NotFound => "not-found",
        Kind::Conflict => "conflict",
        Kind::TooLarge => "too-large",
        Kind::Unavailable => "unavailable",
        Kind::Timeout => "timeout",
        Kind::Internal => "internal",
    })
}
