//! OpenCode 2.x.
//!
//! Facts worth knowing, all checked against 2.6:
//! - A prompt goes to the session's inbox and the reply proves it is there.
//!   The model reads it at the next step. The same id twice is one prompt.
//! - Agent, model and permissions belong to the session, not to a prompt.
//! - Agents run in the background by default. Their report starts a new run.
//! - Saved replies list text and reasoning in one sequence; events count each
//!   kind on its own. Counting per kind gives both the same ids.
//! - A run that a dying server left behind continues when the next one starts.

use crate::{
    catalog::{Builder, Entry},
    http::{Http, Reply, encode},
    model::*,
    rules::{Effect, Rule},
    v1::{Tokens, millis},
};
use base::Error;
use harness::{Answer, Choice, Command, Later, Mcp, Model, Outcome};
use http::Method;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{
    Deserialize, Serialize,
    de::{DeserializeOwned, IgnoredAny},
};
use serde_json::{Map, Value, json, value::RawValue};
use std::time::Duration;
use tokio::time::Instant;

pub struct V2(pub Http);

#[derive(Deserialize)]
struct Envelope<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    #[serde(default)]
    created: f64,
    #[serde(borrow, default)]
    data: Option<&'a RawValue>,
}
#[derive(Deserialize)]
struct Data<T> {
    data: T,
}

#[derive(Clone, PartialEq, Deserialize, Serialize)]
struct ModelRef {
    id: String,
    #[serde(rename = "providerID")]
    provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    variant: Option<String>,
}
impl ModelRef {
    fn new(model: &str, variant: Option<&String>) -> Option<Self> {
        let (provider, id) = model.split_once('/')?;
        Some(Self { id: id.into(), provider: provider.into(), variant: variant.cloned() })
    }
    fn name(&self) -> String {
        format!("{}/{}", self.provider, self.id)
    }
}
#[derive(Deserialize)]
struct Location {
    directory: String,
}
#[derive(Default, Deserialize)]
struct RawTime {
    #[serde(default)]
    created: f64,
    ran: Option<f64>,
    completed: Option<f64>,
}
#[derive(Deserialize)]
struct RawSession {
    id: Id,
    #[serde(rename = "parentID")]
    parent: Option<Id>,
    title: Option<String>,
    agent: Option<String>,
    model: Option<ModelRef>,
    time: RawTime,
    location: Location,
    revert: Option<RawRevert>,
    #[serde(default)]
    permissions: Vec<RawRule>,
}
#[derive(Deserialize)]
struct RawRevert {
    #[serde(rename = "messageID")]
    message: Id,
}
#[derive(PartialEq, Deserialize, Serialize)]
struct RawRule {
    action: String,
    resource: String,
    effect: Effect,
}
#[derive(Deserialize)]
struct RawError {
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    message: String,
}

#[derive(Deserialize)]
struct RawMessage {
    id: Id,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    time: RawTime,
    #[serde(default)]
    text: String,
    #[serde(default)]
    files: Vec<RawFile>,
    #[serde(default)]
    skills: Vec<RawSkill>,
    #[serde(default)]
    name: String,
    #[serde(default)]
    agent: String,
    model: Option<ModelRef>,
    #[serde(default)]
    content: Vec<Content>,
    finish: Option<String>,
    tokens: Option<Tokens>,
    status: Option<String>,
    #[serde(default)]
    summary: String,
    outcome: Option<String>,
    error: Option<RawError>,
    #[serde(rename = "shellID", default)]
    shell: Id,
    #[serde(default)]
    command: String,
    exit: Option<Value>,
    output: Option<ShellOutput>,
}
#[derive(Deserialize)]
struct RawFile {
    #[serde(default)]
    data: String,
    #[serde(default)]
    mime: String,
}
#[derive(Deserialize)]
struct RawSkill {
    #[serde(default)]
    name: String,
}
#[derive(Deserialize)]
struct ShellOutput {
    #[serde(default)]
    output: String,
}
#[derive(Deserialize)]
struct Content {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    id: Id,
    #[serde(default)]
    text: String,
    #[serde(default)]
    name: String,
    state: Option<RawState>,
    #[serde(default)]
    time: RawTime,
}
#[derive(Deserialize)]
struct RawState {
    status: String,
    /// The text so far while it is being written.
    #[serde(default)]
    input: Value,
    #[serde(default)]
    content: Vec<Output>,
    error: Option<RawError>,
    #[serde(default)]
    metadata: Option<Map<String, Value>>,
}
#[derive(Deserialize)]
struct Output {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    data: String,
    #[serde(alias = "mimeType", alias = "mediaType", default)]
    mime: String,
    #[serde(alias = "url", default)]
    uri: String,
}

