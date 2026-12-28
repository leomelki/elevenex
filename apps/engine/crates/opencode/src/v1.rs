//! OpenCode 1.x.
//!
//! Facts worth knowing, all checked against 1.18:
//! - Requests about a session run in the session's own directory. Others take
//!   a `directory`, and each directory is a separate world inside the server.
//! - `prompt_async` answers before the message exists. An event or a lookup
//!   proves acceptance. Sending the same ids again is harmless: messages and
//!   parts are replaced by id, and an answered prompt is not answered twice.
//! - Changing a session's permissions appends to the rules it has.
//! - A stopped run reports itself idle before its last message is saved, and
//!   leaves its open permission requests behind.

use crate::{
    catalog::{Builder, Entry},
    http::{Failure, Http, Reply, encode},
    model::*,
    rules::{Effect, Rule},
};
use base::{Error, Millis};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use harness::{Answer, Choice, Command, Later, Mcp, Model};
use http::Method;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json, value::RawValue};
use std::collections::BTreeMap;

pub struct V1(pub Http);

#[derive(Deserialize)]
struct Envelope<'a> {
    #[serde(borrow)]
    payload: Payload<'a>,
}
#[derive(Deserialize)]
struct Payload<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    #[serde(borrow, default)]
    properties: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct RawSession {
    id: Id,
    #[serde(rename = "parentID")]
    parent: Option<Id>,
    directory: String,
    #[serde(default)]
    title: String,
    agent: Option<String>,
    model: Option<RawModel>,
    time: RawTime,
    revert: Option<RawRevert>,
    #[serde(default)]
    permission: Vec<RawRule>,
}
#[derive(Deserialize)]
struct RawModel {
    #[serde(alias = "modelID")]
    id: String,
    #[serde(rename = "providerID")]
    provider: String,
}
#[derive(Deserialize)]
struct RawRevert {
    #[serde(rename = "messageID")]
    message: Id,
}
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
struct RawRule {
    permission: String,
    pattern: String,
    action: Effect,
}
#[derive(Default, Deserialize)]
struct RawTime {
    #[serde(default, alias = "start")]
    created: f64,
    #[serde(alias = "end")]
    completed: Option<f64>,
}

#[derive(Deserialize)]
struct RawMessage<'a> {
    #[serde(borrow)]
    info: &'a RawValue,
    #[serde(borrow, default)]
    parts: Vec<&'a RawValue>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawInfo {
    id: Id,
    #[serde(rename = "sessionID")]
    session: Id,
    role: String,
    time: RawTime,
    #[serde(rename = "parentID")]
    parent: Option<Id>,
    #[serde(default)]
    agent: String,
    #[serde(rename = "providerID", default)]
    provider: String,
    #[serde(rename = "modelID", default)]
    model: String,
    variant: Option<String>,
    finish: Option<String>,
    error: Option<RawError>,
    #[serde(default)]
    tokens: Tokens,
    /// A flag on replies, statistics on prompts.
    #[serde(default)]
    summary: Value,
}
#[derive(Default, Deserialize)]
pub struct Tokens {
    #[serde(default)]
    input: u64,
    #[serde(default)]
    output: u64,
    #[serde(default)]
    reasoning: u64,
    #[serde(default)]
    cache: Cache,
}
#[derive(Default, Deserialize)]
struct Cache {
    #[serde(default)]
    read: u64,
    #[serde(default)]
    write: u64,
}
impl Tokens {
    pub fn total(&self) -> u64 {
        self.input + self.output + self.reasoning + self.cache.read + self.cache.write
    }
}
#[derive(Deserialize)]
struct RawError {
    name: String,
    #[serde(default)]
    data: Value,
}
impl RawError {
    fn text(&self) -> String {
        self.data["message"].as_str().unwrap_or(&self.name).to_owned()
    }
    fn broke(&self) -> Broke {
        if self.name == "MessageAbortedError" { Broke::Stopped } else { Broke::Failed(self.text()) }
    }
}

