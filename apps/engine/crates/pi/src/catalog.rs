//! What Pi offers before any conversation exists: models, commands and
//! one-off answers. Each comes from a short process that saves nothing.

use base::{Error, Life, Result};
use harness::{Catalog, Command, Model, OneShot};
use proc::{Environment, Spec};
use serde_json::{Value, json};
use std::{path::Path, sync::Arc, time::Duration};
use tokio::{
    sync::{OwnedSemaphorePermit, oneshot},
    time::timeout,
};

use crate::{
    process::{Incoming, Process, model_id, refusal},
    project::{Told, failure},
};

const PROBE_LIMIT: Duration = Duration::from_secs(30);
const LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

pub struct Probe {
    pub environment: Arc<Environment>,
    pub program: std::path::PathBuf,
    pub life: Life,
}

impl Probe {
    fn spec(&self, cwd: &Path) -> Spec {
        // Extensions stay on: they can add providers, models and commands.
        Spec::new(&self.program, cwd, self.environment.clone()).args([
            "--mode",
            "rpc",
            "--no-session",
        ])
    }

    /// Started `--offline`, Pi does nothing by itself after it has answered, so it
    /// can end right then.
    async fn within<T>(
        limit: Duration,
        mut process: Process,
        work: impl AsyncFnOnce(&mut Process) -> Result<T>,
    ) -> Result<T> {
        let result = timeout(limit, work(&mut process)).await;
        process.stop().await;
        result.unwrap_or_else(|_| Err(late()))
    }

    /// Pi answers with the lists it has on disk and then fetches newer ones, also
    /// from the person's own servers. Offline they would never change, so one Pi at
    /// a time, the one with `refresh`, stays for that after it has answered.
    pub async fn catalog(&self, refresh: Option<OwnedSemaphorePermit>) -> Result<Catalog> {
        let spec = self.spec(&std::env::temp_dir());
        let Some(refresh) = refresh else {
            let process = Process::start(&spec.arg("--offline"), &self.life)?;
            return Self::within(PROBE_LIMIT, process, list).await;
        };
        let mut process = Process::start(&spec, &self.life)?;
        let (answer, answered) = oneshot::channel();
        // On its own, because whoever asked may not wait for the answer.
        self.life.spawn(async move {
            let listed = timeout(PROBE_LIMIT, list(&mut process)).await;
            let listed = listed.unwrap_or_else(|_| Err(late()));
            let ready = listed.is_ok();
            let _ = answer.send(listed);
            if ready {
                process.finish().await;
            } else {
                process.stop().await;
            }
            drop(refresh);
        });
        answered.await.unwrap_or_else(|_| Err(Error::unavailable("Elevenex is closing.")))
    }

    pub async fn commands(&self, cwd: &Path) -> Result<Vec<Command>> {
        let process = Process::start(&self.spec(cwd).arg("--offline"), &self.life)?;
        let reply = Self::within(PROBE_LIMIT, process, async |pi| {
            pi.ask(json!({ "type": "get_commands" })).await
        });
        let reply = reply.await?;
        let mut commands = vec![Command {
            name: "compact".into(),
            description: "Summarize the conversation to free up context".into(),
            argument_hint: Some("[what to focus on]".into()),
            kind: "builtin",
        }];
        commands.extend(reply["commands"].as_array().into_iter().flatten().filter_map(command));
        Ok(commands)
    }

    pub async fn complete(&self, request: OneShot, model: Option<String>) -> Result<String> {
        let mut spec = self
            .spec(&request.cwd)
            .args(["--offline", "--no-tools", "--no-skills", "--no-context-files"])
            .arg("--no-prompt-templates")
            .args(["--thinking", "off"])
            .args(["--system-prompt", "Answer the request directly and briefly."]);
        if let Some(model) = &model {
            spec = spec.args(["--model", model]);
        }
        let process = Process::start(&spec, &self.life)?;
        Self::within(request.limit, process, async |pi| {
            let id = pi.request(json!({ "type": "prompt", "message": request.prompt }));
            let mut answer = Err(Error::unavailable("Pi gave no answer."));
            loop {
                match pi.next().await? {
                    Some(Incoming::Reply(reply, Err(text))) if reply == id => {
                        return Err(refusal(text));
                    }
                    Some(Incoming::Event(kind, line)) if kind == "message_end" => {
                        let Told { message } = serde_json::from_slice(&line)?;
                        if message.role == "assistant" {
                            answer = match message.stop_reason.as_deref() {
                                Some("error" | "aborted") => {
                                    Err(Error::unavailable(failure(&message)))
                                }
                                _ => Ok(message.content.text().trim().to_owned()),
                            };
                        }
                    }
                    Some(Incoming::Event(kind, _)) if kind == "agent_settled" => return answer,
                    // An extension asking something here has nobody to ask.
                    Some(Incoming::Event(kind, line)) if kind == "extension_ui_request" => {
                        let event: Value = serde_json::from_slice(&line)?;
                        let id = &event["id"];
                        pi.send(json!({
                            "type": "extension_ui_response", "id": id, "cancelled": true,
                        }));
                    }
                    Some(_) => {}
                    None => return Err(pi.died().await),
                }
            }
        })
        .await
    }
}

