//! One other conversation: how it is, what it is set to, and ending it.

use super::{
    Me, REQUEST, check_request,
    shape::{self, yes},
};
use crate::{
    args::{args, words, wrong},
    tool::{Effect, Tool},
};
use base::{Error, Result, SessionId, digest_hex};
use harness::{Answer, AskKind, Cut, Decision};
use serde_json::{Value, json};
use session::{ArchivedBy, By, Consent, NamedBy, Phase, SettingsChange, Status};

pub fn tools() -> Vec<Tool> {
    vec![
        Tool::new(
            "session_status",
            Effect::Reads,
            "A conversation now: what it is doing, its settings, the decision it waits for, what is queued, and commands running in its background.",
            status,
        ),
        Tool::new(
            "answer_session",
            Effect::Acts,
            "Answer a question that a conversation you started is waiting on, or decline a decision with a reason. Allowing it to do something is the user's to decide.",
            answer,
        ),
        Tool::new(
            "interrupt_session",
            Effect::Ends,
            "Stop a conversation. One you started is cancelled with everything it delegated and has queued. Any other only stops its turn, and needs the user's request. Conversation and files stay.",
            interrupt,
        ),
        Tool::new(
            "update_session",
            Effect::Notes,
            "Rename a conversation, yours if sessionId is omitted. For one you started also: change its model or effort, or continue its stopped queue.",
            update,
        ),
        Tool::new(
            "fork_session",
            Effect::Acts,
            "Copy a conversation, or its beginning, into a new one of the same task. It shares the same files.",
            fork,
        ),
        Tool::new(
            "archive_session",
            Effect::Ends,
            "Put a conversation away, or bring it back with `restore`. History stays. One you did not start needs the user's request.",
            archive,
        ),
    ]
}

fn not_myself(me: &Me, id: SessionId) -> Result<()> {
    if me.id == id {
        return Err(
            Error::invalid("This is your own conversation. Name another one.").code("self-target")
        );
    }
    Ok(())
}

args! { Look { session_id: SessionId = "", } }

async fn status(me: Me, args: Look) -> Result<Value> {
    let sessions = &me.engine.sessions;
    let row = sessions.row(args.session_id).await?;
    let mut shown = shape::session(&row);
    if row.archived_at.is_some() {
        return Ok(shown);
    }
    let now = sessions.snapshot(row.id).await?;
    let background: Vec<Value> = now
        .work
        .iter()
        .filter(|work| work.background)
        .map(|work| {
            json!({
                "workId": &*work.id,
                "title": work.title,
                "canStop": work.can_stop,
                "since": work.started_at.map(shape::when),
            })
        })
        .collect();
    let context = now.context.as_ref();
    let context =
        context.and_then(|used| (used.tokens.saturating_mul(100)).checked_div(used.limit));
    let undelivered: Vec<Value> = now
        .undelivered
        .iter()
        .map(|lost| json!({ "messageId": &*lost.prompt.id, "state": lost.state.as_str(), "reason": &*lost.reason }))
        .collect();
    shown["turnSince"] =
        json!(now.turn.since.filter(|_| now.turn.phase != Phase::Idle).map(shape::when));
    shown["tools"] = json!(Some(now.activity.tools).filter(|tools| *tools > 0));
    shown["permissionMode"] = json!(now.settings.permission_mode);
    shown["planMode"] = json!(yes(now.settings.plan));
    shown["queued"] = json!(Some(now.queue.len()).filter(|queued| *queued > 0));
    shown["queueStopped"] = json!(yes(now.paused && !now.queue.is_empty()));
    shown["undelivered"] = json!(Some(undelivered).filter(|lost| !lost.is_empty()));
    shown["decisions"] = json!(
        Some(now.asks.iter().map(shape::decision).collect::<Vec<_>>())
            .filter(|asks| !asks.is_empty())
    );
    shown["background"] = json!(Some(background).filter(|work| !work.is_empty()));
    shown["contextPercent"] = json!(context);
    shown["lastTurn"] = json!(now.completion.map(|completion| {
        json!({ "ended": completion.kind.as_str(), "at": shape::when(completion.at) })
    }));
    shown["error"] = json!(now.error.as_deref());
    Ok(shown)
}

