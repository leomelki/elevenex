//! Prompts and their receipts.
//!
//! The row is the receipt. It is written before anything happens to the prompt,
//! moves to `pending` before the agent can see it, and is settled by evidence:
//!
//! | State | Meaning |
//! | --- | --- |
//! | `queued` | Ours. The agent has not seen it. |
//! | `pending` | Handed over; no proof yet that the agent has it. |
//! | `accepted` | The agent has it. The text stays until its turn is over: see [`lost`]. |
//! | `failed` | The agent definitely does not. It may be retried under the same id. |
//! | `unconfirmed` | Nobody can tell. Never sent again by us. |
//! | `cancelled` | Withdrawn before the agent saw it. |

use crate::{Envelope, images::Images, ledger};
use base::{Error, Millis, Result, SessionId, digest_hex};
use harness::{Item, PromptImage};
use serde::{Deserialize, Serialize};
use std::{path::PathBuf, sync::Arc};
use store::{Connection, OptionalExtension, Outcome, Row, Transaction, params};

/// The largest prompt, with everything attached. Images are counted apart.
pub const PROMPT_BYTES: usize = 256 << 10;

/// How a prompt relates to work already going on.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// Join the running turn if the agent can take it, otherwise be the next.
    #[default]
    Auto,
    /// Have a turn of its own, after what is queued.
    Queue,
    /// Join the running turn. Refused if there is none.
    Steer,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Origin {
    Person,
    /// Another conversation.
    Agent,
    /// News about delegated work.
    Engine,
}

/// A prompt to send.
#[derive(Clone, Debug)]
pub struct Draft {
    /// A UUID chosen by the caller. Sending twice with one id sends once.
    pub id: Arc<str>,
    pub envelope: Envelope,
    pub images: Vec<PromptImage>,
    pub mode: Mode,
}

impl Draft {
    pub fn text(text: impl Into<String>) -> Self {
        Self {
            id: base::uuid().into(),
            envelope: Envelope::text(text),
            images: vec![],
            mode: Mode::Auto,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PromptState {
    Queued,
    Pending,
    Accepted,
    Failed,
    Unconfirmed,
    Cancelled,
}

impl PromptState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Pending => "pending",
            Self::Accepted => "accepted",
            Self::Failed => "failed",
            Self::Unconfirmed => "unconfirmed",
            Self::Cancelled => "cancelled",
        }
    }
    /// Nothing more will change without someone acting.
    pub fn settled(self) -> bool {
        !matches!(self, Self::Queued | Self::Pending)
    }
    fn read(text: &str) -> Self {
        match text {
            "queued" => Self::Queued,
            "pending" => Self::Pending,
            "accepted" => Self::Accepted,
            "failed" => Self::Failed,
            "cancelled" => Self::Cancelled,
            // The schema admits nothing else. Doubt is the safe reading.
            _ => Self::Unconfirmed,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Receipt {
    pub id: Arc<str>,
    pub session: SessionId,
    pub state: PromptState,
    /// The transcript item it became, once the agent showed it.
    pub item: Option<String>,
    /// Why it failed or is unconfirmed.
    pub error: Option<String>,
}

/// A prompt on its way to the agent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Queued {
    pub id: Arc<str>,
    pub origin: Origin,
    pub from: Option<SessionId>,
    pub at: Millis,
    pub mode: Mode,
    /// Exactly what the agent receives. [`Envelope::decode`] takes it apart.
    pub text: Arc<str>,
    pub images: Arc<[QueuedImage]>,
}

/// Kept in a file until the prompt is settled.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QueuedImage {
    pub mime: Arc<str>,
    pub path: PathBuf,
}

/// A prompt that did not reach the agent, or may not have. Shown until it is
/// retried or discarded, so that its text is never lost.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Undelivered {
    pub prompt: Arc<Queued>,
    /// `Failed` or `Unconfirmed`.
    pub state: PromptState,
    pub reason: Arc<str>,
}

