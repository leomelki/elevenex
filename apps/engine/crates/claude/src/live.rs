//! One running conversation, seen from outside: what can be asked of it.
//!
//! The process reports everything that happens as a result on its own stream,
//! which `pump` turns into events. The two sides meet in [`State`].

use crate::{
    asks::Pending,
    known::Defaults,
    link::{Link, NotSent, Topic, stopped},
    tasks::Tasks,
};
use base::{Error, Result};
use harness::{Conversation, Decision, Json, Later, Prompt, Selection, SendError, Settings};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::sync::{Notify, oneshot, watch};
use tokio_util::sync::{CancellationToken, DropGuard};

/// A prompt is acknowledged as soon as it is read from the pipe.
const RECEIPT: Duration = Duration::from_secs(30);
const STOPPING: Duration = Duration::from_secs(10);

pub struct Shared {
    pub link: Link,
    pub state: Mutex<State>,
    /// Counts changes to the list of running work.
    pub work: watch::Sender<u64>,
    /// An answer changed what running work is waiting for.
    pub nudge: Notify,
    /// End the process now.
    pub kill: CancellationToken,
    /// It ended, and everything about it has been reported.
    pub ended: CancellationToken,
    /// Settings are changed one at a time, so that the last choice wins.
    changing: tokio::sync::Mutex<()>,
}

pub struct State {
    /// A turn is running.
    pub turn: bool,
    /// Prompts handed over and not yet dealt with.
    pub sent: FxHashMap<Arc<str>, Sent>,
    pub asks: Vec<Pending>,
    pub tasks: Tasks,
    pub selection: Selection,
    /// The mode outside plan mode.
    pub mode: String,
    pub plan: bool,
    /// The API's name for the model in use, once it is known.
    pub model: Option<String>,
    /// Paid by use, so there is no plan to report on.
    pub metered: bool,
    /// We asked it to leave.
    pub closing: bool,
    /// `start` succeeded, so the end is reported as an event.
    pub started: bool,
    /// What it said when it ended.
    pub last_words: String,
}

pub struct Sent {
    pub prompt: Prompt,
    /// Meant to join a turn that was running.
    pub steered: bool,
    pub receipt: Option<oneshot::Sender<Result<(), SendError>>>,
    /// Claude Code took it from its queue.
    pub started: bool,
}

impl State {
    pub fn new(selection: Selection, mode: String) -> Self {
        Self {
            turn: false,
            sent: FxHashMap::default(),
            asks: Vec::new(),
            tasks: Tasks::default(),
            selection,
            mode,
            plan: false,
            model: None,
            metered: false,
            closing: false,
            started: false,
            last_words: String::new(),
        }
    }

    /// The mode Claude Code reports. Returns what is news to us.
    pub fn permission(&mut self, mode: &str) -> Option<Settings> {
        let plan = mode == "plan";
        let mut news = Settings::default();
        if plan != self.plan {
            self.plan = plan;
            news.plan = Some(plan);
        }
        if !plan && mode != self.mode {
            self.mode = mode.to_owned();
            news.permission_mode = Some(self.mode.clone());
        }
        (news != Settings::default()).then_some(news)
    }

    pub fn is_asking(&self, agent: &str) -> bool {
        self.asks.iter().any(|pending| pending.ask.agent_id.as_deref() == Some(agent))
    }
}

impl Shared {
    pub fn new(link: Link, state: State) -> Self {
        Self {
            link,
            state: Mutex::new(state),
            work: watch::Sender::new(0),
            nudge: Notify::new(),
            kill: CancellationToken::new(),
            ended: CancellationToken::new(),
            changing: tokio::sync::Mutex::new(()),
        }
    }

    async fn deliver(&self, prompt: Prompt, steer: bool) -> Result<(), SendError> {
        let (receipt, received) = oneshot::channel();
        let message = UserMessage::new(&prompt, steer);
        let id = prompt.id.clone();
        {
            let mut state = self.state.lock();
            if self.ended.is_cancelled() || state.closing {
                return Err(SendError::Refused(stopped()));
            }
            if steer && !state.turn {
                return Err(SendError::Refused(no_turn()));
            }
            let sent = Sent { prompt, steered: steer, receipt: Some(receipt), started: false };
            state.sent.insert(id.clone(), sent);
        }
        let silent = || {
            SendError::Unknown(
                Error::timeout("Claude Code did not confirm this message.").code("agent-silent"),
            )
        };
        let handed_over = tokio::time::timeout(RECEIPT, self.link.write(&message)).await;
        if let Ok(Err(NotSent)) = handed_over {
            self.state.lock().sent.remove(&id);
            return Err(SendError::Refused(stopped()));
        }
        if handed_over.is_err() {
            return Err(silent());
        }
        match tokio::time::timeout(RECEIPT, received).await {
            Ok(Ok(outcome)) => outcome,
            // It ended between taking the line and saying so.
            Ok(Err(_)) => Err(SendError::Unknown(stopped())),
            Err(_) => Err(silent()),
        }
    }

