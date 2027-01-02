//! One `pi --mode rpc` process and its JSON lines.

use base::{Context, Error, Kind, Life, Result, hex_token};
use bytes::Bytes;
use harness::{Mcp, Selection};
use proc::{Child, Environment, Lines, Spec, StderrTail, write_json_line};
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use std::{borrow::Cow, path::PathBuf, sync::Arc, time::Duration};
use tokio::{
    process::{ChildStderr, ChildStdin, ChildStdout},
    sync::{Mutex, mpsc},
    time::{sleep, timeout},
};
use tokio_util::sync::{CancellationToken, DropGuard};

/// A run's closing event repeats every message in it, images included.
const LINE_LIMIT: usize = 256 * 1024 * 1024;
/// Connecting the engine's tools may take 20 s of this.
const START_LIMIT: Duration = Duration::from_secs(45);
/// What is still queued for Pi may take this long to reach it.
const WRITE_LIMIT: Duration = Duration::from_secs(1);
const STOP_LIMIT: Duration = Duration::from_secs(5);
const KILL_LIMIT: Duration = Duration::from_secs(1);
/// From its first answer on, Pi brings its model lists up to date. It gives up
/// after 15 s.
const REFRESH_LIMIT: Duration = Duration::from_secs(16);

/// Dropping it closes Pi's input, which makes Pi leave by itself, and only ends
/// one that does not. Pi guards its files with locks and ending it leaves them
/// behind: the next Pi then waits 30 s. [`Life::close`] waits for all of this.
pub struct Process {
    lines: Arc<Mutex<Lines<ChildStdout>>>,
    input: mpsc::UnboundedSender<Value>,
    errors: StderrTail,
    last_id: u64,
    gone: CancellationToken,
    _released: DropGuard,
}

/// A line from Pi, still to be decoded.
#[derive(Deserialize)]
pub struct Head<'a> {
    #[serde(borrow)]
    pub r#type: Cow<'a, str>,
    #[serde(borrow)]
    id: Option<Cow<'a, str>>,
    #[serde(default)]
    success: bool,
    #[serde(borrow)]
    data: Option<&'a RawValue>,
    error: Option<String>,
}

pub enum Incoming {
    /// The answer to a request; the error is Pi's own refusal.
    Reply(u64, Result<Value, String>),
    Event(String, Bytes),
}

impl Process {
    pub fn start(spec: &Spec, life: &Life) -> Result<Self> {
        if life.ended() {
            return Err(Error::unavailable("Elevenex is closing.").code("closing"));
        }
        let mut child = spec.spawn()?;
        let missing = || Error::internal("Pi started without its pipes.");
        let stdout = child.stdout.take().ok_or_else(missing)?;
        let stderr = child.stderr.take().ok_or_else(missing)?;
        let stdin = child.stdin.take().ok_or_else(missing)?;
        let errors = StderrTail::default();
        let lines = Arc::new(Mutex::new(Lines::new(stdout, LINE_LIMIT)));
        let (input, queued) = mpsc::unbounded_channel::<Value>();
        let (released, gone) = (CancellationToken::new(), CancellationToken::new());
        let keeper = Keeper {
            child,
            lines: lines.clone(),
            released: released.clone(),
            life: life.clone(),
            _gone: gone.clone().drop_guard(),
        };
        life.spawn_graceful(keeper.run(stdin, queued, stderr, errors.clone()));
        let _released = released.drop_guard();
        Ok(Self { lines, input, errors, last_id: 0, gone, _released })
    }

    /// Queue a message. If Pi is gone the end of its output says so.
    pub fn send(&self, message: Value) {
        let _ = self.input.send(message);
    }
    pub fn request(&mut self, mut command: Value) -> u64 {
        self.last_id += 1;
        command["id"] = self.last_id.to_string().into();
        self.send(command);
        self.last_id
    }