/// What `prompt.body` holds.
#[derive(Serialize, Deserialize)]
struct Body {
    text: String,
    #[serde(default)]
    mode: Mode,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    images: Vec<BodyImage>,
}
#[derive(Clone, Serialize, Deserialize)]
struct BodyImage {
    mime: String,
    file: String,
}

/// A validated prompt with its images on disk, ready to be recorded.
#[derive(Clone)]
pub(crate) struct NewPrompt {
    pub queued: Queued,
    digest: String,
    body: String,
    /// Recorded with it when its result is to be reported back.
    pub assignment: Option<Request>,
    /// A direct chat send may supersede a plan. Goal operations already version their instructions.
    pub direction: bool,
    /// Only asks from the goal composer need a durable Desk answer.
    pub desk: Option<DeskAsk>,
}

#[derive(Clone)]
pub(crate) struct DeskAsk {
    pub text: String,
    pub reply_to: Option<String>,
}

/// A conversation asks for work under an id of its own choosing.
#[derive(Clone)]
pub(crate) struct Request {
    pub caller: SessionId,
    pub id: String,
    /// Of everything asked, so that a repeated id with other inputs is refused.
    pub digest: String,
    pub text: String,
}

impl NewPrompt {
    /// Check a draft and save its images. `text` is its encoded envelope. The
    /// id is good for one message within `scope`.
    pub async fn prepare(
        images: &Images,
        scope: SessionId,
        draft: Draft,
        text: String,
        origin: Origin,
        from: Option<SessionId>,
    ) -> Result<Self> {
        let Draft { id, images: pictures, mode, .. } = draft;
        check_id(&id)?;
        if text.trim().is_empty() && pictures.is_empty() {
            return Err(Error::invalid("Write a message first."));
        }
        if text.len() > PROMPT_BYTES {
            return Err(Error::too_large("This message is too long to send.").code("prompt-size"));
        }
        let pictured = pictures.iter().flat_map(|i| [i.mime.as_bytes(), i.data.as_bytes()]);
        let digest = digest(scope, mode, &text, pictured)?;
        let files = images.save(&id, &digest, pictures).await?;
        let files =
            files.into_iter().map(|(mime, file)| BodyImage { mime: mime.to_string(), file });
        let body = Body { text, mode, images: files.collect() };
        Ok(Self {
            queued: Queued {
                id,
                origin,
                from,
                at: Millis::now(),
                mode,
                images: stored(images, &body.images),
                text: body.text.as_str().into(),
            },
            digest,
            body: serde_json::to_string(&body)?,
            direction: false,
            desk: None,
            assignment: None,
        })
    }

    /// News for a conversation, written by the engine.
    pub fn news(session: SessionId, id: Arc<str>, text: String) -> Result<Self> {
        let mode = Mode::Auto;
        let digest = digest(session, mode, &text, std::iter::empty())?;
        let body = Body { text, mode, images: vec![] };
        Ok(Self {
            queued: Queued {
                id,
                origin: Origin::Engine,
                from: None,
                at: Millis::now(),
                mode,
                images: Arc::new([]),
                text: body.text.as_str().into(),
            },
            digest,
            body: serde_json::to_string(&body)?,
            assignment: None,
            direction: false,
            desk: None,
        })
    }

    /// The receipt of an earlier send with this id. The same id with other
    /// content is a mistake of the caller, not a repeat.
    pub fn earlier(&self, db: &Connection) -> Outcome<Option<Receipt>> {
        let digest: Option<String> = db
            .prepare_cached("SELECT digest FROM prompt WHERE id = ?1")?
            .query_row([&*self.queued.id], |row| row.get(0))
            .optional()?;
        match digest {
            None => Ok(None),
            Some(digest) if digest == self.digest => receipt(db, &self.queued.id),
            Some(_) => {
                Err(Error::conflict("This message id was already used for another message.")
                    .code("prompt-conflict")
                    .into())
            }
        }
    }

