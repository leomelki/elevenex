//! Using the engine of another machine.
//!
//! ```text
//!  desktop ══ SSH or Connect ══ bridge ── socket or pipe ── engine
//!             one connection      │
//!             with many channels  └── servers of tasks, websites
//! ```
//!
//! A desktop brings the engine it was built with, one file, and starts it there
//! as a *bridge* (`elevenex-engine bridge`). The bridge finds the engine that
//! runs, or starts one, and carries the desktop's connections to it. It says no
//! word of its own to the engine about them: the desktop speaks HTTP with the
//! engine as it does at home. The engine goes on when the bridge ends.
//!
//! Desktops of different versions can use one machine at the same time:
//!
//! - each brings its own version, and they lie beside each other ([`home`]);
//! - one engine runs, because there is one database. It never makes place for an
//!   older one;
//! - whoever speaks its [`PROTOCOL`] uses it as it is, and a newer version takes
//!   over when nobody uses it;
//! - whoever does not is told what it is waiting for, and a person can decide
//!   not to wait.

#[cfg(unix)]
mod agent;
mod bridge;
mod destination;
#[cfg_attr(windows, path = "earlier_windows.rs")]
mod earlier;
mod frame;
mod home;
mod key;
mod mux;
mod outbox;
mod pace;
mod reach;
mod remove;
mod start;

pub use bridge::{Wanted, describe, run};
pub use home::{Home, PROGRAM, Version};
pub use key::{Key, is_hex, is_token, receive};
pub use reach::{About, Io, Place, Stream, UPGRADE, Usage};
pub use remove::remove;

/// What desktops and engines say to each other. Add one whenever a desktop of
/// the version before could not work with this engine any more, or the other way
/// round. `ENGINE_PROTOCOL` in `apps/desktop/src/remote/release.ts` is the same.
pub const PROTOCOL: u32 = 1;