#[derive(Deserialize)]
struct RawPart {
    id: Id,
    #[serde(rename = "messageID")]
    message: Id,
    #[serde(rename = "sessionID")]
    session: Id,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    synthetic: bool,
    #[serde(default)]
    ignored: bool,
    #[serde(default)]
    url: String,
    #[serde(default)]
    prompt: String,
    #[serde(default)]
    tool: String,
    #[serde(rename = "callID", default)]
    call: Id,
    state: Option<RawState>,
}
#[derive(Deserialize)]
struct RawState {
    status: String,
    #[serde(default)]
    input: Value,
    output: Option<String>,
    error: Option<String>,
    #[serde(default)]
    metadata: Option<Map<String, Value>>,
    time: Option<RawTime>,
    #[serde(default)]
    attachments: Vec<Attachment>,
}
#[derive(Deserialize)]
struct Attachment {
    #[serde(default)]
    url: String,
}

#[derive(Deserialize)]
struct RawRequest {
    id: Id,
    #[serde(rename = "sessionID")]
    session: Id,
    tool: Option<RawCall>,
    #[serde(default)]
    permission: String,
    #[serde(default)]
    patterns: Vec<String>,
    #[serde(default)]
    metadata: Value,
    #[serde(default)]
    always: Vec<String>,
    #[serde(default)]
    questions: Vec<RawQuestion>,
}
#[derive(Deserialize)]
struct RawCall {
    #[serde(rename = "callID")]
    call: Id,
}
#[derive(Deserialize)]
struct RawQuestion {
    question: String,
    #[serde(default)]
    multiple: Option<bool>,
    #[serde(default)]
    options: Vec<RawOption>,
}
#[derive(Deserialize)]
struct RawOption {
    label: String,
    #[serde(default)]
    description: String,
}

#[derive(Deserialize)]
struct RawStatus {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    attempt: u64,
    #[serde(default)]
    message: String,
}

/// Fields of the events that carry little.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Loose {
    #[serde(rename = "sessionID")]
    session: Id,
    #[serde(rename = "messageID")]
    message: Id,
    #[serde(rename = "partID")]
    part: Id,
    #[serde(rename = "requestID")]
    request: Id,
    field: String,
    delta: String,
    status: Option<RawStatus>,
    error: Option<RawError>,
}

#[expect(clippy::cast_possible_truncation, reason = "milliseconds since 1970 fit")]
pub fn millis(value: f64) -> Millis {
    Millis(value as i64)
}

impl From<RawSession> for Session {
    fn from(raw: RawSession) -> Self {
        Self {
            id: raw.id,
            parent: raw.parent,
            directory: raw.directory,
            title: raw.title,
            agent: raw.agent,
            created: millis(raw.time.created),
            undone_from: raw.revert.map(|revert| revert.message),
        }
    }
}

impl RawInfo {
    fn message(self) -> Message {
        let role = if self.role == "assistant" {
            Role::Assistant(Step {
                parent: self.parent,
                agent: self.agent,
                model: format!("{}/{}", self.provider, self.model),
                effort: self.variant,
                summary: self.summary == true,
                end: self.time.completed.map(|at| End {
                    at: millis(at),
                    finish: self.finish,
                    tokens: self.tokens.total(),
                    broke: self.error.as_ref().map(RawError::broke),
                }),
            })
        } else {
            Role::User
        };
        Message { id: self.id, at: millis(self.time.created), role, parts: vec![] }
    }
}

impl RawPart {
    /// `None` for bookkeeping: step markers, snapshots, retries.
    fn part(self) -> Option<Part> {
        let kind = match self.kind.as_str() {
            "text" if self.ignored => return None,
            "text" if self.synthetic => PartKind::Synthetic(self.text),
            "text" => PartKind::Text(self.text),
            // A command that runs in an agent. Its prompt is all there is.
            "subtask" => PartKind::Text(self.prompt),
            "reasoning" => PartKind::Reasoning(self.text),
            "file" => Picture::from_url(&self.url).map_or(PartKind::File, PartKind::Picture),
            "tool" => PartKind::Tool(Box::new(self.state?.tool(self.call, self.tool))),
            _ => return None,
        };
        Some(Part { id: self.id, kind })
    }
}

impl RawState {
    fn tool(self, call: Id, name: String) -> Tool {
        let time = self.time.unwrap_or_default();
        Tool {
            call,
            name,
            input: self.input,
            progress: match self.status.as_str() {
                "pending" => Progress::Pending,
                "completed" => Progress::Completed,
                "error" => Progress::Failed,
                _ => Progress::Running,
            },
            output: self.output.or(self.error).unwrap_or_default(),
            pictures: self.attachments.iter().filter_map(|a| Picture::from_url(&a.url)).collect(),
            metadata: self.metadata.unwrap_or_default(),
            started: (time.created > 0.0).then(|| millis(time.created)),
            ended: time.completed.map(millis),
        }
    }
}

