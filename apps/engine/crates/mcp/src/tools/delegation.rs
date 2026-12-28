//! Conversations that work for each other: launching and telling them.

use super::{Me, REQUEST, Seconds, check_request, person::never_asks, seconds, shape::yes};
use crate::{
    args::{args, words, wrong},
    tool::{Effect, Tool},
};
use base::{Error, Result, SessionId, TaskId, digest_hex};
use harness::{Catalog, Harness, Selection};
use serde_json::{Value, json};
use session::{Address, Mention, Message, Mode, New, NewChild, PromptState, Receipt, Row};
use std::{sync::Arc, time::Duration};

pub fn tools() -> Vec<Tool> {
    vec![
        Tool::new(
            "list_agent_harnesses",
            Effect::Reads,
            "Coding agents that sessions can use. With `harness`, its models and their reasoning efforts.",
            harnesses,
        ),
        Tool::new(
            "create_session",
            Effect::Acts,
            "Start another conversation in your task and give it work. It shares your files, sees nothing of this conversation, and reports back to you by itself, also after your turn has ended. Use it for another agent or model, or work beside yours. With `standalone`, or in another task, it is independent and reports nothing.",
            create,
        ),
        Tool::new(
            "send_session_message",
            Effect::Acts,
            "Write to another conversation. To one you started it is more work, and its result is reported to you. To any other, also the one that delegated your work, it is information, and nothing comes back unless they write. Your own final reply is delivered without this.",
            send,
        ),
    ]
}

args! { Harnesses {
    harness: Option<String> = "",
    query: Option<String> = "Part of a model's name.",
    refresh: bool = "Ask the agent itself instead of using the last list.",
} }

async fn harnesses(me: Me, args: Harnesses) -> Result<Value> {
    /// Some agents offer hundreds.
    const MODELS: usize = 50;
    let Some(id) = args.harness else {
        let chosen = me.engine.sessions.presets().await?.value.harness;
        let known = me.engine.harnesses.iter().map(|harness| harness.info());
        let harnesses = known.map(|info| {
            let default = yes(chosen.as_deref() == Some(info.id));
            json!({ "id": info.id, "label": info.label, "default": default })
        });
        return Ok(json!({ "harnesses": harnesses.collect::<Vec<_>>() }));
    };
    let catalog = catalog(me.engine.harness(&id)?, args.refresh).await?;
    let wanted = args.query.unwrap_or_default().to_lowercase();
    let has = |name: &str| name.to_lowercase().contains(&wanted);
    let models: Vec<Value> = catalog
        .models
        .iter()
        .filter(|model| has(&model.id) || has(&model.label))
        .map(|model| {
            let label = Some(&model.label).filter(|label| **label != model.id);
            json!({ "id": model.id, "label": label, "efforts": model.efforts })
        })
        .collect();
    Ok(json!({
        "harness": id,
        "defaultModel": catalog.default_model,
        "defaultEffort": catalog.default_effort,
        "models": &models[..models.len().min(MODELS)],
        "notShown": models.len().checked_sub(MODELS).filter(|more| *more > 0),
        "unavailable": catalog.unavailable,
    }))
}

async fn catalog(harness: &Arc<dyn Harness>, refresh: bool) -> Result<Arc<Catalog>> {
    const LIMIT: Duration = Duration::from_secs(30);
    tokio::time::timeout(LIMIT, harness.catalog(refresh)).await.map_err(|_| {
        Error::timeout(format!("{} did not list its models in time.", harness.info().label))
    })?
}

args! { Create {
    request_id: String = REQUEST,
    prompt: Option<String> = "The work, complete in itself: goal, paths, which files are its own, what to check and what to report. Without one, only an empty standalone conversation is made.",
    name: Option<String> = "A short title.",
    harness: Option<String> = "The default if omitted.",
    model: Option<String> = "From list_agent_harnesses.",
    effort: Option<String> = "",
    mention_session_ids: Option<Vec<SessionId>> = "Conversations it should know. It gets what was asked and answered there.",
    standalone: bool = "",
    task_id: Option<TaskId> = "Another task, for a standalone conversation there.",
    user_requested: bool = "The user asked for this harness. Only needed for one that never asks before it acts.",
    wait_seconds: Option<Seconds> = "Wait this long for its result. Not at all if omitted.",
} }