#[derive(Deserialize)]
struct RawRequest {
    id: Id,
    #[serde(rename = "sessionID")]
    session: Id,
    action: String,
    #[serde(default)]
    resources: Vec<String>,
    #[serde(default)]
    save: Option<Vec<String>>,
    #[serde(default)]
    metadata: Value,
    source: Option<Source>,
}
#[derive(Deserialize)]
struct Source {
    id: Id,
}
#[derive(Deserialize)]
struct RawForm {
    id: Id,
    #[serde(rename = "sessionID")]
    session: Id,
    #[serde(default)]
    title: String,
    #[serde(default)]
    metadata: Value,
    fields: Vec<RawField>,
}
#[derive(Deserialize)]
struct RawField {
    key: String,
    #[serde(rename = "type")]
    kind: String,
    title: Option<String>,
    description: Option<String>,
    #[serde(default)]
    url: String,
    #[serde(default)]
    options: Vec<RawOption>,
}
#[derive(Deserialize)]
struct RawOption {
    value: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    description: String,
}

/// Fields of the many small events.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Loose {
    id: Id,
    #[serde(rename = "sessionID")]
    session: Id,
    #[serde(rename = "inboxID")]
    inbox: Id,
    #[serde(rename = "requestID")]
    request: Id,
    #[serde(rename = "assistantMessageID")]
    message: Id,
    #[serde(rename = "parentID")]
    parent: Option<Id>,
    title: Option<String>,
    agent: Option<String>,
    model: Option<ModelRef>,
    started: f64,
    ordinal: u32,
    text: String,
    delta: String,
    name: String,
    input: Value,
    content: Vec<Output>,
    metadata: Option<Map<String, Value>>,
    error: Option<RawError>,
    finish: Option<String>,
    tokens: Tokens,
    attempt: u64,
    location: Option<Location>,
    item: Option<Item>,
}
#[derive(Deserialize)]
struct Item {
    #[serde(rename = "type")]
    kind: String,
}

impl From<RawSession> for Session {
    fn from(raw: RawSession) -> Self {
        Self {
            id: raw.id,
            parent: raw.parent,
            directory: raw.location.directory,
            title: raw.title.unwrap_or_default(),
            agent: raw.agent,
            created: millis(raw.time.created),
            undone_from: raw.revert.map(|revert| revert.message),
        }
    }
}

impl From<RawError> for Broke {
    fn from(error: RawError) -> Self {
        if error.kind == "aborted" { Self::Stopped } else { Self::Failed(error.message) }
    }
}

fn part(id: impl Into<Id>, kind: PartKind) -> Part {
    Part { id: id.into(), kind }
}
fn text_id(ordinal: u32) -> Id {
    format!("t{ordinal}").into()
}
fn reasoning_id(ordinal: u32) -> Id {
    format!("r{ordinal}").into()
}