    /// The next message, or `None` when Pi has ended. Cancel-safe.
    pub async fn next(&mut self) -> Result<Option<Incoming>> {
        loop {
            let Some(line) = self.lines.lock().await.next().await? else { return Ok(None) };
            let Ok(head) = serde_json::from_slice::<Head>(&line) else {
                // Something else in the process printed to the same pipe.
                tracing::debug!("Pi wrote a line that is not a message");
                continue;
            };
            if head.r#type != "response" {
                let kind = head.r#type.into_owned();
                return Ok(Some(Incoming::Event(kind, line)));
            }
            let Some(id) = head.id.and_then(|id| id.parse().ok()) else { continue };
            let outcome = if head.success {
                let data = head.data.map_or("null", RawValue::get);
                Ok(serde_json::from_str(data).unwrap_or_default())
            } else {
                Err(head.error.unwrap_or_else(|| "Pi refused the request.".into()))
            };
            return Ok(Some(Incoming::Reply(id, outcome)));
        }
    }

    /// Send one request and wait for its answer, ignoring everything else.
    /// Only for processes nobody converses with.
    pub async fn ask(&mut self, command: Value) -> Result<Value> {
        let id = self.request(command);
        loop {
            match self.next().await? {
                Some(Incoming::Reply(reply, outcome)) if reply == id => {
                    return outcome.map_err(refusal);
                }
                Some(_) => {}
                None => return Err(self.died().await),
            }
        }
    }

    /// Why it ended, once its output has.
    pub async fn died(&mut self) -> Error {
        let _ = timeout(Duration::from_secs(2), self.gone.cancelled()).await;
        let text = self.errors.text();
        let line = text.lines().rev().map(str::trim).find(|line| {
            // Pi closes an error with advice for a terminal.
            !line.is_empty() && !line.starts_with("Hint:") && !line.starts_with("at ")
        });
        let line = line.map(|line| line.trim_start_matches("Error:").trim());
        let message = match line {
            Some(line) => format!("Pi stopped: {}", base::clip(line, 400).text),
            None => "Pi stopped unexpectedly.".to_owned(),
        };
        Error::unavailable(message).code("agent-exited")
    }

    /// Drop it and wait until it has left.
    pub async fn stop(self) {
        let gone = self.gone.clone();
        drop(self);
        gone.cancelled().await;
    }

    /// End one that has answered, once it has finished what it does by itself
    /// after that. Even leaving on its own in the middle would leave a lock.
    pub async fn finish(mut self) {
        let rest = async { while let Ok(Some(_)) = self.next().await {} };
        let _ = timeout(REFRESH_LIMIT, rest).await;
        self.stop().await;
    }
}

/// Owns the running program, so that it ends in order whatever becomes of
/// whoever talks to it.
struct Keeper {
    child: Child,
    lines: Arc<Mutex<Lines<ChildStdout>>>,
    /// Nobody talks to it any more.
    released: CancellationToken,
    life: Life,
    _gone: DropGuard,
}

impl Keeper {
    async fn run(
        mut self,
        mut stdin: ChildStdin,
        mut queued: mpsc::UnboundedReceiver<Value>,
        stderr: ChildStderr,
        errors: StderrTail,
    ) {
        let mut reader = self.life.spawn_graceful(errors.drain(stderr));
        // Apart from reading, so that a full pipe never stops that.
        let write = async move {
            while let Some(line) = queued.recv().await {
                if write_json_line(&mut stdin, &line).await.is_err() {
                    break;
                }
            }
        };
        let late = async {
            self.released.cancelled().await;
            sleep(WRITE_LIMIT).await;
        };
        tokio::select! {
            () = write => {}
            () = late => {}
            () = self.life.until_end() => {}
            _ = self.child.wait() => {}
        }
        // Its input is closed now, which makes it save and leave.
        let drain = async {
            self.released.cancelled().await;
            // A full pipe would keep it from leaving.
            while let Ok(Some(_)) = self.lines.lock().await.next().await {}
            std::future::pending::<()>().await;
        };
        tokio::select! {
            _ = timeout(STOP_LIMIT, self.child.wait()) => {}
            () = drain => {}
        }
        // Ends what it left running as well.
        if let Err(error) = self.child.stop(KILL_LIMIT).await {
            tracing::debug!(?error, "Pi could not be observed leaving");
        }
        // Its last words may still be on their way.
        if timeout(KILL_LIMIT, &mut reader).await.is_err() {
            reader.abort();
        }
    }
}

/// Pi's own words when it declines a command.
pub fn refusal(text: String) -> Error {
    let credentials = ["No API key", "Authentication failed", "No model selected", "/login"];
    if credentials.iter().any(|known| text.contains(known)) {
        return Error::unavailable(text).code("signed-out");
    }
    Error::invalid(text).code("agent-refused")
}

/// Which conversation to open.
#[derive(Clone)]
pub struct Session {
    pub id: String,
    /// Known once Pi has opened it. Exists once Pi has replied in it.
    pub file: Option<PathBuf>,
}

/// Everything needed to start Pi for a conversation, and to start it again.
pub struct Setup {
    pub program: PathBuf,
    pub environment: Arc<Environment>,
    pub cwd: PathBuf,
    pub mcp: Option<Mcp>,
    pub instructions: Option<String>,
    pub life: Life,
}

/// What Pi says about itself once it is ready.
pub struct Ready {
    pub file: Option<PathBuf>,
    pub model: Option<String>,
    pub effort: Option<String>,
    /// The engine's tools could not be connected, and why.
    pub without_tools: Option<String>,
}