async fn create(me: Me, args: Create) -> Result<Value> {
    check_request(&args.request_id)?;
    let own = me.row().await?.task;
    let task = args.task_id.unwrap_or(own);
    let prompt = args.prompt.filter(|prompt| !prompt.trim().is_empty());
    if let Some(harness) = &args.harness {
        let info = me.engine.harness(harness)?.info();
        let own = me.authority().await?;
        // Nobody gets more done by asking another than they may do themselves.
        if never_asks(info) && !own.unrestricted && !own.asked {
            let what = format!("Starting {}, which never asks before it acts,", info.label);
            me.needs_person(args.user_requested, &what).await?;
        }
    }
    if args.standalone || task != own {
        let has_work = prompt.is_some();
        let new = Standalone {
            request: args.request_id,
            task,
            name: args.name,
            harness: args.harness,
            model: args.model,
            effort: args.effort,
            prompt,
            mentions: args.mention_session_ids.unwrap_or_default(),
        };
        let mut made = me.stand_alone(new).await?;
        if let Some(limit) = args.wait_seconds.filter(|_| has_work) {
            let id = made.0;
            made.1["result"] = me.outcome(vec![id], None, seconds(Some(limit), 0)).await?;
        }
        return Ok(made.1);
    }
    let Some(text) = prompt else {
        return Err(wrong("`prompt` is missing. Say what the conversation should do.".into()));
    };
    let new = NewChild {
        request: args.request_id,
        text,
        name: args.name,
        harness: args.harness,
        model: args.model,
        effort: args.effort,
        mentions: me.mentions(args.mention_session_ids.unwrap_or_default()).await?,
    };
    let handoff = {
        let (sessions, id) = (me.engine.sessions.clone(), me.id);
        me.carry_out(async move { sessions.delegate(id, new).await }).await?
    };
    let child = handoff.assignment.child;
    let row = me.engine.sessions.row(child).await?;
    let mut shown = launched(&row);
    shown["assignmentId"] = handoff.assignment.id.into();
    match args.wait_seconds {
        Some(limit) => {
            shown["result"] = me.outcome(vec![child], None, seconds(Some(limit), 0)).await?;
        }
        None => delivery(&mut shown, &handoff.receipt),
    }
    Ok(shown)
}

fn launched(row: &Row) -> Value {
    json!({
        "sessionId": row.id,
        "taskId": row.task,
        "name": row.name,
        "harness": row.harness,
        "model": row.selection.model,
        "effort": row.selection.effort,
    })
}

struct Standalone {
    request: String,
    task: TaskId,
    name: Option<String>,
    harness: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    prompt: Option<String>,
    mentions: Vec<SessionId>,
}

impl Standalone {
    fn digest(&self) -> String {
        let task = self.task.to_string();
        let texts = [&self.name, &self.harness, &self.model, &self.effort, &self.prompt];
        let mut parts: Vec<&[u8]> = vec![task.as_bytes()];
        parts.extend(texts.map(|text| text.as_deref().unwrap_or_default().as_bytes()));
        digest_hex(parts)
    }
}

impl Me {
    async fn stand_alone(&self, new: Standalone) -> Result<(SessionId, Value)> {
        let mentions = self.mentions(new.mentions.clone()).await?;
        let digest = new.digest();
        let selection = match (&new.model, &new.effort) {
            (None, None) => None,
            (model, effort) => {
                Some(Selection { model: model.clone(), effort: effort.clone(), fast: false })
            }
        };
        let create =
            New { task: new.task, name: new.name, harness: new.harness, selection, parent: None };
        let (me, request) = (self.clone(), new.request);
        self.carry_out(async move {
            let sessions = &me.engine.sessions;
            let make = async { Ok(sessions.create(create).await?.id) };
            let id = me.engine.made.run(me.id, &request, digest, make).await?;
            let mut shown = launched(&sessions.row(id).await?);
            if let Some(text) = new.prompt {
                let message = Message { request, text, mode: Mode::Queue, mentions };
                let receipt = sessions.message(me.id, Address::Session(id), message).await?;
                delivery(&mut shown, &receipt);
            }
            Ok((id, shown))
        })
        .await
    }

