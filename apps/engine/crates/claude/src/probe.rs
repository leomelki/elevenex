//! Questions answered without a conversation.

use crate::{
    Inner,
    cli::{Program, check_version, signed_out, start_error},
    known::{Defaults, Greeting},
    locate::Home,
};
use base::{Error, Result};
use harness::{Catalog, Command, Json, OneShot};
use proc::{Lines, StderrTail, run_with_input, write_json_line};
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::process::ChildStdout;

const PATIENCE: Duration = Duration::from_secs(60);

impl Inner {
    pub async fn catalog(self: &Arc<Self>, refresh: bool) -> Result<Arc<Catalog>> {
        if !refresh && let Some(catalog) = self.known.catalog() {
            return Ok(catalog);
        }
        if refresh {
            // A probe under way may still be asking the version before an
            // update.
            self.cli.environments.refresh().await;
            self.catalogs.forget(&());
        }
        let inner = self.clone();
        self.catalogs.run((), || async move { inner.ask_catalog().await }).await
    }

    async fn ask_catalog(&self) -> Result<Arc<Catalog>> {
        match self.models().await {
            Ok(catalog) => Ok(self.known.set_catalog(catalog)),
            // Not remembered: it is likely to be put right soon.
            Err(error) if error.kind() == base::Kind::Unavailable => {
                let unavailable = Some(error.message().to_owned());
                Ok(Arc::new(Catalog { unavailable, ..Catalog::default() }))
            }
            Err(error) => Err(error),
        }
    }

    async fn models(&self) -> Result<Catalog> {
        let program = self.cli.find(None).await?;
        // Not a project, so that no project's settings apply.
        let settings = json!({ "subtype": "get_settings" });
        let folder = std::env::temp_dir();
        let (greeting, settings) = self.greet_once(&program, &folder, Some(settings)).await?;
        if greeting.is_signed_out() {
            return Err(signed_out());
        }
        let models = greeting.models();
        let defaults: Defaults = settings.and_then(|answer| answer.read()).unwrap_or_default();
        let builtin = || models.iter().find(|model| model.id == "default");
        Ok(Catalog {
            default_model: defaults.model().or_else(|| builtin().map(|model| model.id.clone())),
            default_effort: defaults.applied.effort,
            models,
            unavailable: None,
        })
    }

    pub async fn commands(self: &Arc<Self>, cwd: PathBuf) -> Result<Vec<Command>> {
        let environment = self.cli.environments.at(Some(&cwd)).await;
        let config = Home::of(&environment, &cwd)?.folder;
        let (known, folder, place) = (self.known.clone(), cwd.clone(), config.clone());
        let found = crate::blocking(move || Ok(known.commands(&folder, &place))).await?;
        if let Some(commands) = found {
            return Ok(commands.to_vec());
        }
        let (inner, folder) = (self.clone(), cwd.clone());
        let commands = self.commands.run(cwd, || async move {
            let program = inner.cli.find(Some(&folder)).await?;
            let (greeting, _) = inner.greet_once(&program, &folder, None).await?;
            let known = inner.known.clone();
            crate::blocking(move || Ok(known.learn_commands(&folder, &config, greeting))).await
        });
        Ok(commands.await?.to_vec())
    }

    pub async fn complete(&self, request: OneShot) -> Result<String> {
        #[derive(Deserialize)]
        struct Answer {
            is_error: Option<bool>,
            result: Option<String>,
        }
        let program = self.cli.find(Some(&request.cwd)).await?;
        let model = request.model.as_deref().unwrap_or("haiku");
        let spec = program.one_shot(&request.cwd, model);
        let output = run_with_input(&spec, request.prompt.into(), 4 << 20, request.limit).await?;
        let failed = |reason: &str| {
            let reason = base::clip(reason.trim(), 300).text;
            Error::unavailable(format!("Claude Code gave no answer. {reason}")).code("no-answer")
        };
        let answer: Answer =
            serde_json::from_slice(&output.stdout).map_err(|_| failed(&output.stderr))?;
        let text = answer.result.unwrap_or_default();
        if answer.is_error == Some(true) || text.trim().is_empty() {
            return Err(failed(&text));
        }
        Ok(text.trim().to_owned())
    }

    /// Start it in `cwd`, ask what it offers there and `also` one more thing,
    /// and end it.
    async fn greet_once(
        &self,
        program: &Program,
        cwd: &Path,
        also: Option<Value>,
    ) -> Result<(Greeting, Option<Json>)> {
        let ask = async {
            let mut child = program.probe(cwd).spawn()?;
            let (Some(mut stdin), Some(stdout), Some(stderr)) =
                (child.stdin.take(), child.stdout.take(), child.stderr.take())
            else {
                return Err(start_error(""));
            };
            let words = StderrTail::default();
            self.life.spawn(words.drain(stderr));
            let requests = [Some(json!({ "subtype": "initialize" })), also];
            let requests: Vec<Value> = requests.into_iter().flatten().collect();
            for (id, request) in requests.iter().enumerate() {
                let line = crate::link::envelope(&id.to_string(), request);
                write_json_line(&mut stdin, &line).await?;
            }
            let (mut answers, said) = answers(stdout, requests.len()).await?;
            // Its own files must not be cut off half written.
            drop(stdin);
            let _ = child.stop(Duration::from_secs(2)).await;
            let more = if answers.len() > 1 { answers.pop() } else { None };
            let greeting =
                answers.pop().and_then(|answer| answer.read::<Greeting>()).ok_or_else(|| {
                    start_error(if said.is_empty() { words.text() } else { said }.as_str())
                })?;
            check_version(greeting.claude_code_version.as_deref())?;
            Ok((greeting, more))
        };
        tokio::time::timeout(PATIENCE, ask).await.unwrap_or_else(|_| {
            Err(Error::unavailable("Claude Code did not answer in time.").code("agent-silent"))
        })
    }
}

/// The first `count` answers, which come in order, and what it said if it gave
/// up instead.
async fn answers(stdout: ChildStdout, count: usize) -> Result<(Vec<Json>, String)> {
    #[derive(Deserialize)]
    struct Message<'a> {
        #[serde(borrow)]
        response: Option<Answer<'a>>,
        errors: Option<Vec<String>>,
    }
    #[derive(Deserialize)]
    struct Answer<'a> {
        #[serde(borrow)]
        response: Option<&'a RawValue>,
    }
    let mut lines = Lines::new(stdout, 16 << 20);
    let (mut answers, mut said) = (Vec::new(), String::new());
    while answers.len() < count
        && let Some(line) = lines.next().await?
    {
        let Ok(message) = serde_json::from_slice::<Message<'_>>(&line) else { continue };
        if let Some(errors) = message.errors {
            said = errors.join("\n");
        }
        answers.extend(
            message.response.map(|answer| answer.response.map(Json::from_raw).unwrap_or_default()),
        );
    }
    Ok((answers, said))
}
