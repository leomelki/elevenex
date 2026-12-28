//! What a person does in a conversation. `SessionChatAction` in the contract.

mod edit;
mod mention;
mod presets;

use crate::{
    chat::Chat,
    project::{Shown, Source},
    state::{PresetDefault, work_id},
    wire::ROW_TEXT,
};
use base::{Error, Millis, Result, SessionId, TaskId, utf16_len};
use base64::{Engine, prelude::BASE64_STANDARD};
use harness::{AskKind, Decision, PromptImage, WorkKind};
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use session::{
    AgentState, By, Draft, Envelope, Mode, Phase, PromptState, SettingsChange, Snapshot,
};
use std::sync::Arc;

pub use edit::PromptEdit;

/// The body of a command.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Command {
    #[serde(flatten)]
    pub action: Action,
    /// A UUID. Sending twice with one id sends once.
    #[serde(default)]
    pub delivery_id: Option<String>,
    /// The colours the person looks at, for pages an agent makes.
    #[serde(default)]
    pub artefact_theme: Option<Theme>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    Light,
    Dark,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum Action {
    Send {
        text: String,
        /// Have a turn of its own instead of joining the running one.
        queue: bool,
        /// Conversations to tell the agent about.
        #[serde(default)]
        session_ids: Vec<SessionId>,
    },
    EditPrompt {
        item_id: String,
        revision: String,
        text: String,
    },
    Stop,
    StopBackground {
        id: String,
    },
    BackgroundAgent {
        id: String,
    },
    /// Take back a message that waits, or dismiss one that was not delivered.
    CancelQueued {
        id: String,
    },
    SteerQueued {
        id: String,
    },
    /// Everything that waits, in the wanted order.
    ReorderQueue {
        ids: Vec<String>,
    },
    ResumeQueue,
    /// Send a message that was not delivered once more. If nobody knows whether
    /// the agent has it, the person has decided to risk a second one.
    SendAgain {
        id: String,
    },
    Permission {
        id: String,
        decision: Verdict,
    },
    Answer {
        id: String,
        answers: FxHashMap<String, Vec<String>>,
        #[serde(default)]
        decline: bool,
    },
    Model {
        model: Option<String>,
    },
    Reasoning {
        effort: Option<String>,
    },
    Fast {
        enabled: bool,
    },
    Plan {
        enabled: bool,
    },
    PermissionMode {
        mode: String,
    },
    Provider {
        provider: String,
        expected_provider: String,
    },
    MarkSeen {
        completion_at: String,
    },
    Preset {
        id: String,
        expected_provider: String,
        #[serde(default)]
        expected_mix: Option<presets::Mix>,
    },
    SavePreset(presets::NewPreset),
    PresetUpdate {
        #[serde(flatten)]
        preset: presets::SavedPreset,
        expected_revision: String,
    },
    PresetReorder {
        ids: Vec<String>,
        expected_revision: String,
    },
    PresetDelete {
        id: String,
        expected_revision: String,
    },
    PresetRestore {
        #[serde(flatten)]
        preset: presets::SavedPreset,
        position: usize,
        default_provider: String,
        default_ids: Vec<String>,
        expected_revision: String,
    },
    PresetDefault {
        id: String,
        expected_provider: String,
        expected_revision: String,
    },
    PresetDefaultRestore {
        provider: String,
        default_ids: Vec<String>,
        expected_revision: String,
    },
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Approved,
    Always,
    Denied,
}

/// `SessionChatCommandReply`.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reply {
    accepted: Accepted,
    /// Where a deleted preset was, to put it back.
    #[serde(skip_serializing_if = "Option::is_none")]
    preset_removal: Option<presets::Removal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    default_change: Option<DefaultChange>,
}
#[derive(Clone, Debug, Serialize)]
struct DefaultChange {
    before: PresetDefault,
    after: PresetDefault,
}
/// A refusal is an error, so a reply says `true`.
#[derive(Clone, Copy, Debug, Default)]
struct Accepted;
impl Serialize for Accepted {
    fn serialize<S: serde::Serializer>(&self, ser: S) -> Result<S::Ok, S::Error> {
        ser.serialize_bool(true)
    }
}

