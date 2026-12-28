//! Bearer tokens that tie an agent's tool calls to its conversation.
//!
//! One per running agent. Only the digest is kept, so nobody can read a token
//! from the database, and it dies with the agent it was made for.

use crate::hub::Hub;
use base::{Millis, Result, SessionId, digest_hex};
use store::{OptionalExtension, params};

fn digest(token: &str) -> String {
    digest_hex([token.as_bytes()])
}

pub(crate) async fn mint(hub: &Hub, session: SessionId) -> Result<String> {
    let token = base::hex_token(32);
    let key = digest(&token);
    let row = key.clone();
    hub.store
        .write(move |db| {
            db.prepare_cached("DELETE FROM agent_token WHERE session_id = ?1")?
                .execute([session.get()])?;
            db.prepare_cached(
                "INSERT INTO agent_token (digest, session_id, created_at) VALUES (?1, ?2, ?3)",
            )?
            .execute(params![row, session.get(), Millis::now().0])?;
            Ok(())
        })
        .await?;
    let mut tokens = hub.tokens.lock();
    tokens.retain(|_, owner| *owner != session);
    tokens.insert(key, session);
    Ok(token)
}

/// Whose token this is. Memory answers for every agent of this engine run; the
/// database for one that outlived an earlier run.
pub(crate) async fn resolve(hub: &Hub, token: &str) -> Result<Option<SessionId>> {
    let key = digest(token);
    if let Some(session) = hub.tokens.lock().get(&key) {
        return Ok(Some(*session));
    }
    let found = hub.store.read(move |db| {
        Ok(db
            .prepare_cached("SELECT session_id FROM agent_token WHERE digest = ?1")?
            .query_row([key], |row| row.get(0))
            .optional()?)
    });
    Ok(found.await?.map(SessionId::from_row))
}

pub(crate) async fn revoke(hub: &Hub, session: SessionId) {
    hub.tokens.lock().retain(|_, owner| *owner != session);
    let gone = hub.store.write(move |db| {
        db.prepare_cached("DELETE FROM agent_token WHERE session_id = ?1")?
            .execute([session.get()])?;
        Ok(())
    });
    if let Err(error) = gone.await {
        tracing::error!(%session, ?error, "could not revoke an agent's token");
    }
}