impl RawMessage {
    fn message(self) -> Message {
        let mut parts = Vec::new();
        let mut role = Role::Note;
        match self.kind.as_str() {
            "user" => {
                role = Role::User;
                parts.push(part("text", PartKind::Text(self.text)));
                for (index, file) in self.files.into_iter().enumerate() {
                    let kind = if file.mime.starts_with("image/") {
                        let (mime, data) = (file.mime.into(), file.data.into());
                        PartKind::Picture(Picture { mime, data })
                    } else {
                        PartKind::File
                    };
                    parts.push(part(format!("file{index}"), kind));
                }
                for (index, skill) in self.skills.into_iter().enumerate() {
                    parts.push(part(format!("skill{index}"), PartKind::Skill(skill.name)));
                }
            }
            "synthetic" => {
                role = Role::User;
                parts.push(part("text", PartKind::Synthetic(self.text)));
            }
            "assistant" => {
                let model = self.model.as_ref();
                let tokens = self.tokens.unwrap_or_default().total();
                role = Role::Assistant(Step {
                    parent: None,
                    agent: self.agent,
                    model: model.map(ModelRef::name).unwrap_or_default(),
                    effort: model.and_then(|model| model.variant.clone()),
                    summary: false,
                    end: self.time.completed.map(|at| End {
                        at: millis(at),
                        finish: self.finish,
                        tokens,
                        // A note of its own says so, once retries are over.
                        broke: None,
                    }),
                });
                let (mut texts, mut thoughts) = (0, 0);
                for content in self.content {
                    parts.push(match content.kind.as_str() {
                        "text" => {
                            texts += 1;
                            part(text_id(texts - 1), PartKind::Text(content.text))
                        }
                        "reasoning" => {
                            thoughts += 1;
                            part(reasoning_id(thoughts - 1), PartKind::Reasoning(content.text))
                        }
                        "tool" => part(content.id.clone(), content.tool()),
                        _ => continue,
                    });
                }
            }
            "compaction" => {
                let state = match self.status.as_deref() {
                    Some("completed") => Some(Ok(self.summary)),
                    Some("failed") => {
                        Some(Err(self.error.map(|error| error.message).unwrap_or_default()))
                    }
                    _ => None,
                };
                parts.push(part("compaction", PartKind::Compaction(state)));
            }
            "skill" => parts.push(part("skill", PartKind::Skill(self.name))),
            "shell" => {
                let status = self.status.unwrap_or_default();
                let mut metadata = Map::new();
                if let Some(exit) = self.exit {
                    metadata.insert("exit".into(), exit);
                }
                let tool = Tool {
                    call: self.shell.clone(),
                    name: "bash".into(),
                    input: json!({ "command": self.command }),
                    progress: match status.as_str() {
                        "running" => Progress::Running,
                        "exited" => Progress::Completed,
                        _ => Progress::Failed,
                    },
                    output: self.output.map(|output| output.output).unwrap_or_default(),
                    metadata,
                    started: Some(millis(self.time.created)),
                    ended: self.time.completed.map(millis),
                    ..Tool::default()
                };
                parts.push(part(self.shell, PartKind::Tool(Box::new(tool))));
            }
            "idle" => {
                let broke = match self.outcome.as_deref() {
                    Some("interrupted") => Some(Broke::Stopped),
                    Some("failed") => {
                        Some(self.error.map_or(Broke::Failed(String::new()), Broke::from))
                    }
                    _ => None,
                };
                parts.push(part("end", PartKind::Ended(broke)));
            }
            // Settings we made ourselves, and updates to the instructions.
            _ => {}
        }
        Message { id: self.id, at: millis(self.time.created), role, parts }
    }
}

impl Content {
    fn tool(self) -> PartKind {
        let state = self.state;
        let mut tool = Tool {
            call: self.id,
            name: self.name,
            started: self.time.ran.or(Some(self.time.created)).map(millis),
            ended: self.time.completed.map(millis),
            ..Tool::default()
        };
        if let Some(state) = state {
            tool.progress = match state.status.as_str() {
                "running" => Progress::Running,
                "completed" => Progress::Completed,
                "error" => Progress::Failed,
                _ => Progress::Pending,
            };
            // While it is being written the input is a fragment of text.
            tool.input = if state.input.is_object() { state.input } else { Value::Null };
            tool.metadata = state.metadata.unwrap_or_default();
            (tool.output, tool.pictures) = output(state.content);
            if let Some(error) = state.error {
                tool.output = error.message;
            }
        }
        PartKind::Tool(Box::new(tool))
    }
}

fn output(content: Vec<Output>) -> (String, Vec<Picture>) {
    let mut text = String::new();
    let mut pictures = Vec::new();
    for item in content {
        if item.kind == "text" {
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(&item.text);
        } else if let Some(picture) = Picture::from_url(&item.uri) {
            pictures.push(picture);
        } else if item.mime.starts_with("image/") && !item.data.is_empty() {
            pictures.push(Picture { mime: item.mime.into(), data: item.data.into() });
        }
    }
    (text, pictures)
}

impl RawRequest {
    fn request(self) -> (Id, Request) {
        let kind = RequestKind::Permission {
            name: self.action,
            patterns: self.resources,
            input: self.metadata,
            can_always: self.save.is_some_and(|save| !save.is_empty()),
        };
        (self.session, Request { id: self.id, call: self.source.map(|source| source.id), kind })
    }
}

impl RawForm {
    fn request(self) -> (Id, Request) {
        let fields = self.fields.into_iter().map(|field| {
            let kind = match field.kind.as_str() {
                "multiselect" => FieldKind::Many,
                "number" | "integer" => FieldKind::Number,
                "boolean" => FieldKind::Boolean,
                "external" => FieldKind::Link,
                _ => FieldKind::One,
            };
            let choices = field.options.into_iter().map(|option| Choice {
                // Answers are values. They only differ from labels in forms
                // that tool servers make up.
                label: if option.value.is_empty() { option.label } else { option.value },
                detail: option.description,
            });
            let text = field.description.or(field.title);
            let text = if kind == FieldKind::Link { Some(field.url) } else { text };
            Field {
                text: text.unwrap_or_else(|| field.key.clone()),
                key: field.key,
                kind,
                choices: choices.collect(),
            }
        });
        let call = self.metadata.pointer("/tool/id").and_then(Value::as_str).map(Id::from);
        let kind = RequestKind::Form { title: self.title, fields: fields.collect() };
        (self.session, Request { id: self.id, call, kind })
    }
}

