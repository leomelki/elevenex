//! JSON-RPC as far as a server of tools needs it.

use crate::{
    Inner, Options, Place, Tools, instructions,
    stream::{Call, Stream},
    tool::{self, Answer, Effect, Info},
    tools::{self, Me},
};
use base::{Error, Kind, Result, SessionId};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde::Deserialize;
use serde_json::{
    Map, Value, json,
    value::{RawValue, to_raw_value},
};
use std::{sync::Arc, time::Duration};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

/// Newest first. What this server uses of them is the same in all.
const VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/// A reply that takes longer becomes a [`Stream`]. Some clients wait only so
/// long for the first byte.
const SOON: Duration = Duration::from_secs(5);

const PARSE_ERROR: i32 = -32700;
const INVALID_REQUEST: i32 = -32600;
const NO_SUCH_METHOD: i32 = -32601;
const INVALID_PARAMS: i32 = -32602;

/// What to answer over HTTP.
pub enum Reply {
    /// Status 202 and no body.
    Accepted,
    /// Status 200, `application/json`.
    Message(String),
    /// Status 200, `text/event-stream`.
    Stream(Stream),
}

#[derive(Deserialize)]
struct Message<'a> {
    #[serde(borrow, default)]
    id: Option<&'a RawValue>,
    #[serde(default)]
    method: Option<String>,
    #[serde(borrow, default)]
    params: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct CallParams {
    name: String,
    #[serde(default)]
    arguments: Option<Map<String, Value>>,
    #[serde(default, rename = "_meta")]
    meta: Option<Meta>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    #[serde(default)]
    progress_token: Option<Value>,
}

/// Keep discovery and enforcement in step. Role-specific tools additionally
/// check authority at the operation boundary, even if an old client names one.
fn managed_tool(name: &str) -> bool {
    matches!(
        name,
        "get_current_session"
            | "get_task"
            | "review_changes"
            | "read_session"
            | "grep_session"
            | "session_status"
            | "list_agent_harnesses"
            | "save_task_artefact"
            | "write_artefact_file"
            | "artefact_format_guide"
            | "list_artefacts"
            | "run_terminal"
            | "write_terminal"
            | "stop_terminal"
            | "list_terminals"
            | "read_terminal"
            | "read_artefact"
    )
}

impl Tools {
    pub fn new(options: Options) -> Self {
        let Options {
            life,
            git,
            work,
            sessions,
            chat,
            reviews,
            terminals,
            artefacts,
            harnesses,
            more,
        } = options;
        let engine = Arc::new(tools::Engine {
            life,
            git,
            work,
            sessions,
            chat,
            reviews,
            terminals,
            artefacts,
            harnesses,
            made: crate::once::Once::default(),
        });
        let own = tools::all();
        let mut known = FxHashMap::default();
        let mut listed = Vec::new();
        let mut lead = Vec::new();
        let mut worker = Vec::new();
        let mut add = |info: &Info, place| {
            if known.contains_key(info.name) {
                tracing::error!(tool = info.name, "two tools have the same name");
                return;
            }
            known.insert(info.name, (info.effect, place));
            let description = info.describe();
            match info.name {
                "lead_brief" => {
                    lead.push(description.clone());
                    worker.push(description);
                }
                "worker_report" => worker.push(description),
                name if name.starts_with("lead_") => lead.push(description),
                name => {
                    if matches!(place, Place::More(_)) || managed_tool(name) {
                        worker.push(description.clone());
                        lead.push(description.clone());
                    }
                    listed.push(description);
                }
            }
        };
        for (at, tool) in own.iter().enumerate() {
            add(&tool.info, Place::Own(at));
        }
        for (at, set) in more.iter().enumerate() {
            set.list().iter().for_each(|info| add(info, Place::More(at)));
        }
        let list = |tools: Vec<Value>| {
            to_raw_value(&json!({"tools":tools})).unwrap_or_else(|_| RawValue::NULL.to_owned())
        };
        Self(Arc::new(Inner {
            engine,
            own,
            more,
            known,
            // Maps with text for keys always serialize.
            list: list(listed),
            lead_list: list(lead),
            worker_list: list(worker),
            running: Mutex::default(),
        }))
    }