args! { Reply {
    session_id: SessionId = "",
    decision_id: String = "From session_status or await_session_event.",
    answers: Option<Vec<Vec<String>>> = "For each question in order, the chosen labels or an answer in your own words.",
    decline: Option<String> = "Decline instead, and say why.",
} }

async fn answer(me: Me, args: Reply) -> Result<Value> {
    not_myself(&me, args.session_id)?;
    let sessions = &me.engine.sessions;
    if !me.delegated(&sessions.row(args.session_id).await?) {
        return Err(Error::forbidden("Only the user answers a conversation you did not start.")
            .code("not-your-delegate"));
    }
    let now = sessions.snapshot(args.session_id).await?;
    let gone = || Error::conflict("It no longer waits for this decision.").code("decision-gone");
    let ask = now.asks.iter().find(|ask| *ask.id == *args.decision_id).ok_or_else(gone)?;
    let decision = match (args.answers, args.decline) {
        (None, Some(reason)) => match &ask.kind {
            AskKind::Permission { .. } | AskKind::Plan { .. } => {
                Decision::Deny { reason: Some(reason).filter(|reason| !reason.trim().is_empty()) }
            }
            _ => Decision::Decline,
        },
        (Some(answers), None) => {
            let AskKind::Questions { questions, .. } = &ask.kind else {
                return Err(Error::forbidden(
                    "The user has to allow this in that conversation. You can only decline it.",
                )
                .code("needs-user"));
            };
            if answers.len() != questions.len() || answers.iter().any(Vec::is_empty) {
                return Err(wrong(format!(
                    "`answers` must have one list for each of the {} questions.",
                    questions.len()
                )));
            }
            let answers = questions.iter().zip(answers);
            Decision::Answers(
                answers
                    .map(|(question, values)| Answer { question: question.id.clone(), values })
                    .collect(),
            )
        }
        _ => return Err(wrong("Give either answers or decline.".into())),
    };
    sessions.decide(args.session_id, &args.decision_id, decision).await?;
    Ok(json!({ "sessionId": args.session_id, "answered": true }))
}

args! { Stop {
    session_id: SessionId = "",
    work_id: Option<String> = "Stop only this background command of it.",
    user_requested: bool = "The user asked to stop it.",
} }

async fn interrupt(me: Me, args: Stop) -> Result<Value> {
    let id = args.session_id;
    not_myself(&me, id)?;
    let sessions = me.engine.sessions.clone();
    let mine = me.delegated(&sessions.row(id).await?);
    if !mine {
        me.needs_person(args.user_requested, "Stopping a conversation you did not start").await?;
    }
    if let Some(work) = args.work_id {
        me.carry_out(async move { sessions.stop_work(id, &work).await }).await?;
        return Ok(json!({ "sessionId": id, "stopped": true }));
    }
    let caller = me.id;
    if mine {
        let stopped = me.carry_out(async move { sessions.cancel(caller, id).await }).await?;
        return Ok(json!({ "sessionId": id, "cancelled": stopped }));
    }
    me.carry_out(async move { sessions.interrupt(id, By::Agent(caller)).await }).await?;
    Ok(json!({ "sessionId": id, "interrupted": true }))
}

args! { Update {
    session_id: Option<SessionId> = "",
    name: Option<String> = "",
    model: Option<String> = "",
    effort: Option<String> = "",
    resume_queue: bool = "",
} }