    async fn interrupt(&self) -> Result<()> {
        {
            // A prompt just handed over is about to be a turn.
            let state = self.state.lock();
            if !state.turn && state.sent.is_empty() {
                return Ok(());
            }
        }
        // Prompts that have not joined the turn yet are withdrawn with it.
        // Otherwise they would start the next one right after "stop".
        let request = json!({ "subtype": "interrupt", "cancel_queued": true });
        let answer = self.link.ask(request).await?;
        #[derive(Default, Deserialize)]
        #[serde(default)]
        struct Receipt {
            still_queued: Vec<String>,
        }
        for id in answer.read::<Receipt>().unwrap_or_default().still_queued {
            if self.state.lock().sent.contains_key(id.as_str()) {
                let request = json!({ "subtype": "cancel_async_message", "message_uuid": id });
                self.link.ask(request).await?;
            }
        }
        Ok(())
    }

    async fn select(&self, wanted: Selection) -> Result<()> {
        let _turn = self.changing.lock().await;
        let current = self.state.lock().selection.clone();
        if wanted.model != current.model {
            let name = match &wanted.model {
                Some(model) => Some(model.clone()),
                // "Default" in Claude Code is its own default, not the one in
                // the person's settings.
                None => self.defaults().await?.model(),
            };
            #[derive(Deserialize)]
            struct Answer {
                model: Option<String>,
            }
            let request = json!({ "subtype": "set_model", "model": name });
            let answer = self.link.ask(request).await?.read::<Answer>();
            let mut state = self.state.lock();
            state.selection.model.clone_from(&wanted.model);
            state.model = answer.and_then(|answer| answer.model);
        }
        if wanted.effort != current.effort || wanted.fast != current.fast {
            let settings = json!({ "effortLevel": wanted.effort, "fastMode": wanted.fast });
            self.link
                .ask(json!({ "subtype": "apply_flag_settings", "settings": settings }))
                .await?;
            let mut state = self.state.lock();
            state.selection.effort.clone_from(&wanted.effort);
            state.selection.fast = wanted.fast;
        }
        // What the model really does with it is reported as an event.
        self.link.ask_for(Topic::Applied, json!({ "subtype": "get_settings" }));
        Ok(())
    }

    pub async fn defaults(&self) -> Result<Defaults> {
        let answer = self.link.ask(json!({ "subtype": "get_settings" })).await?;
        Ok(answer.read().unwrap_or_default())
    }

    async fn set_permission_mode(&self, mode: String) -> Result<()> {
        if mode == "plan" {
            return Err(Error::invalid("Plan mode is a separate setting."));
        }
        let _turn = self.changing.lock().await;
        let earlier = {
            let mut state = self.state.lock();
            let earlier = std::mem::replace(&mut state.mode, mode.clone());
            // Used once the plan is approved or plan mode is left.
            if state.plan || earlier == mode {
                return Ok(());
            }
            earlier
        };
        self.use_mode(&mode).await.inspect_err(|_| {
            let mut state = self.state.lock();
            if state.mode == mode {
                state.mode = earlier;
            }
        })
    }

    pub async fn set_plan(&self, enabled: bool) -> Result<()> {
        let _turn = self.changing.lock().await;
        let mode = {
            let mut state = self.state.lock();
            if std::mem::replace(&mut state.plan, enabled) == enabled {
                return Ok(());
            }
            if enabled { "plan".to_owned() } else { state.mode.clone() }
        };
        self.use_mode(&mode).await.inspect_err(|_| self.state.lock().plan = !enabled)
    }

    async fn use_mode(&self, mode: &str) -> Result<()> {
        let request = json!({ "subtype": "set_permission_mode", "mode": mode });
        self.link.ask(request).await.map(drop)
    }

    async fn decide(&self, id: &str, decision: Decision) -> Result<()> {
        let answer = {
            let mut state = self.state.lock();
            let Some(index) = state.asks.iter().position(|pending| *pending.ask.id == *id) else {
                return Err(Error::conflict("This question was already answered or withdrawn.")
                    .code("ask-settled"));
            };
            let answer = state.asks[index].answer(&decision, &state.mode)?;
            // From here on nobody else can answer it.
            state.asks.remove(index);
            answer
        };
        // An agent that was waiting is running again.
        self.nudge.notify_one();
        let response = json!({ "subtype": "success", "request_id": id });
        let message = Answered { kind: "control_response", response: Success { response, answer } };
        self.link.write(&message).await.map_err(|NotSent| stopped())
    }