/// `SessionChatDelivery`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    task_id: TaskId,
    session_id: SessionId,
    delivery_id: String,
    pub status: Option<&'static str>,
}

impl Chat {
    pub async fn command(
        &self,
        task: TaskId,
        session: SessionId,
        command: Command,
    ) -> Result<Reply> {
        let sessions = &self.context().sessions;
        let now = sessions.snapshot(session).await?;
        if now.task != task {
            return Err(
                Error::not_found("This conversation is not part of this task.").code("no-session")
            );
        }
        let change = SettingsChange::default();
        let change = match command.action {
            Action::Send { text, queue, session_ids } => {
                let mode = if queue { Mode::Queue } else { Mode::Auto };
                let note = command.artefact_theme.filter(|_| !is_slash_command(&text));
                let draft = self
                    .draft(session, &now, command.delivery_id, text, mode, session_ids, note)
                    .await?;
                self.send(session, draft).await?;
                return Ok(Reply::default());
            }
            Action::EditPrompt { item_id, revision, text } => {
                let note = command.artefact_theme;
                self.edit(task, session, item_id, revision, text, note).await?;
                return Ok(Reply::default());
            }
            Action::Stop => {
                sessions.interrupt(session, By::Person).await?;
                return Ok(Reply::default());
            }
            Action::StopBackground { id } => {
                let work = now.work.iter().find(|work| work_id(work) == id);
                let work = work.ok_or_else(over)?;
                sessions.stop_work(session, &work.id).await?;
                return Ok(Reply::default());
            }
            Action::BackgroundAgent { id } => {
                let is_agent = |kind: &WorkKind| matches!(kind, WorkKind::Agent { agent_id, .. } if **agent_id == *id);
                let work = now.work.iter().find(|work| is_agent(&work.kind)).ok_or_else(over)?;
                sessions.background(session, &work.id).await?;
                return Ok(Reply::default());
            }
            Action::CancelQueued { id } => {
                sessions.discard(session, &id).await?;
                return Ok(Reply::default());
            }
            Action::SteerQueued { id } => {
                sessions.promote(session, &id).await?;
                return Ok(Reply::default());
            }
            Action::ReorderQueue { ids } => {
                let ids = ids.into_iter().map(Arc::from).collect();
                sessions.reorder(session, ids).await?;
                return Ok(Reply::default());
            }
            Action::ResumeQueue => {
                sessions.resume(session).await?;
                return Ok(Reply::default());
            }
            Action::SendAgain { id } => {
                sessions.retry(session, &id, true).await?;
                return Ok(Reply::default());
            }
            Action::Permission { id, decision } => {
                let decision = match decision {
                    Verdict::Approved => Decision::Approve { always: false },
                    Verdict::Always => Decision::Approve { always: true },
                    Verdict::Denied => Decision::Deny { reason: None },
                };
                if decision == (Decision::Approve { always: true }) {
                    let ask = now.asks.iter().find(|ask| *ask.id == *id);
                    let can = |kind: &AskKind| {
                        matches!(kind, AskKind::Permission { can_always: true, .. })
                    };
                    if ask.is_some_and(|ask| !can(&ask.kind)) {
                        return Err(Error::invalid("This approval cannot be remembered."));
                    }
                }
                sessions.decide(session, &id, decision).await?;
                return Ok(Reply::default());
            }
            Action::Answer { id, answers, decline } => {
                let decision = answer(&now, &id, answers, decline)?;
                sessions.decide(session, &id, decision).await?;
                return Ok(Reply::default());
            }
            Action::Model { model } => SettingsChange { model: Some(model), ..change },
            Action::Reasoning { effort } => SettingsChange { effort: Some(effort), ..change },
            Action::Fast { enabled } => SettingsChange { fast: Some(enabled), ..change },
            Action::Plan { enabled } => SettingsChange { plan: Some(enabled), ..change },
            Action::PermissionMode { mode } => {
                SettingsChange { permission_mode: Some(mode), ..change }
            }
            Action::Provider { provider, expected_provider } => {
                expect_harness(&now, &expected_provider)?;
                if *now.harness != *provider {
                    sessions.choose_harness(session, &provider, None).await?;
                }
                return Ok(Reply::default());
            }
            Action::MarkSeen { completion_at } => {
                let at = Millis::parse(&completion_at);
                let at = at.ok_or_else(|| Error::invalid("Invalid completion time."))?;
                sessions.mark_seen(session, at).await?;
                return Ok(Reply::default());
            }
            action => return self.preset(session, &now, action).await,
        };
        sessions.configure(session, change, None).await?;
        Ok(Reply::default())
    }

