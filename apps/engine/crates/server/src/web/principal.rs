//! Who is asking.

use super::clients::Client;
use base::SessionId;
use http::{HeaderMap, header};
use remote::Key;
use std::sync::Arc;

pub const KEY: &str = "x-elevenex-key";

/// What the connection of a request says about it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Way {
    /// Over loopback, where anybody on the machine can connect.
    Open,
    /// It began with a proof of the key.
    Greeted,
    /// To the port of a server where agents have their tools. Other users of the
    /// machine reach it as well, so there is nothing else.
    Tools,
}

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
    /// `Native` only with the key, in this request or in the greeting its
    /// connection began with. Where it came in proves nothing: agents run as the
    /// same user and reach every socket the desktop reaches.
    pub fn of_machine(key: &Key, way: Way, headers: &HeaderMap) -> Self {
        // A page in a browser cannot leave these out. The desktop never sends them.
        if headers.contains_key(header::ORIGIN) || headers.contains_key("sec-fetch-site") {
            return Self::Anyone;
        }
        if way == Way::Greeted {
            return Self::Native;
        }
        let mut offered = headers.get_all(KEY).iter();
        match (offered.next(), offered.next()) {
            (Some(offered), None) if key.opens(offered.as_bytes()) => Self::Native,
            _ => Self::Anyone,
        }
    }
}