async fn update(me: Me, args: Update) -> Result<Value> {
    let sessions = &me.engine.sessions;
    let id = args.session_id.unwrap_or(me.id);
    let settings = args.model.is_some() || args.effort.is_some();
    if args.name.is_none() && !settings && !args.resume_queue {
        return Err(wrong("Say what to change.".into()));
    }
    let row = sessions.row(id).await?;
    if (settings || args.resume_queue) && !me.delegated(&row) {
        return Err(Error::forbidden(
            "Settings and queue of a conversation you did not start are the user's.",
        )
        .code("not-your-delegate"));
    }
    if (settings || args.resume_queue) && me.authority().await?.planning {
        return Err(Error::conflict("In plan mode you can only rename.").code("plan-mode"));
    }
    if settings {
        let change = SettingsChange {
            model: args.model.map(Some),
            effort: args.effort.map(Some),
            ..SettingsChange::default()
        };
        sessions.configure(id, change, None).await?;
    }
    if args.name.is_some() {
        sessions.rename(id, args.name, NamedBy::Agent).await?;
    }
    if args.resume_queue {
        sessions.resume(id).await?;
    }
    Ok(shape::session(&sessions.row(id).await?))
}

words!(Side { Before = "before", After = "after" });

args! { Copy {
    request_id: String = REQUEST,
    session_id: SessionId = "",
    message_id: Option<String> = "Where to cut, an id from read_session. Everything is copied if omitted.",
    cut: Option<Side> = "before drops that user message and what follows. after keeps that turn, and is meant if omitted.",
    name: Option<String> = "",
} }

async fn fork(me: Me, args: Copy) -> Result<Value> {
    check_request(&args.request_id)?;
    let from = args.session_id;
    let digest = digest_hex([
        "fork".as_bytes(),
        &from.get().to_le_bytes(),
        args.message_id.as_deref().unwrap_or_default().as_bytes(),
        &[u8::from(args.cut == Some(Side::Before))],
        args.name.as_deref().unwrap_or_default().as_bytes(),
    ]);
    let cut = match (args.message_id, args.cut) {
        (None, None) => Cut::End,
        (None, Some(_)) => return Err(wrong("`cut` needs a messageId.".into())),
        (Some(id), Some(Side::Before)) => Cut::Before(id.into()),
        (Some(id), _) => Cut::After(id.into()),
    };
    let caller = me.clone();
    let id = me
        .carry_out(async move {
            let sessions = &caller.engine.sessions;
            let copy = async { Ok(sessions.fork(from, cut, args.name).await?.id) };
            caller.engine.made.run(caller.id, &args.request_id, digest, copy).await
        })
        .await?;
    Ok(shape::session(&me.engine.sessions.row(id).await?))
}

args! { Archive {
    session_id: SessionId = "",
    restore: bool = "Bring an archived one back instead.",
    nested: bool = "Also those nested under it. Otherwise they move to the top level.",
    stop: bool = "Stop what still runs in it.",
    user_requested: bool = "The user asked for it.",
} }

async fn archive(me: Me, args: Archive) -> Result<Value> {
    let id = args.session_id;
    not_myself(&me, id)?;
    let sessions = me.engine.sessions.clone();
    let row = sessions.row(id).await?;
    if args.restore {
        me.carry_out(async move { sessions.restore(id).await }).await?;
        return Ok(shape::session(&me.engine.sessions.row(id).await?));
    }
    if row.status == Status::Archived {
        return Ok(shape::session(&row));
    }
    if !me.delegated(&row) {
        me.needs_person(args.user_requested, "Archiving a conversation you did not start").await?;
    }
    if args.nested && me.row().await?.parent == Some(id) {
        return Err(
            Error::conflict("Your own conversation is nested under this one.").code("self-target")
        );
    }
    let consent = Consent {
        stop: args.stop,
        children: args.nested,
        stop_children: if args.stop { row.children.live } else { vec![] },
    };
    let by = ArchivedBy::Agent(me.id);
    me.carry_out(async move { sessions.archive(id, consent, by).await }).await?;
    Ok(shape::session(&me.engine.sessions.row(id).await?))
}
