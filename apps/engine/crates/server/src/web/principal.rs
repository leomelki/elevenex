//! Who is asking.

use super::clients::Client;
use crate::config::Key;
use base::SessionId;
use http::{HeaderMap, header};
use std::sync::Arc;

pub const KEY: &str = "x-elevenex-key";

/// Resolved once for every request, before anything else looks at it.
#[derive(Clone)]
pub enum Principal {
    /// Somebody without a credential. May ask whether the engine is up.
    Anyone,
    /// The desktop's main process.
    Native,
    /// One window or phone.
    Client(Arc<Client>),
    /// The agent of one conversation.
    Agent(SessionId),
}

impl Principal {
    /// `Native` only with the key. How the request arrived proves nothing:
    /// agents run as the same user and reach every socket the desktop reaches.
    pub fn of_machine(key: &Key, headers: &HeaderMap) -> Self {
        // A page in a browser cannot leave these out. The desktop never sends them.
        if headers.contains_key(header::ORIGIN) || headers.contains_key("sec-fetch-site") {
            return Self::Anyone;
        }
        let mut offered = headers.get_all(KEY).iter();
        match (offered.next(), offered.next()) {
            (Some(offered), None) if key.opens(offered.as_bytes()) => Self::Native,
            _ => Self::Anyone,
        }
    }
}