    async fn stop_work(&self, id: &str) -> Result<()> {
        let mut changes = self.work.subscribe();
        if !self.state.lock().tasks.is_running(id) {
            return Err(finished());
        }
        self.link.ask(json!({ "subtype": "stop_task", "task_id": id })).await?;
        // The answer only says that the request arrived.
        let gone = changes.wait_for(|_| !self.state.lock().tasks.is_running(id));
        match tokio::time::timeout(STOPPING, gone).await {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(_)) => Err(stopped()),
            Err(_) => Err(Error::timeout("This is still stopping.").code("still-stopping")),
        }
    }

    async fn background(&self, id: &str) -> Result<()> {
        let call = self.state.lock().tasks.movable(id).ok_or_else(finished)?;
        #[derive(Deserialize)]
        struct Answer {
            backgrounded: bool,
        }
        let request = json!({ "subtype": "background_tasks", "tool_use_id": &*call });
        let answer = self.link.ask(request).await?.read::<Answer>();
        if answer.is_some_and(|answer| answer.backgrounded) { Ok(()) } else { Err(finished()) }
    }

    async fn close(&self) {
        let (turn, tasks) = {
            let mut state = self.state.lock();
            state.closing = true;
            (state.turn, state.tasks.background_ids())
        };
        // It would otherwise stay until its background work is done, and then
        // run another turn about it.
        let tidy = async {
            if turn {
                let _ = self.interrupt().await;
            }
            for id in tasks {
                let _ = self.stop_work(&id).await;
            }
            self.link.finish().await;
            self.ended.cancelled().await;
        };
        if tokio::time::timeout(STOPPING, tidy).await.is_err() {
            self.kill.cancel();
            self.ended.cancelled().await;
        }
    }
}

fn no_turn() -> Error {
    Error::conflict("The turn has already ended.").code("no-turn")
}
fn finished() -> Error {
    Error::conflict("This has already finished.").code("work-finished")
}

/// A prompt as Claude Code reads it.
#[derive(Serialize)]
struct UserMessage {
    #[serde(rename = "type")]
    kind: &'static str,
    /// Kept by Claude Code in its receipts and its transcript.
    uuid: Arc<str>,
    session_id: &'static str,
    parent_tool_use_id: Option<()>,
    /// `next` joins a running turn between two steps without stopping it.
    #[serde(skip_serializing_if = "Option::is_none")]
    priority: Option<&'static str>,
    message: Value,
}
impl UserMessage {
    fn new(prompt: &Prompt, steer: bool) -> Self {
        let text = json!({ "type": "text", "text": prompt.text });
        let images = prompt.images.iter().map(|image| {
            let source =
                json!({ "type": "base64", "media_type": &*image.mime, "data": &*image.data });
            json!({ "type": "image", "source": source })
        });
        // An empty text block is an error.
        let text = (!prompt.text.is_empty()).then_some(text);
        let content: Vec<Value> = text.into_iter().chain(images).collect();
        Self {
            kind: "user",
            uuid: prompt.id.clone(),
            session_id: "",
            parent_tool_use_id: None,
            priority: steer.then_some("next"),
            message: json!({ "role": "user", "content": content }),
        }
    }
}

#[derive(Serialize)]
struct Answered {
    #[serde(rename = "type")]
    kind: &'static str,
    response: Success,
}
#[derive(Serialize)]
struct Success {
    #[serde(flatten)]
    response: Value,
    #[serde(rename = "response")]
    answer: Json,
}

/// What `session` holds. Dropping it ends the process.
pub struct Live {
    pub shared: Arc<Shared>,
    pub _kill: DropGuard,
}

impl Conversation for Live {
    fn send(&self, prompt: Prompt) -> Later<'_, Result<(), SendError>> {
        Box::pin(self.shared.deliver(prompt, false))
    }
    fn steer(&self, prompt: Prompt) -> Later<'_, Result<(), SendError>> {
        Box::pin(self.shared.deliver(prompt, true))
    }
    fn interrupt(&self) -> Later<'_, Result<()>> {
        Box::pin(self.shared.interrupt())
    }
    fn select(&self, selection: Selection) -> Later<'_, Result<()>> {
        Box::pin(self.shared.select(selection))
    }
    fn set_permission_mode(&self, mode: String) -> Later<'_, Result<()>> {
        Box::pin(self.shared.set_permission_mode(mode))
    }
    fn set_plan(&self, enabled: bool) -> Later<'_, Result<()>> {
        Box::pin(self.shared.set_plan(enabled))
    }
    fn decide(&self, id: Arc<str>, decision: Decision) -> Later<'_, Result<()>> {
        Box::pin(async move { self.shared.decide(&id, decision).await })
    }
    fn stop_work(&self, id: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async move { self.shared.stop_work(&id).await })
    }
    fn background(&self, id: Arc<str>) -> Later<'_, Result<()>> {
        Box::pin(async move { self.shared.background(&id).await })
    }
    fn close(&self) -> Later<'_, ()> {
        Box::pin(self.shared.close())
    }
}
