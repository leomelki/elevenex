//! What browsers need of tasks and conversations, and the tools they give them.

use super::arguments::{read, wrong};
use base::{Error, Result, SessionId, TaskId};
use browser::{Asked, Browsers, GUIDE, Outcome, Place, Status};
use mcp::{Answer, Effect, Info, ToolSet};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use session::Sessions;
use std::time::Duration;
use term::Terminals;
use work::Work;

pub struct TasksForBrowsers {
    pub work: Work,
    pub sessions: Sessions,
    pub terminals: Terminals,
}

impl browser::World for TasksForBrowsers {
    fn task_of(&self, session: SessionId) -> browser::Later<'_, Result<TaskId>> {
        Box::pin(async move {
            let row = self.sessions.row(session).await?;
            if row.archived_at.is_some() {
                return Err(Error::conflict("This conversation is archived."));
            }
            self.work.checkout(row.task).await.map(|_| row.task)
        })
    }
    fn is_open(&self, task: TaskId) -> browser::Later<'_, Result<()>> {
        Box::pin(async move { self.work.checkout(task).await.map(drop) })
    }
    fn ports(&self, task: TaskId) -> browser::Later<'_, Vec<u16>> {
        Box::pin(ports(&self.terminals, task))
    }
}

/// Where programs in the terminals of a task listen, for a start page.
pub async fn ports(terminals: &Terminals, task: TaskId) -> Vec<u16> {
    let open = terminals.list(task).await;
    let services = open.terminals.iter().flat_map(|terminal| &terminal.services);
    let mut ports: Vec<u16> = services.map(|service| service.port).collect();
    ports.sort_unstable();
    ports.dedup();
    ports.truncate(32);
    ports
}

pub struct BrowserTools(pub Browsers);

impl ToolSet for BrowserTools {
    // Antigravity hides a tool with a long description from its model, so what
    // there is to know is in the guide.
    fn list(&self) -> Vec<Info> {
        let schema = |fields: Value, required: &[&str]| json!({ "type": "object", "properties": fields, "required": required, "additionalProperties": false });
        vec![
            Info {
                name: "browser_run",
                about: "Run JavaScript with Playwright in this task's browser. Call it without code first: it answers with the guide.",
                schema: schema(
                    json!({
                        "code": { "type": "string", "maxLength": 65536, "description": "Body of an async function that uses context, browser, expect, state, emitImage and human. Leave it out to read the guide; that starts no browser." },
                        "timeoutMs": { "type": "integer", "minimum": 250, "maximum": 60000, "description": "When to stop the code, 15000 if omitted. Pages stay open, `state` is lost." },
                    }),
                    &[],
                ),
                effect: Effect::Acts,
            },
            Info {
                name: "browser_reset",
                about: "Stop your browser code and forget its `state` and handles. Pages stay open. Look at them before you repeat an action that was interrupted.",
                schema: schema(json!({}), &[]),
                effect: Effect::Acts,
            },
            Info {
                name: "browser_wait_user",
                about: "Wait until the user has done what human.requestAction or human.requestElement asked for in browser_run. If time runs out first, the request is still pending: wait again or cancel it.",
                schema: schema(
                    json!({
                        "requestId": { "type": "string", "description": "The id of the request." },
                        "timeoutMs": { "type": "integer", "minimum": 1, "maximum": 600_000, "description": "120000 if omitted." },
                    }),
                    &["requestId"],
                ),
                effect: Effect::Reads,
            },
        ]
    }

    fn call<'a>(
        &'a self,
        caller: SessionId,
        name: &'a str,
        arguments: Map<String, Value>,
    ) -> harness::Later<'a, Result<Answer>> {
        Box::pin(async move {
            match name {
                "browser_run" => self.run(caller, read(arguments)?).await,
                "browser_reset" => {
                    let Nothing {} = read(arguments)?;
                    self.0.reset(caller).await?;
                    Ok(json!({ "reset": true }).into())
                }
                "browser_wait_user" => self.wait(caller, read(arguments)?).await,
                _ => Err(Error::not_found("There is no such tool.")),
            }
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Run {
    code: Option<String>,
    timeout_ms: Option<u64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Nothing {}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Wait {
    request_id: String,
    timeout_ms: Option<u64>,
}

fn within(given: Option<u64>, usual: u64, least: u64, most: u64) -> Result<Duration> {
    super::arguments::within("timeoutMs", given, usual, least, most).map(Duration::from_millis)
}

impl BrowserTools {
    async fn run(&self, caller: SessionId, Run { code, timeout_ms }: Run) -> Result<Answer> {
        let time = within(timeout_ms, 15_000, 250, 60_000)?;
        let Some(code) = code else { return Ok(json!({ "guide": GUIDE }).into()) };
        // As JavaScript counts, like the host.
        if base::utf16_len(&code) > 65_536 {
            return Err(wrong("`code` must have at most 65536 characters."));
        }
        let outcome = self.0.run(caller, &code, time).await?;
        Ok(told(outcome))
    }

    async fn wait(
        &self,
        caller: SessionId,
        Wait { request_id, timeout_ms }: Wait,
    ) -> Result<Answer> {
        let limit = within(timeout_ms, 120_000, 1, 600_000)?;
        let Asked { request, picture } = self.0.wait(caller, &request_id, limit).await?;
        let next = match request.status {
            Status::Completed => {
                "Run new code. Get the page with browser.page(tabId), or what was picked with human.locator(requestId)."
            }
            Status::Pending => {
                "Nobody has answered yet. Wait again, or cancel it with human.cancel(requestId)."
            }
            Status::Cancelled | Status::Expired => {
                "The user did not do it. Do not ask for the same again by yourself."
            }
        };
        let data = json!({ "request": request, "next": next });
        Ok(Answer { data, pictures: picture.into_iter().map(shown).collect() })
    }
}

fn shown(picture: browser::Picture) -> mcp::Picture {
    mcp::Picture { mime: picture.mime, bytes: picture.bytes }
}

fn told(outcome: Outcome) -> Answer {
    let Outcome { place, watched, sandbox, value, logs, pictures, requests, failure } = outcome;
    let sizes: Vec<_> =
        pictures.iter().map(|picture| json!([picture.width, picture.height])).collect();
    let some = |list: Vec<Value>| if list.is_empty() { Value::Null } else { list.into() };
    let data = json!({
        "browser": place,
        "watched": (place == Place::Background).then_some(watched),
        "sandboxId": sandbox,
        "value": value,
        "logs": some(logs.into_iter().map(Value::from).collect()),
        "requests": some(requests.into_iter().map(|request| json!(request)).collect()),
        "imageSizes": some(sizes),
        "error": failure.map(|failure| json!({ "message": failure.message, "outcomeUnknown": failure.unsure })),
    });
    Answer { data, pictures: pictures.into_iter().map(shown).collect() }
}