    /// Put a message together with everything it brings along.
    #[expect(clippy::too_many_arguments, reason = "the parts of one message")]
    async fn draft(
        &self,
        session: SessionId,
        now: &Snapshot,
        id: Option<String>,
        text: String,
        mode: Mode,
        mentioned: Vec<SessionId>,
        theme: Option<Theme>,
    ) -> Result<Draft> {
        if text.trim().is_empty() {
            return Err(Error::invalid("Write a message first."));
        }
        check_length(&text)?;
        if let Some(id) = &id
            && !is_delivery_id(id)
        {
            return Err(Error::invalid("Invalid conversation delivery ID."));
        }
        let can = self.context().harness(&now.harness)?.info().can;
        let images = if can.images { self.uploaded(session, &text).await? } else { vec![] };
        let mentions = self.mentions(session, mentioned).await?;
        Ok(Draft {
            id: id.unwrap_or_else(base::uuid).into(),
            envelope: Envelope {
                text,
                mentions,
                note: theme.map(Theme::note),
                ..Envelope::default()
            },
            images,
            mode,
        })
    }

    /// Pictures among the files that a message names, for the agent to see.
    async fn uploaded(&self, session: SessionId, text: &str) -> Result<Vec<PromptImage>> {
        let shown = Shown::named(text, &[], &self.context().uploads);
        let mut images = Vec::new();
        for path in shown.images() {
            let Source::Path(path) = path else { continue };
            let file = self.context().media.open(session, path).await?;
            if file.content_type.starts_with("image/") {
                let data = BASE64_STANDARD.encode(&file.bytes).into();
                images.push(PromptImage { mime: file.content_type.into(), data });
            }
        }
        Ok(images)
    }

    /// Send, and say how it went if that is known soon. A message that waits
    /// behind others is safe with the engine, so there is nothing to wait for.
    async fn send(&self, session: SessionId, draft: Draft) -> Result<()> {
        let sessions = &self.context().sessions;
        let mut live = sessions.watch(session).await?;
        let receipt = sessions.send(session, draft).await?;
        let outcome = tokio::time::timeout(self.context().limits.delivery, async {
            loop {
                let now = live.snapshot()?;
                match self.progress(&now, &receipt.id).await? {
                    PromptState::Pending => live.changed().await?,
                    state => return Ok::<_, Error>((state, now)),
                }
            }
        });
        let (state, now) = match outcome.await {
            Ok(outcome) => outcome?,
            // It is recorded and will be sent or shown as failed.
            Err(_) => return Ok(()),
        };
        match state {
            PromptState::Failed => {
                let known = now.undelivered.iter().find(|prompt| prompt.prompt.id == receipt.id);
                let reason = known.map(|prompt| prompt.reason.to_string());
                // The sender still has the text and hears of it now. Keeping it
                // here as well would show it twice.
                if let Err(error) = sessions.discard(session, &receipt.id).await {
                    tracing::warn!(%session, ?error, "could not clear a failed message");
                }
                let started = matches!(now.agent, AgentState::Ready);
                let code = if started { "message-refused" } else { "agent-failed" };
                let reason = reason.filter(|reason| !reason.is_empty());
                let reason = reason.unwrap_or_else(|| "The message was not sent.".into());
                Err(Error::conflict(reason).code(code))
            }
            PromptState::Unconfirmed => {
                Err(Error::unavailable("It is not certain whether the agent got the message.")
                    .code("delivery-unconfirmed"))
            }
            _ => Ok(()),
        }
    }