impl Setup {
    /// Start Pi and wait until it can take a prompt.
    ///
    /// Model and effort are start-up arguments because Pi's commands for them
    /// also change the person's own defaults for every later session.
    pub async fn open(&self, session: &Session, selection: &Selection) -> Result<(Process, Ready)> {
        let folder = PrivateFolder::new()?;
        let extension = folder.write("elevenex.mjs", include_str!("extension.js"))?;
        let mut spec = Spec::new(&self.program, &self.cwd, self.environment.clone())
            .args(["--mode", "rpc", "--extension"])
            .arg(extension);
        spec = match &session.file {
            // Given a path that does not exist, Pi would quietly start afresh.
            Some(file) if tokio::fs::try_exists(file).await.unwrap_or(false) => {
                spec.arg("--session").arg(file)
            }
            _ => spec.args(["--session-id", &session.id]),
        };
        if let Some(instructions) = &self.instructions {
            // Read as a file because it can exceed what a command line holds.
            let file = folder.write("instructions.md", instructions)?;
            spec = spec.arg("--append-system-prompt").arg(file);
        }
        if let Some(model) = &selection.model {
            spec = spec.args(["--model", model]);
        }
        if let Some(effort) = &selection.effort {
            spec = spec.args(["--thinking", effort]);
        }
        if let Some(mcp) = &self.mcp {
            spec = spec.env("ELEVENEX_PI_URL", &mcp.url).env("ELEVENEX_PI_TOKEN", &mcp.token);
        }
        let mut process = Process::start(&spec, &self.life)?;
        let ready = timeout(START_LIMIT, Self::greet(&mut process)).await;
        let ready = ready.map_err(|_| Error::timeout("Pi did not start in time."))??;
        if let (Some(asked), Some(using)) = (&selection.model, &ready.model)
            && asked != using
        {
            let message = format!("Pi cannot use the model {asked}. Choose another one.");
            self.life.spawn(process.finish());
            return Err(Error::invalid(message).code("unknown-model"));
        }
        Ok((process, ready))
    }

    /// Pi answers requests before its extensions are ready, so wait for both.
    async fn greet(process: &mut Process) -> Result<Ready> {
        let request = process.request(json!({ "type": "get_state" }));
        let (mut state, mut tools) = (None, None);
        loop {
            match process.next().await? {
                Some(Incoming::Reply(id, outcome)) if id == request => {
                    state = Some(outcome.map_err(refusal)?);
                }
                Some(Incoming::Event(kind, line)) if kind == "extension_ui_request" => {
                    let event: Value = serde_json::from_slice(&line)?;
                    if event["statusKey"] == "elevenex" {
                        let status = event["statusText"].as_str().unwrap_or_default();
                        tools = Some(status.strip_prefix("error: ").map(str::to_owned));
                    }
                }
                Some(_) => {}
                None => return Err(process.died().await),
            }
            if let (Some(state), Some(tools)) = (&state, &tools) {
                return Ok(Ready {
                    file: state["sessionFile"].as_str().map(PathBuf::from),
                    model: model_id(&state["model"]),
                    effort: state["thinkingLevel"].as_str().map(str::to_owned),
                    without_tools: tools.clone(),
                });
            }
        }
    }
}

/// Models are named by provider and id, which is also what Pi accepts.
pub fn model_id(model: &Value) -> Option<String> {
    Some(format!("{}/{}", model["provider"].as_str()?, model["id"].as_str()?))
}

/// Files only this user can read, removed once Pi has loaded them.
struct PrivateFolder(PathBuf);

impl PrivateFolder {
    fn new() -> Result<Self> {
        let path = std::env::temp_dir().join(format!("elevenex-pi-{}", hex_token(12)));
        // Fails if it exists, so nobody can have prepared it.
        #[cfg(unix)]
        let created = {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new().mode(0o700).create(&path)
        };
        // The user's temporary folder is already private on Windows.
        #[cfg(not(unix))]
        let created = std::fs::create_dir(&path);
        created.context(Kind::Internal, "Pi's extension could not be written.")?;
        Ok(Self(path))
    }
    fn write(&self, name: &str, text: &str) -> Result<PathBuf> {
        let path = self.0.join(name);
        std::fs::write(&path, text)
            .context(Kind::Internal, "Pi's extension could not be written.")?;
        Ok(path)
    }
}
impl Drop for PrivateFolder {
    fn drop(&mut self) {
        if let Err(error) = std::fs::remove_dir_all(&self.0) {
            tracing::warn!(%error, "Pi's temporary extension folder was left behind");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_private_folder_disappears_with_its_files() {
        let folder = PrivateFolder::new().unwrap();
        let file = folder.write("a", "b").unwrap();
        assert!(file.exists());
        drop(folder);
        assert!(!file.exists());
    }
}
