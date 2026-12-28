//! What the two major versions of the server have in common, in their terms:
//! sessions made of messages, messages made of parts, events that change them.
//!
//! [`crate::v1`] and [`crate::v2`] translate to this and back. Nothing else in
//! the crate knows which version is running.

use crate::{http::Reply, rules::Rule};
use base::Millis;
use harness::{Answer, Catalog, Command, Later, Mcp, Outcome};
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{Map, Value};
use std::sync::Arc;

pub type Id = Arc<str>;

#[derive(Clone, Debug)]
pub struct Session {
    pub id: Id,
    pub parent: Option<Id>,
    pub directory: String,
    pub title: String,
    pub agent: Option<String>,
    pub created: Millis,
    /// Undone from this message on, though not deleted yet.
    pub undone_from: Option<Id>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Message {
    pub id: Id,
    pub at: Millis,
    pub role: Role,
    pub parts: Vec<Part>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Role {
    User,
    /// One call of the model. A turn has as many as it needs.
    Assistant(Step),
    /// Something the server recorded that nobody said.
    Note,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Step {
    /// The user message it answers. Only V1 says.
    pub parent: Option<Id>,
    pub agent: String,
    /// `provider/model`.
    pub model: String,
    pub effort: Option<String>,
    /// It writes the summary that replaces older history.
    pub summary: bool,
    pub end: Option<End>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct End {
    pub at: Millis,
    /// `stop`, `tool-calls` and so on. Absent when it broke off.
    pub finish: Option<String>,
    /// All that was in the model's context, its answer included.
    pub tokens: u64,
    pub broke: Option<Broke>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Broke {
    Stopped,
    Failed(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Part {
    pub id: Id,
    pub kind: PartKind,
}

#[derive(Clone, Debug, PartialEq)]
pub enum PartKind {
    Text(String),
    Reasoning(String),
    /// Text the server itself put in a user message.
    Synthetic(String),
    Picture(Picture),
    /// An attachment that cannot be shown.
    File,
    Skill(String),
    Tool(Box<Tool>),
    /// The summary, or why there is none. `None` while it is being written.
    Compaction(Option<Result<String, String>>),
    /// The end of a run, where that is a message of its own.
    Ended(Option<Broke>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Picture {
    pub mime: Arc<str>,
    /// Base64.
    pub data: Arc<str>,
}

impl Picture {
    /// From `data:image/png;base64,…`. Other kinds of URL and file are `None`.
    pub fn from_url(url: &str) -> Option<Self> {
        let (kind, data) = url.strip_prefix("data:")?.split_once(',')?;
        let mime = kind.strip_suffix(";base64")?;
        mime.starts_with("image/").then(|| Self { mime: mime.into(), data: data.into() })
    }
    pub fn to_url(&self) -> String {
        format!("data:{};base64,{}", self.mime, self.data)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Progress {
    #[default]
    Pending,
    Running,
    Completed,
    Failed,
}

/// A tool call. In events, fields that did not change may be empty.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Tool {
    pub call: Id,
    pub name: String,
    pub input: Value,
    pub progress: Progress,
    /// The result, or the error.
    pub output: String,
    pub pictures: Vec<Picture>,
    pub metadata: Map<String, Value>,
    pub started: Option<Millis>,
    pub ended: Option<Millis>,
}

impl Tool {
    /// The session this call runs its work in, for calls that start an agent.
    pub fn child(&self) -> Option<&str> {
        ["sessionId", "sessionID"].iter().find_map(|key| self.metadata.get(*key)?.as_str())
    }
    pub fn is_over(&self) -> bool {
        matches!(self.progress, Progress::Completed | Progress::Failed)
    }
}

impl Part {
    /// Take over what `newer` says about this part.
    pub fn update(&mut self, newer: PartKind) {
        match (&mut self.kind, newer) {
            (PartKind::Tool(old), PartKind::Tool(mut new)) => {
                if new.name.is_empty() {
                    new.name = std::mem::take(&mut old.name);
                }
                if new.input.is_null() {
                    new.input = old.input.take();
                }
                let mut metadata = std::mem::take(&mut old.metadata);
                metadata.append(&mut new.metadata);
                new.metadata = metadata;
                new.started = old.started.or(new.started);
                **old = *new;
            }
            (kind, newer) => *kind = newer,
        }
    }
}

/// One change to one session.
#[derive(Clone, Debug)]
pub enum Fact {
    Created(Session),
    /// A message appeared or changed. No parts means they are not mentioned.
    Message(Message),
    StepEnded {
        message: Id,
        end: End,
    },
    Part {
        message: Id,
        part: Part,
    },
    Text {
        message: Id,
        part: Id,
        added: String,
    },
    Dropped {
        message: Id,
        part: Option<Id>,
    },

    /// The server took a prompt but the model has not read it yet.
    Admitted(Id),
    /// The model is about to read it, as a message created at this time.
    Delivered(Id, Millis),

    Busy,
    Retry {
        attempt: u64,
        message: String,
    },
    /// The run is over. `None` when the version does not say how it ended.
    Idle(Option<Outcome>),
    Failed(String),

    Asked(Request),
    Settled(Id),

    /// Something happened that is easiest to understand by reading the session.
    Look,
}

#[derive(Debug)]
#[expect(clippy::large_enum_variant, reason = "handled one at a time and never stored")]
pub enum Signal {
    Fact(Id, Fact),
    /// The server forgot what was configured at run time, such as our tools.
    Reset,
    Nothing,
}

#[derive(Clone, Debug)]
pub struct Request {
    pub id: Id,
    pub call: Option<Id>,
    pub kind: RequestKind,
}

#[derive(Clone, Debug)]
pub enum RequestKind {
    Permission { name: String, patterns: Vec<String>, input: Value, can_always: bool },
    Form { title: String, fields: Vec<Field> },
}

#[derive(Clone, Debug)]
pub struct Field {
    pub key: String,
    pub text: String,
    pub kind: FieldKind,
    pub choices: Vec<harness::Choice>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FieldKind {
    One,
    Many,
    Number,
    Boolean,
    /// A page to open; `text` is its address.
    Link,
}

/// A prompt on its way to the server.
#[derive(Clone, Debug)]
pub struct Dispatch {
    pub session: Id,
    pub directory: String,
    /// The id its message will have, and what it contains.
    pub message: Id,
    pub parts: Vec<Part>,
    pub action: Action,
    pub plan: bool,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub instructions: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    Prompt,
    /// The server turns it into the text of the prompt.
    Command {
        name: String,
        arguments: String,
    },
    /// The prompt as it is, with this skill loaded.
    Skill(String),
    Compact,
}

/// What a successful reply to a [`Dispatch`] proves.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Taken {
    /// The prompt is the server's now.
    Yes,
    /// Only that it arrived. An event tells whether it was accepted.
    Unproven,
}

#[derive(Debug, Default)]
pub struct Page {
    /// Oldest first, each with a fingerprint of all its content.
    pub messages: Vec<(u64, Message)>,
    /// Cursor for the page before this one.
    pub before: Option<String>,
}

#[derive(Debug, Default)]
pub struct Models {
    pub catalog: Catalog,
    /// Context size by model id.
    pub limits: FxHashMap<String, u64>,
    /// Cheap and quick, for titles and the like.
    pub small: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    Once,
    Always,
    Reject,
}

/// The requests this crate makes, in the words of one version of the server.
pub trait Wire: Send + Sync {
    /// Path of the event stream. It covers every directory.
    fn events(&self) -> &'static str;
    fn decode(&self, event: &[u8]) -> base::Result<Signal>;

    fn create<'a>(
        &'a self,
        directory: &'a str,
        title: &'a str,
        rules: &'a [Rule],
    ) -> Later<'a, Reply<Id>>;
    fn session<'a>(&'a self, id: &'a str) -> Later<'a, Reply<Session>>;
    fn children<'a>(&'a self, id: &'a str) -> Later<'a, Reply<Vec<Session>>>;
    fn rename<'a>(&'a self, id: &'a str, title: &'a str) -> Later<'a, Reply<()>>;
    fn remove<'a>(&'a self, id: &'a str) -> Later<'a, Reply<()>>;
    /// Continue the session in another directory.
    fn relocate<'a>(&'a self, id: &'a str, directory: &'a str) -> Later<'a, Reply<()>>;
    /// Copy the messages before `before`, or all of them.
    fn fork<'a>(&'a self, id: &'a str, before: Option<&'a str>) -> Later<'a, Reply<Id>>;
    /// Make `rules` the only ones in force on top of the agent's own.
    fn permit<'a>(
        &'a self,
        id: &'a str,
        directory: &'a str,
        plan: bool,
        rules: &'a [Rule],
    ) -> Later<'a, Reply<()>>;
    /// Standing instructions, where they belong to the session.
    fn instruct<'a>(&'a self, id: &'a str, text: &'a str) -> Later<'a, Reply<()>>;

    /// How to run what [`Wire::commands`] listed.
    fn action(&self, command: Command, arguments: String) -> Action {
        Action::Command { name: command.name, arguments }
    }
    fn dispatch<'a>(&'a self, dispatch: &'a Dispatch) -> Later<'a, Reply<Taken>>;
    fn abort<'a>(&'a self, id: &'a str) -> Later<'a, Reply<()>>;
    /// Let running agents continue without the turn waiting for them.
    fn background<'a>(&'a self, id: &'a str) -> Later<'a, Reply<()>>;
    fn can_background<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<bool>>;
    /// The sessions at work in this directory.
    fn active<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<FxHashSet<Id>>>;

    /// The newest messages, or those before a cursor.
    fn page<'a>(
        &'a self,
        id: &'a str,
        before: Option<&'a str>,
        limit: usize,
    ) -> Later<'a, Reply<Page>>;
    fn message<'a>(&'a self, session: &'a str, id: &'a str) -> Later<'a, Reply<Message>>;
    /// The message a session began with.
    fn opening<'a>(&'a self, session: &'a Session) -> Later<'a, Reply<Option<Message>>>;
    /// Whether the server has this prompt, read by the model or not.
    fn has_prompt<'a>(&'a self, session: &'a str, id: &'a str) -> Later<'a, Reply<bool>>;

    fn requests<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<Vec<(Id, Request)>>>;
    fn permission<'a>(
        &'a self,
        session: &'a str,
        directory: &'a str,
        id: &'a str,
        verdict: Verdict,
        reason: Option<&'a str>,
    ) -> Later<'a, Reply<()>>;
    /// `None` dismisses the form.
    fn answer<'a>(
        &'a self,
        session: &'a str,
        directory: &'a str,
        id: &'a str,
        fields: &'a [Field],
        answers: Option<&'a [Answer]>,
    ) -> Later<'a, Reply<()>>;

    fn models<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<Models>>;
    fn commands<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<Vec<Command>>>;
    /// Names of the tool servers the person configured.
    fn tool_servers<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<Vec<String>>>;
    /// Connect our tools for one conversation, or disconnect them.
    fn attach<'a>(
        &'a self,
        directory: &'a str,
        name: &'a str,
        mcp: Option<&'a Mcp>,
    ) -> Later<'a, Reply<()>>;
    /// Drop everything held for a directory: watchers, tool servers, caches.
    fn release<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<()>>;
}

/// A fingerprint of a message as the server sent it.
pub fn fingerprint(raw: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = rustc_hash::FxHasher::default();
    raw.hash(&mut hasher);
    hasher.finish()
}