    /// What became of a message. `Queued` only while it waits behind something;
    /// one that is on its way is `Pending`.
    async fn progress(&self, now: &Snapshot, id: &Arc<str>) -> Result<PromptState> {
        if let Some(prompt) = now.undelivered.iter().find(|prompt| prompt.prompt.id == *id) {
            return Ok(prompt.state);
        }
        if now.queue.iter().any(|prompt| prompt.id == *id) {
            let held = now.paused || now.turn.phase != Phase::Idle || !now.asks.is_empty();
            return Ok(if held { PromptState::Queued } else { PromptState::Pending });
        }
        if now.sent.iter().any(|prompt| prompt.id == *id) {
            // The agent may confirm it long before it shows it.
            let receipt = self.context().sessions.receipt(id).await?;
            let state = receipt.map_or(PromptState::Pending, |receipt| receipt.state);
            return Ok(if state.settled() { state } else { PromptState::Pending });
        }
        let receipt = self.context().sessions.receipt(id).await?;
        Ok(match receipt.map(|receipt| receipt.state) {
            // The snapshot is from a moment before.
            Some(PromptState::Queued | PromptState::Pending) | None => PromptState::Pending,
            Some(state) => state,
        })
    }

    /// What became of a message the reader is not sure about.
    pub async fn delivery(
        &self,
        task: TaskId,
        session: SessionId,
        delivery_id: String,
    ) -> Result<Delivery> {
        let sessions = &self.context().sessions;
        let receipt = sessions.receipt(&delivery_id).await?;
        let status = match receipt.filter(|receipt| receipt.session == session) {
            None => None,
            Some(receipt) => Some(match receipt.state {
                PromptState::Queued | PromptState::Pending => {
                    let now = sessions.snapshot(session).await?;
                    match self.progress(&now, &receipt.id).await? {
                        PromptState::Pending => "pending",
                        _ => "accepted",
                    }
                }
                // Withdrawn by a person, so it needs no more care.
                PromptState::Accepted | PromptState::Cancelled => "accepted",
                PromptState::Failed => "failed",
                PromptState::Unconfirmed => "unconfirmed",
            }),
        };
        Ok(Delivery { task_id: task, session_id: session, delivery_id, status })
    }
}

fn answer(
    now: &Snapshot,
    id: &str,
    answers: FxHashMap<String, Vec<String>>,
    decline: bool,
) -> Result<Decision> {
    let Some(ask) = now.asks.iter().find(|ask| *ask.id == *id) else {
        return Err(
            Error::conflict("The agent no longer waits for this answer.").code("decision-gone")
        );
    };
    if decline {
        return Ok(Decision::Decline);
    }
    match &ask.kind {
        AskKind::Questions { questions, .. } => {
            let long = |value: &String| utf16_len(value) > 4000;
            if answers.values().any(|values| values.len() > 30 || values.iter().any(long)) {
                return Err(Error::invalid("This answer is too long."));
            }
            if answers.keys().any(|key| questions.iter().all(|question| question.id != *key)) {
                return Err(Error::invalid("This answer belongs to another question."));
            }
            let given = questions.iter().filter_map(|question| {
                let values = answers.get(&question.id)?.clone();
                Some(harness::Answer { question: question.id.clone(), values })
            });
            Ok(Decision::Answers(given.collect()))
        }
        AskKind::Confirm { .. } | AskKind::Link { .. } if answers.is_empty() => {
            Ok(Decision::Approve { always: false })
        }
        AskKind::Unsupported { .. } => {
            Err(Error::invalid("This request can only be declined.").code("unsupported"))
        }
        _ => Err(Error::invalid("This request does not take answers.")),
    }
}

/// Messages that did not reach the agent and wait to be sent again.
fn expect_harness(now: &Snapshot, expected: &str) -> Result<()> {
    if *now.harness == *expected {
        return Ok(());
    }
    Err(Error::conflict("Another agent was chosen meanwhile. Refresh this conversation.")
        .code("stale-harness"))
}