    /// Answer one HTTP body sent by this conversation's agent. Dropping the
    /// future, or the stream it returned, stops waiting for the answer. What a
    /// tool has begun by then is still carried out.
    pub async fn handle(&self, caller: SessionId, body: &[u8]) -> Reply {
        let message: Message<'_> = match serde_json::from_slice(body) {
            // A list would be read as the fields of one message. No client
            // sends several at once, and the protocol gave that up again.
            Ok(_) if body.trim_ascii_start().starts_with(b"[") => {
                return failure(None, INVALID_REQUEST, "Send one JSON-RPC message.");
            }
            Ok(message) => message,
            Err(error) if error.is_data() => {
                return failure(None, INVALID_REQUEST, "Send one JSON-RPC message.");
            }
            Err(_) => return failure(None, PARSE_ERROR, "This is not JSON."),
        };
        let Some(method) = message.method else {
            // An answer to something we never ask.
            return match message.id {
                Some(_) => Reply::Accepted,
                None => failure(None, INVALID_REQUEST, "A method is missing."),
            };
        };
        let params = message.params.map_or("{}", RawValue::get);
        let Some(id) = message.id else {
            if method == "notifications/cancelled" {
                self.call_off(caller, params);
            }
            return Reply::Accepted;
        };
        match &*method {
            "initialize" | "tools/list" => {
                let (list, guide) = match self.0.engine.sessions.goal_membership(caller).await {
                    Ok(Some((_, session::GoalRole::Lead))) => {
                        (&self.0.lead_list, instructions::LEAD)
                    }
                    Ok(Some((_, session::GoalRole::Worker))) => {
                        (&self.0.worker_list, instructions::WORKER)
                    }
                    Ok(None) => (&self.0.list, instructions::SERVER.trim()),
                    Err(_) => {
                        return failure(
                            Some(id),
                            -32603,
                            "Could not read the conversation's role.",
                        );
                    }
                };
                if &*method == "initialize" {
                    success(id, &self.hello(params, guide))
                } else {
                    success(id, list)
                }
            }
            "ping" => success(id, &json!({})),
            "tools/call" => self.call(caller, id, params).await,
            _ => failure(Some(id), NO_SUCH_METHOD, "This server only offers tools."),
        }
    }

    fn hello(&self, params: &str, guide: &str) -> Value {
        #[derive(Default, Deserialize)]
        #[serde(rename_all = "camelCase", default)]
        struct Hello {
            protocol_version: String,
        }
        let asked: Hello = serde_json::from_str(params).unwrap_or_default();
        let version = VERSIONS.iter().find(|known| **known == asked.protocol_version);
        json!({
            "protocolVersion": version.unwrap_or(&VERSIONS[0]),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "elevenex", "version": env!("CARGO_PKG_VERSION") },
            "instructions": format!("{guide}\n\n{}", instructions::SHELL_GUIDANCE),
        })
    }

    fn call_off(&self, caller: SessionId, params: &str) {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Cancelled<'a> {
            #[serde(borrow)]
            request_id: &'a RawValue,
        }
        if let Ok(cancelled) = serde_json::from_str::<Cancelled<'_>>(params) {
            let key = (caller, cancelled.request_id.get().to_owned());
            if let Some(call) = self.0.running.lock().get(&key) {
                call.cancel();
            }
        }
    }

    async fn call(&self, caller: SessionId, id: &RawValue, params: &str) -> Reply {
        let params: CallParams = match serde_json::from_str(params) {
            Ok(params) => params,
            Err(_) => {
                let expected = "Name a tool, and pass its arguments as an object.";
                return failure(Some(id), INVALID_PARAMS, expected);
            }
        };
        let Some((effect, place)) = self.0.known.get(&*params.name).copied() else {
            let name = base::clip(&params.name, 80).text;
            return failure(Some(id), INVALID_PARAMS, &format!("There is no tool `{name}`."));
        };
        let token = params.meta.and_then(|meta| meta.progress_token);
        let (inner, id) = (self.0.clone(), id.to_owned());
        let began = Instant::now();
        let mut call: Call = Box::pin(async move {
            let running = Running::new(&inner, (caller, id.get().to_owned()));
            let called_off = running.token.clone();
            let arguments = params.arguments.unwrap_or_default();
            let work = Box::pin(inner.run(caller, effect, place, &params.name, arguments));
            let outcome = called_off.run_until_cancelled(work).await?;
            note(caller, &params.name, began, &outcome);
            Some(message(&id, &tool::result(outcome)))
        });
        match tokio::time::timeout(SOON, &mut call).await {
            Ok(Some(message)) => Reply::Message(message),
            // The client does not want to hear of it any more.
            Ok(None) => Reply::Accepted,
            Err(_) => Reply::Stream(Stream::new(call, token, began)),
        }
    }
}