impl RawRequest {
    fn request(self) -> (Id, Request) {
        let kind = if self.questions.is_empty() {
            RequestKind::Permission {
                name: self.permission,
                patterns: self.patterns,
                input: self.metadata,
                can_always: !self.always.is_empty(),
            }
        } else {
            let fields = self.questions.into_iter().enumerate().map(|(index, question)| Field {
                key: index.to_string(),
                text: question.question,
                kind: if question.multiple == Some(true) {
                    FieldKind::Many
                } else {
                    FieldKind::One
                },
                choices: question
                    .options
                    .into_iter()
                    .map(|option| Choice { label: option.label, detail: option.description })
                    .collect(),
            });
            RequestKind::Form { title: String::new(), fields: fields.collect() }
        };
        (self.session, Request { id: self.id, call: self.tool.map(|tool| tool.call), kind })
    }
}

fn whole_message(raw: &RawMessage<'_>) -> serde_json::Result<Message> {
    let mut message = serde_json::from_str::<RawInfo>(raw.info.get())?.message();
    for part in &raw.parts {
        message.parts.extend(serde_json::from_str::<RawPart>(part.get())?.part());
    }
    Ok(message)
}

fn within(path: &str, directory: &str) -> String {
    format!("{path}?directory={}", encode(directory))
}
fn split(model: &str) -> Option<(&str, &str)> {
    model.split_once('/').filter(|(provider, model)| !provider.is_empty() && !model.is_empty())
}
fn has_stack_trace(message: &str) -> bool {
    message.contains("\n    at ")
}