    pub fn insert(&self, db: &Transaction<'_>, session: SessionId) -> Outcome<()> {
        let prompt = &self.queued;
        db.prepare_cached(
            "INSERT INTO prompt (id, session_id, position, state, digest, body, origin,
                                 from_session, created_at)
             VALUES (?1, ?2, (SELECT coalesce(max(position), 0) + 1 FROM prompt
                              WHERE session_id = ?2 AND body IS NOT NULL),
                     'queued', ?3, ?4, ?5, ?6, ?7)",
        )?
        .execute(params![
            &*prompt.id,
            session.get(),
            self.digest,
            self.body,
            origin_name(prompt.origin),
            prompt.from.map(SessionId::get),
            prompt.at.0,
        ])?;
        if let Some(request) = &self.assignment {
            ledger::open(db, session, &prompt.id, request)?;
        }
        if let Some(ask) = &self.desk {
            track_reply(db, session, prompt, &ask.text)?;
            // Acknowledgement and the follow-up are one durable change. If
            // queuing fails, the previous answer is still on the Desk.
            if let Some(reply) = &ask.reply_to {
                db.execute(
                    "DELETE FROM lead_reply WHERE session_id=?1 AND prompt=?2 AND state IN ('answered','stopped')",
                    params![session.get(), reply],
                )?;
            }
        }
        Ok(())
    }
}

pub(crate) fn track_reply(
    db: &Transaction<'_>,
    session: SessionId,
    prompt: &Queued,
    text: &str,
) -> Outcome<()> {
    db.prepare_cached(
        "INSERT INTO lead_reply(prompt, lead_id, session_id, asked, created, state)
         SELECT ?1, lead_id, session_id, ?3, ?4, 'waiting' FROM lead_member
         WHERE session_id=?2 AND task_id=lead_id",
    )?
    .execute(params![
        &*prompt.id,
        session.get(),
        base::clip(text, 16000).text,
        prompt.at.0
    ])?;
    Ok(())
}

fn digest<'a>(
    scope: SessionId,
    mode: Mode,
    text: &str,
    images: impl Iterator<Item = &'a [u8]>,
) -> Result<String> {
    let (scope, mode) = (scope.to_string(), serde_json::to_vec(&mode)?);
    let mut parts: Vec<&[u8]> = images.collect();
    parts.extend([scope.as_bytes(), &mode, text.as_bytes()]);
    Ok(digest_hex(parts))
}

fn stored(images: &Images, refs: &[BodyImage]) -> Arc<[QueuedImage]> {
    refs.iter()
        .map(|image| QueuedImage {
            mime: image.mime.as_str().into(),
            path: images.path(&image.file),
        })
        .collect()
}

pub(crate) fn check_id(id: &str) -> Result<()> {
    let hex = |part: &str, len| {
        part.len() == len && part.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    };
    let mut parts = id.split('-');
    let valid = [8, 4, 4, 4, 12].iter().all(|len| parts.next().is_some_and(|part| hex(part, *len)));
    if valid && parts.next().is_none() {
        return Ok(());
    }
    Err(Error::invalid("A message id has to be a lowercase UUID."))
}

/// The same UUID for the same request, so a repeated call finds its prompt.
/// Shaped like version 4, which every agent accepts.
pub(crate) fn derived_id<'a>(parts: impl IntoIterator<Item = &'a str>) -> Arc<str> {
    let hex = digest_hex(parts.into_iter().map(str::as_bytes));
    format!("{}-{}-4{}-8{}-{}", &hex[..8], &hex[8..12], &hex[13..16], &hex[17..20], &hex[20..32])
        .into()
}

fn origin_name(origin: Origin) -> &'static str {
    match origin {
        Origin::Person => "person",
        Origin::Agent => "agent",
        Origin::Engine => "engine",
    }
}

pub(crate) fn receipt(db: &Connection, id: &str) -> Outcome<Option<Receipt>> {
    Ok(db
        .prepare_cached("SELECT session_id, state, item_id, error FROM prompt WHERE id = ?1")?
        .query_row([id], |row| {
            Ok(Receipt {
                id: id.into(),
                session: SessionId::from_row(row.get(0)?),
                state: PromptState::read(&row.get::<_, String>(1)?),
                item: row.get(2)?,
                error: row.get(3)?,
            })
        })
        .optional()?)
}