fn at(path: &str, directory: &str) -> String {
    format!("{path}?location%5Bdirectory%5D={}", encode(directory))
}

/// V2 has other names for some of V1's permissions.
fn raw_rules(rules: &[Rule]) -> Vec<RawRule> {
    let raw = |rule: &Rule| RawRule {
        action: match rule.permission.as_str() {
            "bash" => "shell".into(),
            "task" => "subagent".into(),
            other => other.to_owned(),
        },
        resource: rule.pattern.clone(),
        effect: rule.effect,
    };
    rules.iter().map(raw).collect()
}

impl V2 {
    async fn data<T: DeserializeOwned>(&self, path: &str) -> Reply<T> {
        Ok(self.0.get::<Data<T>>(path).await?.data)
    }
    async fn raw_session(&self, id: &str) -> Reply<RawSession> {
        self.data(&format!("/api/session/{}", encode(id))).await
    }
    async fn config(&self, directory: &str) -> Reply<Vec<Value>> {
        self.0.get(&at("/api/config", directory)).await
    }

    /// Models and commands come from plugins, which a directory starts when it
    /// is first used. Until then lists are short or empty and do not say so.
    /// The list of plugins appears when all of them are done.
    async fn settled(&self, directory: &str) -> Reply<()> {
        let deadline = Instant::now() + Duration::from_secs(20);
        let path = at("/api/plugin", directory);
        while self.data::<Vec<IgnoredAny>>(&path).await?.is_empty() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        Ok(())
    }

    /// Bring the session's agent and model in line with what was chosen.
    async fn configure(&self, dispatch: &Dispatch) -> Reply<()> {
        let session = self.raw_session(&dispatch.session).await?;
        let path = |what| format!("/api/session/{}/{what}", encode(&dispatch.session));
        let planning = session.agent.as_deref() == Some("plan");
        if dispatch.plan != planning {
            let agent =
                if dispatch.plan { "plan".to_owned() } else { self.agent(dispatch).await? };
            self.0.send(Method::POST, &path("agent"), &json!({ "agent": agent })).await?;
        }
        let wanted = match &dispatch.model {
            Some(model) => ModelRef::new(model, dispatch.effort.as_ref()),
            // Nothing was ever chosen, so there is nothing to undo.
            None if session.model.is_none() && dispatch.effort.is_none() => None,
            None => {
                let default: Option<ModelInfo> =
                    self.data(&at("/api/model/default", &dispatch.directory)).await?;
                default.and_then(|model| ModelRef::new(&model.name(), dispatch.effort.as_ref()))
            }
        };
        if wanted.is_some() && wanted != session.model {
            self.0.send(Method::POST, &path("model"), &json!({ "model": wanted })).await?;
        }
        Ok(())
    }

    /// The agent to return to after planning.
    async fn agent(&self, dispatch: &Dispatch) -> Reply<String> {
        #[derive(Deserialize)]
        struct Agent {
            id: String,
            mode: String,
            hidden: bool,
        }
        let configured = self.config(&dispatch.directory).await?;
        let configured = configured
            .iter()
            .rev()
            .find_map(|entry| entry.pointer("/info/default_agent")?.as_str().map(str::to_owned));
        let agents: Vec<Agent> = self.data(&at("/api/agent", &dispatch.directory)).await?;
        let usable = |id: &str| {
            agents.iter().any(|a| a.id == id && !a.hidden && a.mode != "subagent" && id != "plan")
        };
        Ok(configured.filter(|id| usable(id)).unwrap_or_else(|| "build".into()))
    }
}

#[derive(Deserialize)]
struct ModelInfo {
    id: String,
    #[serde(rename = "providerID")]
    provider: String,
    name: String,
    #[serde(default)]
    family: Option<String>,
    #[serde(default)]
    status: String,
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    variants: Vec<Variant>,
    limit: Limit,
    time: Released,
}
#[derive(Deserialize)]
struct Variant {
    id: String,
}
#[derive(Deserialize)]
struct Limit {
    context: f64,
}
#[derive(Deserialize)]
struct Released {
    released: f64,
}
impl ModelInfo {
    fn name(&self) -> String {
        format!("{}/{}", self.provider, self.id)
    }
}

