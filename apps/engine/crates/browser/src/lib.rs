//! Browsers of tasks: agents run Playwright code in them, people look and click.
//!
//! There are two places where the browser of a task can be. The desktop has one
//! made of its own pages, and takes jobs over a [`Desk`]. Where no desktop
//! offers one, a Node program started on first use, the *host*
//! (`apps/browser-host`), drives a Chromium in the background, which a remote
//! desktop shows through a [`Viewer`].
//!
//! ```text
//!  agent ── run ──► Browsers ─┬─ Desk ──► desktop ──► its own pages
//!                             └─ Host ──► browser-host ──► Chromium
//!  person ── Viewer ─────────────┘   pixels and input pass unread
//! ```
//!
//! Code is handed over at most once. When the other side is gone before it said
//! how the code ended, the caller hears that the outcome is unknown.

mod browsers;
mod delivery;
mod desk;
#[cfg(target_os = "linux")]
mod fetch;
#[cfg(target_os = "linux")]
pub mod helper;
mod host;
mod outcome;
mod process;
mod requests;
pub mod runtime;
mod trial;
mod view;

pub use browsers::{Browsers, Later, Limits, Options, World};
pub use delivery::Source;
pub use desk::Desk;
pub use host::Program;
pub use outcome::{Failure, Outcome, Picture, Place};
pub use requests::{Asked, Request, Status};
pub use trial::try_out;
pub use view::{Packet, Viewer};

/// What an agent has to know before it writes code.
pub const GUIDE: &str = include_str!("guide.md");
