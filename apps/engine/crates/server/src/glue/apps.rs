//! What task apps need of tasks, and the tools they give conversations.

use super::arguments::{read, within, wrong};
use apps::{Apps, Asking, Display, Launch, Problem, Row, State, What};
use base::{Error, Result, SessionId, TaskId};
use harness::Harness;
use mcp::{Answer, Effect, Info, Picture, ToolSet};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use session::Sessions;
use std::{path::PathBuf, sync::Arc, time::Duration};
use work::Work;

pub struct TasksForApps(pub Work);

impl apps::World for TasksForApps {
    fn checkout(&self, task: TaskId) -> apps::Later<'_, Result<PathBuf>> {
        Box::pin(async move { Ok(self.0.checkout(task).await?.path.clone()) })
    }
}

pub struct AppTools {
    pub apps: Apps,
    pub work: Work,
    pub sessions: Sessions,
    pub harnesses: Vec<Arc<dyn Harness>>,
}

impl ToolSet for AppTools {
    fn list(&self) -> Vec<Info> {
        let schema = |fields: Value, required: &[&str]| json!({ "type": "object", "properties": fields, "required": required, "additionalProperties": false });
        let app = json!({ "type": "string", "description": "The id of the app." });
        let seconds = |otherwise: &str| json!({ "type": "integer", "minimum": 0, "maximum": 600, "description": otherwise });
        let until = json!({ "enum": ["window", "end"], "description": "window: until it shows its first window. end: until it has ended." });
        vec![
            Info {
                name: "start_app",
                about: "Start a program with windows, such as the desktop app you are working on, or an Android device. The user sees and uses it in the task's side panel. It runs in your task's checkout, outside any sandbox, and may wait for the user to allow it. For anything without a window use run_terminal. Put `link` in your reply.",
                schema: schema(
                    json!({
                        "requestId": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Any id. Repeat it with the same arguments if the reply was lost." },
                        "argv": { "type": "array", "items": { "type": "string" }, "description": "The program and its arguments, passed on literally." },
                        "androidDevice": { "type": "string", "description": "An Android virtual device of this machine by name, instead of argv. It starts fresh and forgets everything at the end." },
                        "name": { "type": "string", "maxLength": 100, "description": "How the user sees it called." },
                        "cwd": { "type": "string", "description": "Relative to the checkout." },
                        "display": { "type": "object", "properties": { "width": { "type": "integer" }, "height": { "type": "integer" } }, "required": ["width", "height"], "additionalProperties": false, "description": "On Linux an app gets a private display, 1280 x 800 if omitted. Other systems ignore this." },
                        "waitSeconds": seconds("How long to wait for its first window. 20 if omitted; it starts all the same."),
                    }),
                    &["requestId"],
                ),
                effect: Effect::Acts,
            },
            Info {
                name: "list_apps",
                about: "Apps of your task, the newest first, also those that have ended.",
                schema: schema(json!({}), &[]),
                effect: Effect::Reads,
            },
            Info {
                name: "get_app",
                about: "How an app is doing. With `picture` you see its windows.",
                schema: schema(
                    json!({
                        "app": app,
                        "waitFor": until,
                        "waitSeconds": seconds("30 if omitted. Only with waitFor."),
                        "picture": { "type": "boolean" },
                    }),
                    &["app"],
                ),
                effect: Effect::Reads,
            },
            Info {
                name: "read_app_output",
                about: "What an app printed: the end of it, or with `cursor` only what is new.",
                schema: schema(
                    json!({
                        "app": app,
                        "cursor": { "type": "integer", "minimum": 0, "description": "`next` of an earlier reply. 0 for the start." },
                        "waitSeconds": seconds("Wait so long for something new. Only with cursor."),
                        "maxChars": { "type": "integer", "minimum": 200, "maximum": 48000, "description": "8000 if omitted." },
                    }),
                    &["app"],
                ),
                effect: Effect::Reads,
            },
            Info {
                name: "stop_app",
                about: "Stop an app and everything it started. To start it again, use a new requestId.",
                schema: schema(json!({ "app": app }), &["app"]),
                effect: Effect::Acts,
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
            let task = self.task_of(caller).await?;
            match name {
                "start_app" => self.start(task, caller, read(arguments)?).await,
                "list_apps" => {
                    let Nothing {} = read(arguments)?;
                    let rows = self.apps.list(task).await?;
                    Ok(json!({ "apps": rows.iter().map(shown).collect::<Vec<_>>() }).into())
                }
                "get_app" => self.get(task, read(arguments)?).await,
                "read_app_output" => self.output(task, read(arguments)?).await,
                "stop_app" => {
                    let Stop { app } = read(arguments)?;
                    Ok(shown(&self.apps.stop(task, &app).await?).into())
                }
                _ => Err(Error::not_found("There is no such tool.")),
            }
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Start {
    request_id: String,
    argv: Option<Vec<String>>,
    android_device: Option<String>,
    name: Option<String>,
    cwd: Option<String>,
    display: Option<Display>,
    wait_seconds: Option<u64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Nothing {}
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Until {
    Window,
    End,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Get {
    app: String,
    wait_for: Option<Until>,
    wait_seconds: Option<u64>,
    #[serde(default)]
    picture: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Output {
    app: String,
    cursor: Option<u64>,
    wait_seconds: Option<u64>,
    max_chars: Option<u64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Stop {
    app: String,
}

fn seconds(given: Option<u64>, usual: u64) -> Result<Duration> {
    Ok(Duration::from_secs(within("waitSeconds", given, usual, 0, 600)?))
}

impl AppTools {
    async fn task_of(&self, caller: SessionId) -> Result<TaskId> {
        let row = self.sessions.row(caller).await?;
        if row.archived_at.is_some() {
            return Err(Error::conflict("This conversation is archived."));
        }
        Ok(row.task)
    }

    async fn start(&self, task: TaskId, caller: SessionId, start: Start) -> Result<Answer> {
        let what = match (start.argv, start.android_device) {
            (Some(words), None) => What::Program(words),
            (None, Some(device)) => What::Android(device),
            _ => return Err(wrong("Pass either `argv` or `androidDevice`.")),
        };
        let limit = seconds(start.wait_seconds, 20)?;
        self.work.checkout(task).await?;
        let now = self.sessions.snapshot(caller).await?;
        let harness = self.harnesses.iter().find(|harness| *harness.info().id == *now.harness);
        let launch = Launch {
            name: start.name.unwrap_or_else(|| what.name()),
            what,
            folder: start.cwd,
            display: start.display,
        };
        // Whether it may run programs without a word from the person is the same
        // question as for a terminal.
        let ask = harness.is_none_or(|harness| !mcp::may_run(&now, harness.info()));
        let request = start.request_id;
        let row = self.apps.start(Asking { task, session: caller, request, launch, ask }).await?;
        // The person may take a while. The agent has something to say until then.
        let settled = |row: &Row| row.is_up() || row.state == State::Asking;
        let row = self.apps.wait(task, &row.id, limit, settled).await?;
        self.told(task, &row).await
    }

    async fn get(&self, task: TaskId, get: Get) -> Result<Answer> {
        let row = match get.wait_for {
            None => self.apps.get(task, &get.app).await?,
            Some(until) => {
                let limit = seconds(get.wait_seconds, 30)?;
                let enough = move |row: &Row| matches!(until, Until::Window) && row.is_up();
                self.apps.wait(task, &get.app, limit, enough).await?
            }
        };
        let mut answer = self.told(task, &row).await?;
        if get.picture {
            match self.apps.picture(task, &row.id).await {
                Ok(bytes) => answer.pictures.push(Picture { mime: "image/png".into(), bytes }),
                // The rest of the answer still stands.
                Err(error) => answer.data["noPicture"] = error.message().into(),
            }
        }
        Ok(answer)
    }

    /// The row, and the end of the output if it did not go well.
    async fn told(&self, task: TaskId, row: &Row) -> Result<Answer> {
        let mut data = shown(row);
        let went_wrong =
            row.state == State::Failed || (row.state == State::Exited && row.exit_code != Some(0));
        if went_wrong {
            let output = self.apps.output(task, &row.id, None, 4000).await?;
            if !output.text.trim().is_empty() {
                data["output"] = output.text.into();
            }
        }
        Ok(data.into())
    }

    async fn output(&self, task: TaskId, output: Output) -> Result<Answer> {
        let limit = within("maxChars", output.max_chars, 8000, 200, 48_000)?;
        let wait = seconds(output.wait_seconds, 0)?;
        if let Some(cursor) = output.cursor
            && !wait.is_zero()
        {
            let printed = self.apps.until_printed(task, &output.app, cursor);
            let _ = tokio::time::timeout(wait, printed).await;
        }
        let limit = usize::try_from(limit).unwrap_or(usize::MAX);
        let printed = self.apps.output(task, &output.app, output.cursor, limit).await?;
        let row = self.apps.get(task, &output.app).await?;
        let some = |flag: bool| flag.then_some(true);
        Ok(json!({
            "state": row.state,
            "exitCode": row.exit_code,
            "text": printed.text,
            "next": printed.next,
            "more": some(printed.more),
            "gap": some(printed.gap),
        })
        .into())
    }
}

/// An app for a model: what is missing says the same as nothing.
fn shown(row: &Row) -> Value {
    let next = match (row.state, row.problem) {
        (State::Asking, None) => Some(
            "The user has to allow it first: tell them to open the link. Do not start it again. get_app with waitFor waits for them.",
        ),
        (State::Asking, Some(_)) => Some(
            "Tell the user what is missing. They start it from the link once it is done. Do not start it again.",
        ),
        (State::Running, _) if row.window == Some(false) => {
            Some("It has shown no window yet. read_app_output may say why.")
        }
        _ => None,
    };
    json!({
        "app": row.id,
        "name": row.name,
        "command": row.command,
        "cwd": row.folder,
        "state": row.state,
        "window": row.window,
        "exitCode": row.exit_code,
        "detail": row.detail,
        "problem": row.problem.map(Problem::explained),
        "link": (!row.state.has_ended()).then(|| format!("[Open app](elevenex-app:{})", row.id)),
        "next": next,
    })
}