impl Wire for V2 {
    fn events(&self) -> &'static str {
        "/api/event"
    }

    fn decode(&self, event: &[u8]) -> base::Result<Signal> {
        let Envelope { kind, created, data } = serde_json::from_slice(event)?;
        let Some(data) = data.map(RawValue::get) else { return Ok(Signal::Nothing) };
        let (session, fact) = match kind {
            "permission.asked" => {
                let (session, request) = serde_json::from_str::<RawRequest>(data)?.request();
                (session, Fact::Asked(request))
            }
            "form.created" => {
                #[derive(Deserialize)]
                struct Created {
                    form: RawForm,
                }
                let (session, request) = serde_json::from_str::<Created>(data)?.form.request();
                (session, Fact::Asked(request))
            }
            // The rest share their fields. Look before parsing: most events
            // are about models, plugins and files, and say nothing to us.
            _ if !["session.", "permission.", "form."].iter().any(|p| kind.starts_with(p)) => {
                return Ok(Signal::Nothing);
            }
            _ => {
                let event: Loose = serde_json::from_str(data)?;
                let session = event.session.clone();
                match event.fact(kind, created) {
                    Some(fact) => (session, fact),
                    None => return Ok(Signal::Nothing),
                }
            }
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
            let body = json!({
                "location": { "directory": directory },
                "title": title,
                "permissions": raw_rules(rules),
            });
            Ok(self.0.post::<Data<RawSession>>("/api/session", &body).await?.data.id)
        })
    }

    fn session<'a>(&'a self, id: &'a str) -> Later<'a, Reply<Session>> {
        Box::pin(async move { Ok(self.raw_session(id).await?.into()) })
    }

    fn children<'a>(&'a self, id: &'a str) -> Later<'a, Reply<Vec<Session>>> {
        Box::pin(async move {
            // The newest are the ones that may still run.
            let path = format!("/api/session?limit=200&parentID={}", encode(id));
            let children: Vec<RawSession> = self.data(&path).await?;
            Ok(children.into_iter().map(Session::from).collect())
        })
    }

    fn rename<'a>(&'a self, id: &'a str, title: &'a str) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let path = format!("/api/session/{}", encode(id));
            self.0.send(Method::PATCH, &path, &json!({ "title": title })).await
        })
    }

    fn remove<'a>(&'a self, id: &'a str) -> Later<'a, Reply<()>> {
        Box::pin(async move { self.0.delete(&format!("/api/session/{}", encode(id))).await })
    }

    fn relocate<'a>(&'a self, id: &'a str, directory: &'a str) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let path = format!("/api/session/{}/move", encode(id));
            self.0.send(Method::POST, &path, &json!({ "directory": directory })).await
        })
    }

    fn fork<'a>(&'a self, id: &'a str, before: Option<&'a str>) -> Later<'a, Reply<Id>> {
        Box::pin(async move {
            let path = format!("/api/session/{}/fork", encode(id));
            let body = json!({ "before": before });
            Ok(self.0.post::<Data<RawSession>>(&path, &body).await?.data.id)
        })
    }

    fn permit<'a>(
        &'a self,
        id: &'a str,
        _: &'a str,
        _: bool,
        rules: &'a [Rule],
    ) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let wanted = raw_rules(rules);
            if self.raw_session(id).await?.permissions == wanted {
                return Ok(());
            }
            let path = format!("/api/session/{}", encode(id));
            self.0.send(Method::PATCH, &path, &json!({ "permissions": wanted })).await
        })
    }

    fn instruct<'a>(&'a self, id: &'a str, text: &'a str) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let path =
                format!("/api/experimental/session/{}/instructions/entries/elevenex", encode(id));
            self.0.send(Method::PUT, &path, &json!({ "value": text })).await
        })
    }

    fn action(&self, command: Command, arguments: String) -> Action {
        match command.kind {
            "skill" => Action::Skill(command.name),
            _ => Action::Command { name: command.name, arguments },
        }
    }

    fn dispatch<'a>(&'a self, dispatch: &'a Dispatch) -> Later<'a, Reply<Taken>> {
        Box::pin(async move {
            self.configure(dispatch).await?;
            let session = format!("/api/session/{}", encode(&dispatch.session));
            let mut text = "";
            let mut files = Vec::new();
            for part in &dispatch.parts {
                match &part.kind {
                    PartKind::Text(prompt) => text = prompt,
                    PartKind::Picture(picture) => files.push(json!({ "uri": picture.to_url() })),
                    _ => {}
                }
            }
            let mut body = json!({ "id": dispatch.message, "text": text, "files": files });
            match &dispatch.action {
                Action::Prompt => {}
                Action::Skill(id) => body["skills"] = json!([{ "id": id }]),
                Action::Command { name, arguments } => {
                    let body = json!({ "name": name, "text": arguments, "files": files });
                    // Some commands work before they answer.
                    self.0.outlast(&format!("{session}/command"), &body).await?;
                    return Ok(Taken::Yes);
                }
                Action::Compact => {
                    self.0.send(Method::POST, &format!("{session}/compact"), &json!({})).await?;
                    return Ok(Taken::Yes);
                }
            }
            self.0.send(Method::POST, &format!("{session}/prompt"), &body).await?;
            Ok(Taken::Yes)
        })
    }

    fn abort<'a>(&'a self, id: &'a str) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let path = format!("/api/session/{}/interrupt", encode(id));
            self.0.send(Method::POST, &path, &json!({})).await
        })
    }

    fn background<'a>(&'a self, id: &'a str) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let path = format!("/api/session/{}/background", encode(id));
            self.0.send(Method::POST, &path, &json!({})).await
        })
    }

    fn can_background<'a>(&'a self, _: &'a str) -> Later<'a, Reply<bool>> {
        Box::pin(async { Ok(true) })
    }

    fn active<'a>(&'a self, _: &'a str) -> Later<'a, Reply<FxHashSet<Id>>> {
        Box::pin(async move {
            let all: FxHashMap<Id, Value> = self.data("/api/session/active").await?;
            Ok(all.into_keys().collect())
        })
    }

    fn page<'a>(
        &'a self,
        id: &'a str,
        before: Option<&'a str>,
        limit: usize,
    ) -> Later<'a, Reply<Page>> {
        Box::pin(async move {
            let mut path = format!("/api/session/{}/message?limit={limit}", encode(id));
            match before {
                Some(before) => path.push_str(&format!("&cursor={}", encode(before))),
                None => path.push_str("&order=desc"),
            }
            #[derive(Deserialize)]
            struct Listing<'a> {
                #[serde(borrow)]
                data: Vec<&'a RawValue>,
                cursor: Cursor,
            }
            #[derive(Deserialize)]
            struct Cursor {
                next: Option<String>,
            }
            let body = self.0.fetch(&path).await?.body;
            let page = crate::blocking(body, move |body| {
                let Listing { data, cursor } = serde_json::from_slice(body)?;
                // The oldest page has a cursor too, to an empty one.
                let before = cursor.next.filter(|_| data.len() >= limit);
                let messages = data.into_iter().rev().map(|raw| {
                    let message = serde_json::from_str::<RawMessage>(raw.get())?.message();
                    Ok((fingerprint(raw.get()), message))
                });
                Ok(Page { messages: messages.collect::<serde_json::Result<_>>()?, before })
            });
            page.await
        })
    }

    fn message<'a>(&'a self, session: &'a str, id: &'a str) -> Later<'a, Reply<Message>> {
        Box::pin(async move {
            let path = format!("/api/session/{}/message/{}", encode(session), encode(id));
            let body = self.0.fetch(&path).await?.body;
            crate::blocking(body, |body| {
                Ok(serde_json::from_slice::<Data<RawMessage>>(body)?.data.message())
            })
            .await
        })
    }

    fn opening<'a>(&'a self, session: &'a Session) -> Later<'a, Reply<Option<Message>>> {
        Box::pin(async move {
            let id = encode(&session.id);
            let path = format!("/api/session/{id}/message?limit=1&order=asc&type=user");
            let first: Vec<RawMessage> = self.data(&path).await?;
            Ok(first.into_iter().next().map(RawMessage::message))
        })
    }

    fn has_prompt<'a>(&'a self, session: &'a str, id: &'a str) -> Later<'a, Reply<bool>> {
        Box::pin(async move {
            #[derive(Deserialize)]
            struct Waiting {
                id: Id,
            }
            // It leaves the inbox when it becomes a message, so look there first.
            let path = format!("/api/session/{}/inbox", encode(session));
            let inbox: Vec<Waiting> = self.data(&path).await?;
            if inbox.iter().any(|waiting| *waiting.id == *id) {
                return Ok(true);
            }
            match self.message(session, id).await {
                Ok(_) => Ok(true),
                Err(failure) if failure.is_missing() => Ok(false),
                Err(failure) => Err(failure),
            }
        })
    }

    fn requests<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<Vec<(Id, Request)>>> {
        Box::pin(async move {
            let permissions: Vec<RawRequest> =
                self.data(&at("/api/permission/request", directory)).await?;
            let forms: Vec<RawForm> = self.data(&at("/api/form", directory)).await?;
            let permissions = permissions.into_iter().map(RawRequest::request);
            Ok(permissions.chain(forms.into_iter().map(RawForm::request)).collect())
        })
    }

    fn permission<'a>(
        &'a self,
        session: &'a str,
        _: &'a str,
        id: &'a str,
        verdict: Verdict,
        reason: Option<&'a str>,
    ) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let decision = match verdict {
                Verdict::Once => "once",
                Verdict::Always => "always",
                Verdict::Reject => "reject",
            };
            let path = format!("/api/session/{}/permission/{}/reply", encode(session), encode(id));
            let body = json!({ "decision": decision, "message": reason });
            self.0.send(Method::POST, &path, &body).await
        })
    }

    fn answer<'a>(
        &'a self,
        session: &'a str,
        _: &'a str,
        id: &'a str,
        fields: &'a [Field],
        answers: Option<&'a [Answer]>,
    ) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let path = format!("/api/session/{}/form/{}", encode(session), encode(id));
            let Some(answers) = answers else { return self.0.delete(&path).await };
            let mut answer = Map::new();
            for field in fields {
                if field.kind == FieldKind::Link {
                    answer.insert(field.key.clone(), true.into());
                    continue;
                }
                let given = answers.iter().find(|answer| answer.question == field.key);
                let Some(values) = given.map(|answer| &answer.values) else { continue };
                let first = values.first().map(String::as_str);
                let value = match field.kind {
                    FieldKind::Many => json!(values),
                    FieldKind::Boolean => json!(first == Some("Yes")),
                    FieldKind::Number => {
                        let number = first.and_then(|text| text.trim().parse::<f64>().ok());
                        let Some(number) = number else {
                            let error = Error::invalid("Enter a number.");
                            return Err(crate::http::Failure::Unsent(error));
                        };
                        // An integer field refuses `3.0`.
                        #[expect(clippy::cast_possible_truncation, reason = "checked to be whole")]
                        if number.fract() == 0.0 { json!(number as i64) } else { json!(number) }
                    }
                    _ => match first {
                        Some(text) => text.into(),
                        None => continue,
                    },
                };
                answer.insert(field.key.clone(), value);
            }
            self.0.send(Method::POST, &format!("{path}/reply"), &json!({ "answer": answer })).await
        })
    }

    fn models<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<Models>> {
        Box::pin(async move {
            #[derive(Deserialize)]
            struct Provider {
                id: String,
                name: String,
            }
            self.settled(directory).await?;
            let default: Option<ModelInfo> =
                self.data(&at("/api/model/default", directory)).await?;
            let models: Vec<ModelInfo> = self.data(&at("/api/model", directory)).await?;
            let providers: Vec<Provider> = self.data(&at("/api/provider", directory)).await?;
            let mut found = Builder::default();
            for model in models {
                if !model.enabled || model.status == "deprecated" {
                    continue;
                }
                let provider = providers.iter().find(|provider| provider.id == model.provider);
                let provider = provider.map_or(&model.provider, |provider| &provider.name);
                found.add(Entry {
                    model: Model {
                        id: model.name(),
                        label: format!("{provider} · {}", model.name),
                        efforts: Some(model.variants.into_iter().map(|v| v.id).collect()),
                        ..Model::default()
                    },
                    family: model.family.unwrap_or_default(),
                    released: format!("{:015.0}", model.time.released),
                    context: model.limit.context,
                });
            }
            Ok(found.finish(default.map(|model| model.name()), None))
        })
    }

    fn commands<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<Vec<Command>>> {
        Box::pin(async move {
            #[derive(Deserialize)]
            struct Named {
                name: String,
                description: Option<String>,
            }
            #[derive(Deserialize)]
            struct Skill {
                id: String,
                description: Option<String>,
            }
            self.settled(directory).await?;
            let commands: Vec<Named> = self.data(&at("/api/command", directory)).await?;
            let skills: Vec<Skill> = self.data(&at("/api/skill", directory)).await?;
            let command = |name, description: Option<String>, kind| Command {
                name,
                description: description.unwrap_or_default(),
                argument_hint: None,
                kind,
            };
            Ok(commands
                .into_iter()
                .map(|found| command(found.name, found.description, "command"))
                .chain(
                    skills.into_iter().map(|found| command(found.id, found.description, "skill")),
                )
                .collect())
        })
    }

    fn tool_servers<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<Vec<String>>> {
        Box::pin(async move {
            let config = self.config(directory).await?;
            let servers = config
                .iter()
                .filter_map(|entry| entry.pointer("/info/mcp/servers")?.as_object().map(Map::keys));
            Ok(servers.flatten().cloned().collect())
        })
    }

    fn attach<'a>(
        &'a self,
        directory: &'a str,
        name: &'a str,
        mcp: Option<&'a Mcp>,
    ) -> Later<'a, Reply<()>> {
        Box::pin(async move {
            let path = at(&format!("/api/experimental/mcp/{}", encode(name)), directory);
            let Some(mcp) = mcp else { return self.0.delete(&path).await };
            let body = json!({ "config": {
                "type": "remote",
                "url": mcp.url,
                "headers": { "Authorization": format!("Bearer {}", mcp.token) },
                "oauth": false,
                // Offered to the model directly, as on V1, and not only
                // inside programs it writes.
                "codemode": false,
            } });
            self.0.send(Method::PUT, &path, &body).await
        })
    }

    fn release<'a>(&'a self, directory: &'a str) -> Later<'a, Reply<()>> {
        Box::pin(async move { self.0.delete(&at("/api/debug/location", directory)).await })
    }
}

