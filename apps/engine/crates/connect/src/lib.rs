//! Elevenex Connect for access-only viewers and servers.
//!
//! Use [Login] and [Viewer] in a native app. The owner supplies a system
//! browser, OS vault and watch lifetime. No viewer publishes a host.
//!
//! The devices of a person reach each other without addresses, open ports or
//! SSH: both connect to a service that brings them together. A server joins the
//! account of its user once (`join`) and is then there for the other devices
//! (`serve`). Whoever is let in gets the bridge of the engine, as over SSH.
//!
//! What must hold, whatever the service does:
//!
//! - nobody comes in who was not approved by a device that a person had in hand:
//!   the list of devices is a chain of signatures from the first one
//!   ([`identity`], [`directory`]);
//! - not one byte of an engine passes before the other end has proved to be the
//!   device of the list ([`relay`]);
//! - the service sees who talks to whom and how much, and nothing else.
//!
//! Desktops do the same in `apps/desktop/src/connect`, with their keychain.

mod directory;
mod identity;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod join;
mod login;
mod relay;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod serve;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod session;
mod viewer;

pub use directory::{Directory, Entry, Host};
pub use identity::{Identity, comparison, pairing_code, root_of};
pub use login::{Login, LoginIssue};
pub use relay::{REVOKED, Relay, Socket, bytes};
pub use remote::{EngineLink, Ready};
pub use viewer::{Device, Viewer};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub use {
    join::{Ask, approve, join, leave},
    relay::greet,
    serve::{Guest, serve},
    session::Store,
};

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Session {
    pub identity: Identity,
    /// Opens the service, and only that.
    pub token: String,
    pub account: String,
    /// The first device of the account, seen when this one joined.
    pub root: String,
}

/// Whose process this is.
#[cfg(all(unix, not(any(target_os = "android", target_os = "ios"))))]
pub fn user() -> std::io::Result<u32> {
    use std::os::unix::fs::MetadataExt;
    // The kernel gives a process its own entry.
    std::fs::metadata("/proc/self").map(|entry| entry.uid())
}