impl Wire for V1 {
    fn events(&self) -> &'static str {
        "/global/event"
    }

    fn decode(&self, event: &[u8]) -> base::Result<Signal> {
        let Payload { kind, properties } = serde_json::from_slice::<Envelope<'_>>(event)?.payload;
        let Some(properties) = properties.map(RawValue::get) else { return Ok(Signal::Nothing) };
        let loose = || serde_json::from_str::<Loose>(properties);
        let (session, fact) = match kind {
            "session.created" => {
                #[derive(Deserialize)]
                struct Created {
                    info: RawSession,
                }
                let created = Session::from(serde_json::from_str::<Created>(properties)?.info);
                (created.id.clone(), Fact::Created(created))
            }
            "message.updated" => {
                #[derive(Deserialize)]
                struct Updated {
                    info: RawInfo,
                }
                let info = serde_json::from_str::<Updated>(properties)?.info;
                (info.session.clone(), Fact::Message(info.message()))
            }
            "message.part.updated" => {
                #[derive(Deserialize)]
                struct Updated {
                    part: RawPart,
                }
                let part = serde_json::from_str::<Updated>(properties)?.part;
                let (session, message) = (part.session.clone(), part.message.clone());
                match part.part() {
                    Some(part) => (session, Fact::Part { message, part }),
                    None => return Ok(Signal::Nothing),
                }
            }
            "message.part.delta" => {
                let event = loose()?;
                if event.field != "text" {
                    return Ok(Signal::Nothing);
                }
                let (message, part) = (event.message, event.part);
                (event.session, Fact::Text { message, part, added: event.delta })
            }
            "message.removed" => {
                let event = loose()?;
                (event.session, Fact::Dropped { message: event.message, part: None })
            }
            "message.part.removed" => {
                let event = loose()?;
                (event.session, Fact::Dropped { message: event.message, part: Some(event.part) })
            }
            "session.status" => {
                let event = loose()?;
                let Some(status) = event.status else { return Ok(Signal::Nothing) };
                let fact = match status.kind.as_str() {
                    "idle" => Fact::Idle(None),
                    "retry" => Fact::Retry { attempt: status.attempt, message: status.message },
                    _ => Fact::Busy,
                };
                (event.session, fact)
            }
            "session.error" => {
                let event = loose()?;
                match event.error.map(|error| error.broke()) {
                    // Reported a second time, with a stack trace and often
                    // only after the turn is over.
                    Some(Broke::Failed(message)) if !has_stack_trace(&message) => {
                        (event.session, Fact::Failed(message))
                    }
                    _ => return Ok(Signal::Nothing),
                }
            }
            "session.compacted" => (loose()?.session, Fact::Look),
            "permission.asked" | "question.asked" => {
                let (session, request) = serde_json::from_str::<RawRequest>(properties)?.request();
                (session, Fact::Asked(request))
            }
            "permission.replied" | "question.replied" | "question.rejected" => {
                let event = loose()?;
                (event.session, Fact::Settled(event.request))
            }
            "server.instance.disposed" => return Ok(Signal::Reset),
            _ => return Ok(Signal::Nothing),
        };
        Ok(Signal::Fact(session, fact))
    }

    fn create<'a>(
        &'a self,
        directory: &'a str,
        title: &'a str,
        rules: &'a [Rule],
    ) -> Later<'a, Reply<Id>> {
        Box::pin(async move {
            // With a title of ours it does not spend a model call on its own.
            let body = json!({ "title": title, "permission": raw_rules(rules) });
            let session: RawSession = self.0.post(&within("/session", directory), &body).await?;
            Ok(session.id)
        })
    }

    fn session<'a>(&'a self, id: &'a str) -> Later<'a, Reply<Session>> {
        Box::pin(async move { Ok(self.raw_session(id).await?.into()) })
    }

    fn children<'a>(&'a self, id: &'a str) -> Later<'a, Reply<Vec<Session>>> {
        Box::pin(async move {
            let path = format!("/session/{}/children", encode(id));
            let children: Vec<RawSession> = self.0.get(&path).await?;
            Ok(children.into_iter().map(Session::from).collect())
        })
    }

    fn rename<'a>(&'a self, id: &'a str, title: &'a str) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let path = format!("/session/{}", encode(id));
            self.0.send(Method::PATCH, &path, &json!({ "title": title })).await
        })
    }

    fn remove<'a>(&'a self, id: &'a str) -> Later<'a, Reply<()>> {
        Box::pin(async move { self.0.delete(&format!("/session/{}", encode(id))).await })
    }

    fn relocate<'a>(&'a self, id: &'a str, directory: &'a str) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let body = json!({
                "sessionID": id,
                "destination": { "directory": directory },
                "moveChanges": false,
            });
            let path = "/experimental/control-plane/move-session";
            self.0.send(Method::POST, path, &body).await
        })
    }

    fn fork<'a>(&'a self, id: &'a str, before: Option<&'a str>) -> Later<'a, Reply<Id>> {
        Box::pin(async move {
            // An unknown message would silently copy everything.
            if let Some(before) = before {
                self.message(id, before).await?;
            }
            let body = before.map_or_else(|| json!({}), |before| json!({ "messageID": before }));
            let path = format!("/session/{}/fork", encode(id));
            Ok(self.0.post::<RawSession>(&path, &body).await?.id)
        })
    }

    fn permit<'a>(
        &'a self,
        id: &'a str,
        directory: &'a str,
        plan: bool,
        rules: &'a [Rule],
    ) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let current = self.raw_session(id).await?.permission;
            let wanted = raw_rules(rules);
            if current == wanted {
                return Ok(());
            }
            // Rules can only be added, so earlier ones are overruled by
            // repeating what the agent starts with.
            let mut added = if current.is_empty() {
                vec![]
            } else {
                self.agent(directory, plan).await?.map(|agent| agent.permission).unwrap_or_default()
            };
            added.extend(wanted);
            if current.ends_with(&added) {
                return Ok(());
            }
            let path = format!("/session/{}", encode(id));
            self.0.send(Method::PATCH, &path, &json!({ "permission": added })).await
        })
    }

    /// Sent along with every prompt instead.
    fn instruct<'a>(&'a self, _: &'a str, _: &'a str) -> Later<'a, Reply<()>> {
        Box::pin(async { Ok(()) })
    }

    fn dispatch<'a>(&'a self, dispatch: &'a Dispatch) -> Later<'a, Reply<Taken>> {
        Box::pin(async move {
            let session = format!("/session/{}", encode(&dispatch.session));
            let default = match dispatch.model {
                Some(_) => None,
                None => self.default_model(dispatch).await?,
            };
            let model = dispatch.model.as_deref().or(default.as_deref());
            let mut body = Map::new();
            body.insert("messageID".into(), dispatch.message.as_ref().into());
            if dispatch.plan {
                body.insert("agent".into(), "plan".into());
            }
            if let Some(effort) = &dispatch.effort {
                body.insert("variant".into(), effort.as_str().into());
            }
            let parts = dispatch.parts.iter().filter_map(raw_part);
            match &dispatch.action {
                Action::Prompt | Action::Skill(_) => {
                    if let Some((provider, model)) = model.and_then(split) {
                        let model = json!({ "providerID": provider, "modelID": model });
                        body.insert("model".into(), model);
                    }
                    if let Some(instructions) = &dispatch.instructions {
                        body.insert("system".into(), instructions.as_str().into());
                    }
                    body.insert("parts".into(), parts.collect());
                    self.0.send(Method::POST, &format!("{session}/prompt_async"), &body).await?;
                    Ok(Taken::Unproven)
                }
                Action::Command { name, arguments } => {
                    body.insert("command".into(), name.as_str().into());
                    body.insert("arguments".into(), arguments.as_str().into());
                    if let Some(model) = model {
                        body.insert("model".into(), model.into());
                    }
                    // The text is in the arguments; only files are parts.
                    let files = parts.filter(|part| part["type"] == "file");
                    body.insert("parts".into(), files.collect());
                    self.0.outlast(&format!("{session}/command"), &body).await?;
                    Ok(Taken::Yes)
                }
                Action::Compact => {
                    let Some((provider, model)) = model.and_then(split) else {
                        let error = Error::invalid("Choose a model before compacting.");
                        return Err(Failure::Unsent(error));
                    };
                    let body = json!({ "providerID": provider, "modelID": model });
                    self.0.outlast(&format!("{session}/summarize"), &body).await?;
                    Ok(Taken::Yes)
                }
            }
        })
    }

    fn abort<'a>(&'a self, id: &'a str) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let path = format!("/session/{}/abort", encode(id));
            self.0.send(Method::POST, &path, &json!({})).await
        })
    }

    fn background<'a>(&'a self, id: &'a str) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let path = format!("/experimental/session/{}/background", encode(id));
            self.0.send(Method::POST, &path, &json!({})).await
        })
    }

    fn can_background<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<bool>> {
        Box::pin(async move {
            let path = within("/experimental/capabilities", directory);
            Ok(self.0.get::<Value>(&path).await?["backgroundSubagents"] == true)
        })
    }

    fn active<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<FxHashSet<Id>>> {
        Box::pin(async move {
            let path = within("/session/status", directory);
            let all: FxHashMap<Id, RawStatus> = self.0.get(&path).await?;
            Ok(all
                .into_iter()
                .filter(|(_, status)| status.kind != "idle")
                .map(|(id, _)| id)
                .collect())
        })
    }

    fn page<'a>(
        &'a self,
        id: &'a str,
        before: Option<&'a str>,
        limit: usize,
    ) -> Later<'a, Reply<Page>> {
        Box::pin(async move {
            let mut path = format!("/session/{}/message?limit={limit}", encode(id));
            if let Some(before) = before {
                path.push_str(&format!("&before={}", encode(before)));
            }
            let response = self.0.fetch(&path).await?;
            let messages = crate::blocking(response.body, |body| {
                let raw: Vec<&RawValue> = serde_json::from_slice(body)?;
                raw.into_iter()
                    .map(|raw| {
                        let message = whole_message(&serde_json::from_str(raw.get())?)?;
                        Ok((fingerprint(raw.get()), message))
                    })
                    .collect()
            });
            Ok(Page { messages: messages.await?, before: response.next })
        })
    }

    fn message<'a>(&'a self, session: &'a str, id: &'a str) -> Later<'a, Reply<Message>> {
        Box::pin(async move {
            let path = format!("/session/{}/message/{}", encode(session), encode(id));
            let body = self.0.fetch(&path).await?.body;
            crate::blocking(body, |body| whole_message(&serde_json::from_slice(body)?)).await
        })
    }

    fn opening<'a>(&'a self, session: &'a Session) -> Later<'a, Reply<Option<Message>>> {
        Box::pin(async move {
            // Pages only go backwards. An agent's assignment is written right
            // after its session, so a cursor just behind that finds it. The
            // page says whether anything is older.
            let cursor = json!({ "id": "msg_~", "time": session.created.0 + 2000 }).to_string();
            let cursor = URL_SAFE_NO_PAD.encode(cursor);
            let page = self.page(&session.id, Some(&cursor), 5).await?;
            let first = page.messages.into_iter().next().map(|(_, message)| message);
            Ok(first.filter(|_| page.before.is_none()))
        })
    }

    fn has_prompt<'a>(&'a self, session: &'a str, id: &'a str) -> Later<'a, Reply<bool>> {
        Box::pin(async move {
            match self.message(session, id).await {
                Ok(_) => Ok(true),
                Err(failure) if failure.is_missing() => Ok(false),
                Err(failure) => Err(failure),
            }
        })
    }

    fn requests<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<Vec<(Id, Request)>>> {
        Box::pin(async move {
            let mut all: Vec<RawRequest> = self.0.get(&within("/permission", directory)).await?;
            all.extend(self.0.get::<Vec<RawRequest>>(&within("/question", directory)).await?);
            Ok(all.into_iter().map(RawRequest::request).collect())
        })
    }

    fn permission<'a>(
        &'a self,
        _: &'a str,
        directory: &'a str,
        id: &'a str,
        verdict: Verdict,
        reason: Option<&'a str>,
    ) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let mut body = json!({ "reply": match verdict {
                Verdict::Once => "once",
                Verdict::Always => "always",
                Verdict::Reject => "reject",
            } });
            if let Some(reason) = reason {
                body["message"] = reason.into();
            }
            let path = within(&format!("/permission/{}/reply", encode(id)), directory);
            self.0.send(Method::POST, &path, &body).await
        })
    }

    fn answer<'a>(
        &'a self,
        _: &'a str,
        directory: &'a str,
        id: &'a str,
        fields: &'a [Field],
        answers: Option<&'a [Answer]>,
    ) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let path = |verb| within(&format!("/question/{}/{verb}", encode(id)), directory);
            let Some(answers) = answers else {
                return self.0.send(Method::POST, &path("reject"), &json!({})).await;
            };
            let in_order: Vec<&[String]> = fields
                .iter()
                .map(|field| {
                    let given = answers.iter().find(|answer| answer.question == field.key);
                    given.map_or(&[][..], |answer| &answer.values)
                })
                .collect();
            self.0.send(Method::POST, &path("reply"), &json!({ "answers": in_order })).await
        })
    }

    fn models<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<Models>> {
        Box::pin(async move {
            #[derive(Deserialize)]
            struct Listing {
                providers: Vec<Provider>,
            }
            #[derive(Deserialize)]
            struct Provider {
                id: String,
                name: String,
                models: BTreeMap<String, Offer>,
            }
            #[derive(Deserialize)]
            struct Offer {
                name: String,
                #[serde(default)]
                family: Option<String>,
                #[serde(default)]
                status: String,
                #[serde(default)]
                release_date: String,
                limit: Limit,
                #[serde(default)]
                variants: BTreeMap<String, Value>,
            }
            #[derive(Deserialize)]
            struct Limit {
                context: f64,
            }
            // Only what can be used. `/provider` lists every provider there is,
            // nine megabytes of them.
            let listing = within("/config/providers", directory);
            let (listing, config) =
                tokio::try_join!(self.0.get::<Listing>(&listing), self.config(directory),)?;
            let mut found = Builder::default();
            for provider in listing.providers {
                for (id, model) in provider.models {
                    if model.status == "deprecated" {
                        continue;
                    }
                    found.add(Entry {
                        model: Model {
                            id: format!("{}/{id}", provider.id),
                            label: format!("{} · {}", provider.name, model.name),
                            efforts: Some(
                                model
                                    .variants
                                    .into_iter()
                                    .filter(|(_, variant)| variant["disabled"] != true)
                                    .map(|(name, _)| name)
                                    .collect(),
                            ),
                            ..Model::default()
                        },
                        family: model.family.unwrap_or_default(),
                        released: model.release_date,
                        context: model.limit.context,
                    });
                }
            }
            Ok(found.finish(config.model, config.small_model))
        })
    }

    fn commands<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<Vec<Command>>> {
        Box::pin(async move {
            #[derive(Deserialize)]
            struct RawCommand {
                name: String,
                description: Option<String>,
                #[serde(default)]
                source: String,
                #[serde(default)]
                hints: Vec<String>,
            }
            let all: Vec<RawCommand> = self.0.get(&within("/command", directory)).await?;
            Ok(all
                .into_iter()
                .map(|command| Command {
                    name: command.name,
                    description: command.description.unwrap_or_default(),
                    argument_hint: (!command.hints.is_empty()).then(|| command.hints.join(" ")),
                    kind: if command.source == "skill" { "skill" } else { "command" },
                })
                .collect())
        })
    }

    fn tool_servers<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<Vec<String>>> {
        Box::pin(async move { Ok(self.config(directory).await?.mcp.into_keys().collect()) })
    }

    fn attach<'a>(
        &'a self,
        directory: &'a str,
        name: &'a str,
        mcp: Option<&'a Mcp>,
    ) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let Some(mcp) = mcp else {
                let path = format!("/mcp/{}/disconnect", encode(name));
                return self.0.send(Method::POST, &within(&path, directory), &json!({})).await;
            };
            let body = json!({ "name": name, "config": {
                "type": "remote",
                "url": mcp.url,
                "headers": { "Authorization": format!("Bearer {}", mcp.token) },
                "oauth": false,
            } });
            let status: Value = self.0.post(&within("/mcp", directory), &body).await?;
            if status[name]["status"] == "connected" {
                return Ok(());
            }
            let reason = status[name]["error"].as_str().unwrap_or("no reason given").to_owned();
            Err(Failure::Lost(Error::unavailable(format!(
                "OpenCode could not connect to Elevenex's tools: {reason}"
            ))))
        })
    }

    fn release<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            self.0.send(Method::POST, &within("/instance/dispose", directory), &json!({})).await
        })
    }
}

