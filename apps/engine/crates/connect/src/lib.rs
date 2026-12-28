//! Elevenex Connect on a Linux server.
//!
//! The devices of a person reach each other without addresses, open ports or
//! SSH: both connect to a service that brings them together. A server joins the
//! account of its user once ([`join`]) and is then there for the other devices
//! ([`serve`]). Whoever is let in gets the bridge of the engine, as over SSH.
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
mod join;
mod relay;
mod serve;
mod session;

pub use directory::Directory;
pub use identity::{Identity, comparison, pairing_code, root_of};
pub use join::{Ask, approve, join, leave};
pub use relay::{Relay, bytes, greet};
pub use serve::{Guest, serve};
pub use session::{Session, Store};

/// Whose process this is.
#[cfg(unix)]
pub fn user() -> std::io::Result<u32> {
    use std::os::unix::fs::MetadataExt;
    // The kernel gives a process its own entry.
    std::fs::metadata("/proc/self").map(|entry| entry.uid())
}
