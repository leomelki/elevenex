//! Waiting for other conversations, and saying what became of them.

use super::{
    Me, Seconds,
    person::Authority,
    seconds,
    shape::{self, yes},
};
use crate::{
    args::args,
    tool::{Effect, Tool},
};
use base::{Result, SessionId, clip};
use harness::{Body, Phase};
use serde_json::{Value, json};
use session::{Happened, Happening, Outcome, Wait, Waited};
use std::time::Duration;

pub fn tools() -> Vec<Tool> {
    vec![Tool::new(
        "await_session_event",
        Effect::Reads,
        "Wait until one of these conversations finishes, needs a decision or stops, and return its reply. Only when you cannot go on without it: results of your own delegates arrive by themselves. Leave out those you have handled when you wait again.",
        wait,
    )]
}

args! { Await {
    session_ids: Vec<SessionId> = "1 to 16.",
    wait_seconds: Option<Seconds> = "300 if omitted. 0 only looks.",
    cursor: Option<String> = "From the last wait for the same conversations, to hear only what is new.",
} }

async fn wait(me: Me, args: Await) -> Result<Value> {
    me.outcome(args.session_ids, args.cursor, seconds(args.wait_seconds, 300)).await
}

impl Me {
    /// What happens first in these conversations, or `timeout`.
    pub(super) async fn outcome(
        &self,
        sessions: Vec<SessionId>,
        after: Option<String>,
        limit: Duration,
    ) -> Result<Value> {
        let wait = Wait { sessions, after, limit };
        let Waited { happened, cursor } =
            Box::pin(self.engine.sessions.wait(Some(self.id), wait)).await?;
        let mut told = Vec::new();
        for happened in &happened {
            told.push(self.tell(happened).await);
        }
        let mut told = told.into_iter();
        let mut shown = told.next().unwrap_or_else(|| {
            json!({ "status": "timeout", "event": "timeout",
                    "next": "Nothing happened yet. Go on with other work, or wait again." })
        });
        // More than one is rare. All are here, because none is told twice.
        let also: Vec<Value> = told.collect();
        shown["also"] = json!(Some(also).filter(|also| !also.is_empty()));
        shown["cursor"] = cursor.into();
        Ok(shown)
    }

    /// Cannot fail: what was reported is not reported again.
    async fn tell(&self, Happened { session, what }: &Happened) -> Value {
        let named =
            |status: &str| json!({ "sessionId": session, "status": status, "event": status });
        // Only what the caller started is its to direct.
        let row = self.engine.sessions.row(*session).await;
        let mine = row.is_ok_and(|row| self.delegated(&row));
        match what {
            Happening::Settled { outcome, assignment, reply, item, cut } => {
                let mut shown = named(match outcome {
                    Outcome::Done => "completed",
                    Outcome::Failed => "failed",
                    Outcome::Cancelled => "cancelled",
                    Outcome::Decision => "waiting",
                });
                shown["assignmentId"] = json!(assignment);
                shown["reply"] = match reply {
                    Some(text) => json!({ "id": item.as_deref().unwrap_or("reply"), "text": text,
                                          "truncated": yes(*cut) }),
                    // Nobody kept it for us: this was not our assignment.
                    None if *outcome == Outcome::Done => self
                        .last_reply(*session)
                        .await
                        .unwrap_or_else(|error| json!({ "problem": error.message() })),
                    None => Value::Null,
                };
                shown
            }
            Happening::Decision(ask) => {
                let mut shown = named("waiting");
                shown["decision"] = shape::decision(ask);
                shown["next"] = if mine && Authority::may_answer(ask) {
                    "Answer with answer_session if you know, otherwise ask the user.".into()
                } else {
                    "The user has to decide this in that conversation.".into()
                };
                shown
            }
            Happening::Paused => {
                let mut shown = named("paused");
                shown["next"] = if mine {
                    "Its queue was stopped. update_session with resumeQueue continues it.".into()
                } else {
                    "Its queue was stopped, and the user has to continue it.".into()
                };
                shown
            }
            Happening::Gone => named("gone"),
        }
    }

    async fn last_reply(&self, session: SessionId) -> Result<Value> {
        const LENGTH: usize = 8_000;
        let said = self.engine.chat.transcript(session).await?;
        let last = said.range(0..said.len()).rev().take_while(|item| !item.starts_turn()).find_map(
            |item| match &item.body {
                Body::Assistant { text, phase, .. }
                    if *phase != Some(Phase::Commentary) && !text.trim().is_empty() =>
                {
                    Some((item.id.clone(), text.clone()))
                }
                _ => None,
            },
        );
        Ok(last.map_or(Value::Null, |(id, text)| {
            let shown = clip(&text, LENGTH);
            json!({ "id": &*id, "text": shown.text, "truncated": yes(shown.cut) })
        }))
    }
}