fn over() -> Error {
    Error::conflict("This background work already finished.").code("work-over")
}

pub(crate) fn check_length(text: &str) -> Result<()> {
    if utf16_len(text) > ROW_TEXT {
        return Err(
            Error::too_large("A message can have at most 64,000 characters.").code("prompt-size")
        );
    }
    Ok(())
}

/// Text after a command is its argument, so nothing may be added to it.
fn is_slash_command(text: &str) -> bool {
    let name = text.trim_start().strip_prefix(['/', '$']).unwrap_or_default();
    let name = name.split(char::is_whitespace).next().unwrap_or_default();
    let plain = |c: char| c.is_ascii_alphanumeric() || "_.:-".contains(c);
    name.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') && name.chars().all(plain)
}

/// A random UUID in the one spelling the contract accepts.
pub fn is_delivery_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    id.len() == 36
        && bytes.iter().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => *byte == b'-',
            14 => *byte == b'4',
            19 => matches!(byte, b'8' | b'9' | b'a' | b'b'),
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

impl Theme {
    fn note(self) -> String {
        let name = if self == Self::Light { "light" } else { "dark" };
        format!("Current Elevenex theme: {name}.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn commands_read_as_the_desktop_writes_them() {
        let read = |value: serde_json::Value| serde_json::from_value::<Command>(value).unwrap();
        let send = read(json!({
            "type": "send", "text": "hi", "queue": false, "sessionIds": [3],
            "deliveryId": "0b0e3f4e-0000-4000-8000-000000000001", "artefactTheme": "dark",
        }));
        assert!(matches!(send.action, Action::Send { queue: false, ref session_ids, .. }
            if session_ids.len() == 1));
        assert_eq!(send.artefact_theme, Some(Theme::Dark));
        for action in [
            json!({"type": "stop"}),
            json!({"type": "edit-prompt", "itemId": "a", "revision": "r", "text": "t"}),
            json!({"type": "permission", "id": "p", "decision": "always"}),
            json!({"type": "answer", "id": "q", "answers": {"a": ["b"]}}),
            json!({"type": "model", "model": null}),
            json!({"type": "permission-mode", "mode": "auto"}),
            json!({"type": "mark-seen", "completionAt": "2026-01-31T09:30:00.120Z"}),
            json!({"type": "preset", "id": "p", "expectedProvider": "claude",
                   "expectedMix": {"model": null, "reasoning": null, "fast": false, "revision": "0"}}),
            json!({"type": "save-preset", "id": "p", "name": "P", "expectedProvider": "claude",
                   "model": null, "reasoning": "high", "fast": true}),
            json!({"type": "preset-update", "id": "p", "name": "P", "provider": "claude",
                   "model": null, "reasoning": null, "fast": false, "expectedRevision": "0"}),
            json!({"type": "preset-restore", "id": "p", "name": "P", "provider": "claude",
                   "model": null, "reasoning": null, "fast": false, "expectedRevision": "0",
                   "position": 0, "defaultProvider": "auto", "defaultIds": []}),
            json!({"type": "preset-default-restore", "provider": "auto", "defaultIds": ["p"],
                   "expectedRevision": "0"}),
        ] {
            read(action);
        }
        assert!(serde_json::from_value::<Command>(json!({"type": "send", "text": 1})).is_err());
        assert!(serde_json::from_value::<Command>(json!({"type": "shell"})).is_err());
    }

    #[test]
    fn a_command_keeps_its_arguments_to_itself() {
        for command in ["/compact", " /review now", "$skill x"] {
            assert!(is_slash_command(command), "{command}");
        }
        for text in ["fix /a", "/ hi", "", "/usr/bin/x is", "$"] {
            assert!(!is_slash_command(text), "{text}");
        }
    }

    #[test]
    fn delivery_ids_are_random_uuids() {
        assert!(is_delivery_id(&base::uuid()));
        for bad in
            ["", "0B0E3F4E-0000-4000-8000-000000000001", "0b0e3f4e-0000-1000-8000-000000000001"]
        {
            assert!(!is_delivery_id(bad), "{bad}");
        }
    }
}