/// What a conversation still has to do with.
#[derive(Default)]
pub(crate) struct Open {
    pub queue: Vec<Arc<Queued>>,
    pub undelivered: Vec<Undelivered>,
    /// The agent took these, and was gone before their turn was over. Each with its item.
    pub taken: Vec<(Arc<Queued>, Option<String>)>,
}

/// Everything still waiting, undelivered or in doubt, in queue order.
pub(crate) fn load(db: &Connection, images: &Images, session: SessionId) -> Outcome<Open> {
    let mut open = Open::default();
    let mut statement = db.prepare_cached(
        "SELECT id, state, body, origin, from_session, created_at, error, item_id FROM prompt
         WHERE session_id = ?1 AND body IS NOT NULL ORDER BY position",
    )?;
    let mut rows = statement.query([session.get()])?;
    while let Some(row) = rows.next()? {
        let prompt = Arc::new(read(row, images)?);
        match PromptState::read(&row.get::<_, String>(1)?) {
            PromptState::Queued => open.queue.push(prompt),
            PromptState::Accepted => open.taken.push((prompt, row.get(7)?)),
            state => open.undelivered.push(Undelivered {
                prompt,
                state,
                reason: row.get::<_, Option<String>>(6)?.unwrap_or_default().into(),
            }),
        }
    }
    Ok(open)
}

const UNSAVED: &str =
    "The agent stopped before it saved this message. It may have begun to work on it.";
/// Clocks of the agent and the engine, and how long a message may have waited.
const SKEW: i64 = 60_000;

/// Of messages that an agent took, those that its own history does not have: it was cut off
/// before it wrote them down. They would be gone without a word.
pub(crate) fn lost(
    taken: Vec<(Arc<Queued>, Option<String>)>,
    history: &[Arc<Item>],
) -> (Vec<Undelivered>, Vec<Arc<Queued>>) {
    let text = |raw: &str| Envelope::decode(raw).text.trim().to_owned();
    let (lost, saved): (Vec<_>, Vec<_>) = taken.into_iter().partition(|(prompt, item)| {
        let wanted = text(&prompt.text);
        !history.iter().rev().any(|known| match &known.body {
            harness::Body::User(message) => {
                item.as_deref() == Some(&*known.id)
                    || (known.at.0 == 0 || known.at.0 + SKEW >= prompt.at.0)
                        && text(&message.text) == wanted
            }
            _ => false,
        })
    });
    let lost = lost.into_iter().map(|(prompt, _)| Undelivered {
        prompt,
        state: PromptState::Unconfirmed,
        reason: UNSAVED.into(),
    });
    (lost.collect(), saved.into_iter().map(|(prompt, _)| prompt).collect())
}

fn read(row: &Row<'_>, images: &Images) -> Outcome<Queued> {
    let body: Body = serde_json::from_str(&row.get::<_, String>(2)?)?;
    Ok(Queued {
        id: row.get::<_, String>(0)?.into(),
        origin: match row.get::<_, String>(3)?.as_str() {
            "agent" => Origin::Agent,
            "engine" => Origin::Engine,
            _ => Origin::Person,
        },
        from: row.get::<_, Option<i64>>(4)?.map(SessionId::from_row),
        at: Millis(row.get(5)?),
        mode: body.mode,
        images: stored(images, &body.images),
        text: body.text.into(),
    })
}

/// The agent may see it from now on. False if it is no longer ours to send.
pub(crate) fn claim(db: &Transaction<'_>, id: &str) -> Outcome<bool> {
    let sql =
        "UPDATE prompt SET state = 'pending', error = NULL WHERE id = ?1 AND state = 'queued'";
    Ok(db.prepare_cached(sql)?.execute([id])? == 1)
}

/// The agent refused it before taking it. It waits again.
pub(crate) fn unclaim(db: &Transaction<'_>, id: &str) -> Outcome<()> {
    let sql = "UPDATE prompt SET state = 'queued' WHERE id = ?1 AND state = 'pending'";
    db.prepare_cached(sql)?.execute([id])?;
    Ok(())
}