impl Inner {
    async fn run(
        &self,
        caller: SessionId,
        effect: Effect,
        place: Place,
        name: &str,
        arguments: Map<String, Value>,
    ) -> Result<Answer> {
        let me = Me { engine: self.engine.clone(), id: caller };
        if matches!(effect, Effect::Acts | Effect::Ends) && me.authority().await?.planning {
            return Err(Error::conflict(
                "This conversation is in plan mode. Present the plan, and do this once it is approved.",
            )
            .code("plan-mode"));
        }
        // A managed agent cannot escape the team's capacity and checkout
        // controls through ordinary delegation, messaging or lifecycle tools.
        if matches!(place, Place::Own(_)) {
            let resource = |key| arguments.get(key).map(|id: &Value| id.as_i64().unwrap_or(-1));
            if me.engine.sessions.managed(caller, resource("taskId"), resource("sessionId")).await?
            {
                let allowed = managed_tool(name)
                    && (name != "read_artefact" || !arguments.contains_key("link"));
                if !allowed {
                    return Err(Error::forbidden(
                        "Use the assigned goal tools. Read artefacts by taskId and id.",
                    ));
                }
            }
        }
        match place {
            Place::Own(at) => (self.own[at].run)(me, arguments).await,
            Place::More(at) => self.more[at].call(caller, name, arguments).await,
        }
    }
}

/// Lets a call be called off by its id for as long as it runs.
struct Running<'a> {
    inner: &'a Inner,
    key: (SessionId, String),
    token: CancellationToken,
}
impl<'a> Running<'a> {
    fn new(inner: &'a Inner, key: (SessionId, String)) -> Self {
        let token = CancellationToken::new();
        inner.running.lock().insert(key.clone(), token.clone());
        Self { inner, key, token }
    }
}
impl Drop for Running<'_> {
    fn drop(&mut self) {
        // Ends the entry of this call. A second one with the same id, which a
        // client should not send, can then only be ended by its connection.
        self.inner.running.lock().remove(&self.key);
    }
}

fn note(caller: SessionId, tool: &str, began: Instant, outcome: &Result<Answer>) {
    let took = began.elapsed().as_millis();
    match outcome {
        Err(error) if error.kind() == Kind::Internal => {
            tracing::error!(%caller, tool, took, ?error, "a tool failed");
        }
        Err(error) => tracing::debug!(%caller, tool, took, ?error, "a tool refused"),
        Ok(_) => tracing::debug!(%caller, tool, took, "a tool answered"),
    }
}

fn message(id: &RawValue, result: &impl serde::Serialize) -> String {
    #[derive(serde::Serialize)]
    struct Success<'a, T> {
        jsonrpc: &'static str,
        id: &'a RawValue,
        result: &'a T,
    }
    // Everything sent has text for keys, so this cannot fail.
    serde_json::to_string(&Success { jsonrpc: "2.0", id, result }).unwrap_or_default()
}
fn success(id: &RawValue, result: &impl serde::Serialize) -> Reply {
    Reply::Message(message(id, result))
}
fn failure(id: Option<&RawValue>, code: i32, message: &str) -> Reply {
    let id = id.unwrap_or(RawValue::NULL);
    let error = json!({ "code": code, "message": message });
    Reply::Message(json!({ "jsonrpc": "2.0", "id": id, "error": error }).to_string())
}