fn late() -> Error {
    Error::timeout("Pi did not answer in time.")
}

async fn list(pi: &mut Process) -> Result<Catalog> {
    let models = pi.ask(json!({ "type": "get_available_models" })).await?;
    let state = pi.ask(json!({ "type": "get_state" })).await?;
    let models: Vec<_> =
        models["models"].as_array().into_iter().flatten().filter_map(model).collect();
    // Pi lists only models it has credentials for.
    let unavailable = models.is_empty().then(|| SIGN_IN.to_owned());
    Ok(Catalog {
        default_model: model_id(&state["model"]).filter(|_| !models.is_empty()),
        default_effort: state["thinkingLevel"].as_str().map(str::to_owned),
        models,
        unavailable,
    })
}

pub const SIGN_IN: &str =
    "Pi is not signed in to any provider. Run pi in a terminal and use /login, then refresh.";
pub const INSTALL: &str = "Pi is not installed. Install it and make sure pi is on the PATH.";

fn model(model: &Value) -> Option<Model> {
    let id = model_id(model)?;
    let name = model["name"].as_str().map(str::trim).filter(|name| !name.is_empty());
    Some(Model {
        label: name.unwrap_or(&id).to_owned(),
        efforts: Some(efforts(model)),
        fast: Some(false),
        resolved: None,
        id,
    })
}

/// Pi's own rule: a level is offered unless its mapping is `null`, and the two
/// highest only where the model maps them explicitly.
fn efforts(model: &Value) -> Vec<String> {
    if model["reasoning"] != true {
        return vec![];
    }
    let map = &model["thinkingLevelMap"];
    let offered = |level: &&&str| match map.get(**level) {
        Some(Value::Null) => false,
        Some(Value::String(_)) => true,
        _ => !matches!(**level, "xhigh" | "max"),
    };
    LEVELS.iter().filter(offered).map(|level| (*level).to_owned()).collect()
}

/// A small, quick model from the provider the person already uses.
pub fn small_model(catalog: &Catalog) -> Option<String> {
    let default = catalog.default_model.as_ref()?;
    let provider = default.split_once('/')?.0;
    let mine = |model: &&Model| model.id.split_once('/').is_some_and(|(p, _)| p == provider);
    ["haiku", "mini", "flash", "small", "nano"]
        .iter()
        .find_map(|word| {
            catalog.models.iter().filter(mine).rev().find(|model| model.id.contains(word))
        })
        .map(|model| model.id.clone())
        .or_else(|| Some(default.clone()))
}

fn command(command: &Value) -> Option<Command> {
    let name = command["name"].as_str().filter(|name| !name.is_empty())?;
    // Extensions built into Pi drive its terminal interface only.
    if command["sourceInfo"]["source"] == "inline" {
        return None;
    }
    Some(Command {
        name: name.to_owned(),
        description: command["description"].as_str().unwrap_or_default().to_owned(),
        argument_hint: command["argumentHint"].as_str().map(str::to_owned),
        kind: if name.starts_with("skill:") { "skill" } else { "command" },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offers_the_levels_pi_would() {
        let levels = |model| efforts(&model);
        assert!(levels(json!({ "reasoning": false })).is_empty());
        assert_eq!(levels(json!({ "reasoning": true })), LEVELS[..5]);
        let map = json!({ "minimal": null, "xhigh": "xhigh", "max": null });
        assert_eq!(
            levels(json!({ "reasoning": true, "thinkingLevelMap": map })),
            ["off", "low", "medium", "high", "xhigh"]
        );
    }

    #[test]
    fn the_small_model_stays_with_the_same_provider() {
        let model = |id: &str| Model { id: id.into(), ..Model::default() };
        let mut catalog = Catalog {
            models: ["a/big", "b/mini", "a/mini-1", "a/mini-2"].map(model).into(),
            default_model: Some("a/big".into()),
            ..Catalog::default()
        };
        assert_eq!(small_model(&catalog).as_deref(), Some("a/mini-2"));
        catalog.models.truncate(2);
        assert_eq!(small_model(&catalog).as_deref(), Some("a/big"));
    }
}