    /// What other conversations were about, for one that should know.
    async fn mentions(&self, ids: Vec<SessionId>) -> Result<Vec<Mention>> {
        const MOST: usize = 8;
        if ids.len() > MOST {
            return Err(wrong(format!("Mention at most {MOST} conversations.")));
        }
        let mut mentions = Vec::new();
        for id in ids {
            let row = self.engine.sessions.row(id).await?;
            let said = self.engine.chat.transcript(id).await?;
            mentions.push(Mention {
                session: id,
                title: row.name.unwrap_or_else(|| "Untitled".into()),
                snapshot: super::transcript::gist(&said),
            });
        }
        Ok(mentions)
    }
}

/// How far a message has come. Only what is certain is called accepted.
fn delivery(shown: &mut Value, receipt: &Receipt) {
    shown["status"] = match receipt.state {
        PromptState::Queued => "queued",
        PromptState::Pending => "acceptance_pending",
        PromptState::Accepted => "accepted",
        PromptState::Failed => "failed",
        PromptState::Unconfirmed => "unconfirmed",
        PromptState::Cancelled => "cancelled",
    }
    .into();
    shown["messageId"] = (*receipt.id).into();
    shown["reason"] = json!(receipt.error);
}

words!(How { Auto = "auto", Queue = "queue", Steer = "steer" });

args! { Send {
    request_id: String = REQUEST,
    session_id: Option<SessionId> = "Who gets it. If omitted, the conversation that delegated your work.",
    message: String = "",
    mode: Option<How> = "auto joins a running turn if the agent can take it, otherwise waits for the next. queue always waits for a turn of its own. steer fails if there is no running turn.",
    only_inform: bool = "To one you started: this is no new work, so do not report a result for it.",
    mention_session_ids: Option<Vec<SessionId>> = "",
} }

async fn send(me: Me, args: Send) -> Result<Value> {
    /// Long enough to hear that an agent cannot be started, short enough to
    /// wait for it.
    const HEARD: Duration = Duration::from_secs(4);
    check_request(&args.request_id)?;
    let mode = match args.mode {
        None | Some(How::Auto) => Mode::Auto,
        Some(How::Queue) => Mode::Queue,
        Some(How::Steer) => Mode::Steer,
    };
    let message = Message {
        request: args.request_id,
        text: args.message,
        mode,
        mentions: me.mentions(args.mention_session_ids.unwrap_or_default()).await?,
    };
    let sessions = me.engine.sessions.clone();
    let caller = me.id;
    if let Some(to) = args.session_id
        && !args.only_inform
        && me.delegated(&sessions.row(to).await?)
    {
        let handoff =
            me.carry_out(async move { sessions.assign(caller, to, message).await }).await?;
        let mut shown = json!({ "sessionId": to, "assignmentId": handoff.assignment.id });
        delivery(&mut shown, &handoff.receipt);
        return Ok(shown);
    }
    let to = args.session_id.map_or(Address::Delegator, Address::Session);
    let receipt = {
        let sessions = sessions.clone();
        me.carry_out(async move { sessions.message(caller, to, message).await }).await?
    };
    // Nobody else tells the sender if this one does not arrive.
    let heard = sessions.delivered(receipt.session, &receipt.id, HEARD).await?;
    let mut shown = json!({ "sessionId": receipt.session });
    delivery(&mut shown, heard.as_ref().unwrap_or(&receipt));
    Ok(shown)
}