/// Proof that the agent has it. Overrules doubt, never a withdrawal.
pub(crate) fn accept(db: &Transaction<'_>, id: &str, item: Option<&str>) -> Outcome<()> {
    db.prepare_cached(
        "UPDATE prompt SET state = 'accepted', error = NULL,
                item_id = coalesce(?2, item_id), settled_at = coalesce(settled_at, ?3)
         WHERE id = ?1 AND state IN ('pending', 'accepted', 'unconfirmed')",
    )?
    .execute(params![id, item, Millis::now().0])?;
    Ok(())
}

/// `Failed` or `Unconfirmed`. The body stays so that nothing typed is lost.
pub(crate) fn fail(db: &Transaction<'_>, id: &str, state: PromptState, error: &str) -> Outcome<()> {
    db.prepare_cached(
        "UPDATE prompt SET state = ?2, error = ?3, settled_at = ?4
         WHERE id = ?1 AND state IN ('queued', 'pending')",
    )?
    .execute(params![id, state.as_str(), error, Millis::now().0])?;
    Ok(())
}

/// Withdraw a queued prompt, or dismiss an undelivered one, which keeps its
/// state as the receipt.
pub(crate) fn discard(db: &Transaction<'_>, id: &str) -> Outcome<()> {
    db.prepare_cached(
        "UPDATE prompt SET state = CASE state WHEN 'queued' THEN 'cancelled' ELSE state END,
                body = NULL, settled_at = coalesce(settled_at, ?2)
         WHERE id = ?1 AND state IN ('queued', 'failed', 'unconfirmed')",
    )?
    .execute(params![id, Millis::now().0])?;
    Ok(())
}

/// The turns of these are over, so the agent has saved them.
pub(crate) fn kept(db: &Transaction<'_>, session: SessionId) -> Outcome<()> {
    db.prepare_cached(
        "UPDATE prompt SET body = NULL
         WHERE session_id = ?1 AND state = 'accepted' AND body IS NOT NULL",
    )?
    .execute([session.get()])?;
    Ok(())
}

/// The agent took it and has no record of it. Never sent again by us.
pub(crate) fn doubt(db: &Transaction<'_>, id: &str) -> Outcome<()> {
    db.prepare_cached(
        "UPDATE prompt SET state = 'unconfirmed', error = ?2, settled_at = ?3
         WHERE id = ?1 AND state = 'accepted'",
    )?
    .execute(params![id, UNSAVED, Millis::now().0])?;
    Ok(())
}

/// Keep only the receipt. Without a body it is neither queued nor shown as undelivered.
pub(crate) fn forget(db: &Transaction<'_>, id: &str) -> Outcome<()> {
    db.prepare_cached("UPDATE prompt SET body = NULL WHERE id = ?1")?.execute([id])?;
    Ok(())
}

/// Put a failed prompt back. Its id is safe to reuse: the agent never had it.
pub(crate) fn requeue(db: &Transaction<'_>, id: &str) -> Outcome<bool> {
    let sql = "UPDATE prompt SET state = 'queued', error = NULL, settled_at = NULL
               WHERE id = ?1 AND state IN ('failed', 'unconfirmed') AND body IS NOT NULL";
    Ok(db.prepare_cached(sql)?.execute([id])? == 1)
}

/// Save the order of the queue.
pub(crate) fn order(db: &Transaction<'_>, ids: &[Arc<str>]) -> Outcome<()> {
    let mut statement = db.prepare_cached("UPDATE prompt SET position = ?2 WHERE id = ?1")?;
    for (position, id) in (1i64..).zip(ids) {
        statement.execute(params![&**id, position])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derived_ids_are_valid_and_stable() {
        let id = derived_id(["12", "send-1"]);
        check_id(&id).unwrap();
        assert_eq!(id, derived_id(["12", "send-1"]));
        assert_ne!(id, derived_id(["1", "2send-1"]));
        for bad in ["", "x", "0B0E3F4E-0000-4000-8000-000000000001", "../../../etc/passwd"] {
            assert!(check_id(bad).is_err(), "{bad}");
        }
        check_id(&base::uuid()).unwrap();
    }
}
