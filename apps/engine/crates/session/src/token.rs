//! Bearer tokens that tie an agent's tool calls to its conversation.
//!
//! Only the digest is kept, for the lifetime of the agent. No agent is
//! reattached on recovery, so a previous run can never authorize a tool call.

use crate::hub::Hub;
use base::{SessionId, digest_hex};

fn digest(token: &str) -> String {
    digest_hex([token.as_bytes()])
}

pub(crate) fn mint(hub: &Hub, session: SessionId) -> String {
    let token = base::hex_token(32);
    let key = digest(&token);
    let mut tokens = hub.tokens.lock();
    tokens.retain(|_, owner| *owner != session);
    tokens.insert(key, session);
    token
}

pub(crate) fn resolve(hub: &Hub, token: &str) -> Option<SessionId> {
    let key = digest(token);
    hub.tokens.lock().get(&key).copied()
}

pub(crate) fn revoke(hub: &Hub, session: SessionId) {
    hub.tokens.lock().retain(|_, owner| *owner != session);
}