#[derive(Default, Deserialize)]
struct Config {
    model: Option<String>,
    small_model: Option<String>,
    default_agent: Option<String>,
    #[serde(default)]
    mcp: BTreeMap<String, Value>,
}
#[derive(Deserialize)]
struct Agent {
    name: String,
    model: Option<RawModel>,
    #[serde(default)]
    permission: Vec<RawRule>,
}

impl V1 {
    async fn raw_session(&self, id: &str) -> Reply<RawSession> {
        self.0.get(&format!("/session/{}", encode(id))).await
    }
    async fn config(&self, directory: &str) -> Reply<Config> {
        self.0.get(&within("/config", directory)).await
    }
    /// The agent that answers when a prompt names none.
    async fn agent(&self, directory: &str, plan: bool) -> Reply<Option<Agent>> {
        let configured = self.config(directory).await?.default_agent.filter(|_| !plan);
        let name = configured.unwrap_or_else(|| if plan { "plan" } else { "build" }.into());
        let agents: Vec<Agent> = self.0.get(&within("/agent", directory)).await?;
        Ok(agents.into_iter().find(|agent| agent.name == name))
    }

    /// Without a model in the prompt V1 stays with the one used last. When the
    /// person went back to "default", that one has to be named.
    async fn default_model(&self, dispatch: &Dispatch) -> Reply<Option<String>> {
        let Some(last) = self.raw_session(&dispatch.session).await?.model else { return Ok(None) };
        let configured = self.config(&dispatch.directory).await?.model;
        let last = format!("{}/{}", last.provider, last.id);
        let Some(configured) = configured.filter(|model| *model != last) else { return Ok(None) };
        let agent = self.agent(&dispatch.directory, dispatch.plan).await?;
        // An agent with a model of its own uses that.
        Ok(Some(configured).filter(|_| agent.is_none_or(|agent| agent.model.is_none())))
    }
}

fn raw_rules(rules: &[Rule]) -> Vec<RawRule> {
    let raw = |rule: &Rule| RawRule {
        permission: rule.permission.clone(),
        pattern: rule.pattern.clone(),
        action: rule.effect,
    };
    rules.iter().map(raw).collect()
}

fn raw_part(part: &Part) -> Option<Value> {
    match &part.kind {
        PartKind::Text(text) => Some(json!({ "id": part.id, "type": "text", "text": text })),
        PartKind::Picture(picture) => Some(json!({
            "id": part.id, "type": "file", "mime": picture.mime, "url": picture.to_url(),
        })),
        _ => None,
    }
}