impl Loose {
    fn fact(self, kind: &str, created: f64) -> Option<Fact> {
        let message = self.message;
        let text = |id, text| Fact::Part { message: message.clone(), part: part(id, text) };
        let tool = |tool: Tool| Fact::Part {
            message: message.clone(),
            part: part(tool.call.clone(), PartKind::Tool(Box::new(tool))),
        };
        Some(match kind {
            "session.created" => Fact::Created(Session {
                id: self.session,
                parent: self.parent,
                directory: self.location.map(|location| location.directory).unwrap_or_default(),
                title: self.title.unwrap_or_default(),
                agent: self.agent,
                created: millis(created),
                undone_from: None,
            }),
            "session.inbox.enqueued" if self.item.is_some_and(|item| item.kind == "user") => {
                Fact::Admitted(self.inbox)
            }
            "session.inbox.delivered" => Fact::Delivered(self.inbox, millis(created)),
            "session.execution.started" => Fact::Busy,
            "session.execution.succeeded" => Fact::Idle(Some(Outcome::Done)),
            "session.execution.interrupted" => Fact::Idle(Some(Outcome::Interrupted)),
            "session.execution.failed" => {
                let message = self.error.map(|error| error.message).unwrap_or_default();
                Fact::Idle(Some(Outcome::Failed { message }))
            }
            "session.step.started" => {
                let model = self.model.as_ref();
                Fact::Message(Message {
                    id: message.clone(),
                    at: millis(self.started),
                    role: Role::Assistant(Step {
                        agent: self.agent.unwrap_or_default(),
                        model: model.map(ModelRef::name).unwrap_or_default(),
                        effort: model.and_then(|model| model.variant.clone()),
                        ..Step::default()
                    }),
                    parts: vec![],
                })
            }
            "session.step.ended" | "session.step.failed" => {
                let tokens = self.tokens.total();
                let end = End { at: millis(created), finish: self.finish, tokens, broke: None };
                Fact::StepEnded { message, end }
            }
            "session.text.started" | "session.text.ended" => {
                text(text_id(self.ordinal), PartKind::Text(self.text))
            }
            "session.reasoning.started" | "session.reasoning.ended" => {
                text(reasoning_id(self.ordinal), PartKind::Reasoning(self.text))
            }
            "session.text.delta" => {
                Fact::Text { message, part: text_id(self.ordinal), added: self.delta }
            }
            "session.reasoning.delta" => {
                Fact::Text { message, part: reasoning_id(self.ordinal), added: self.delta }
            }
            "session.tool.input.started" => tool(Tool {
                call: self.id,
                name: self.name,
                started: Some(millis(created)),
                ..Tool::default()
            }),
            "session.tool.called" | "session.tool.progress" => tool(Tool {
                call: self.id,
                input: self.input,
                progress: Progress::Running,
                metadata: self.metadata.unwrap_or_default(),
                ..Tool::default()
            }),
            "session.tool.success" | "session.tool.failed" => {
                let (output, pictures) = output(self.content);
                let error = self.error.map(|error| error.message);
                tool(Tool {
                    call: self.id,
                    progress: if error.is_some() { Progress::Failed } else { Progress::Completed },
                    output: error.unwrap_or(output),
                    pictures,
                    metadata: self.metadata.unwrap_or_default(),
                    ended: Some(millis(created)),
                    ..Tool::default()
                })
            }
            "session.retry.scheduled" => Fact::Retry {
                // It counts the attempt to come.
                attempt: self.attempt.saturating_sub(1),
                message: self.error.map(|error| error.message).unwrap_or_default(),
            },
            "session.compaction.started"
            | "session.compaction.ended"
            | "session.compaction.failed"
            | "session.skill.activated" => Fact::Look,
            "permission.replied" => Fact::Settled(self.request),
            "form.replied" | "form.cancelled" => Fact::Settled(self.id),
            _ => return None,
        })
    }
}
