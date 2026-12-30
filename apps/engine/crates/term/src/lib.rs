//! Terminals for people and for agents.
//!
//! A [`Terminals`] owns every pseudo terminal of the engine. People see one
//! through a [`Viewer`], which any number of windows can have at once and which
//! survives a reload without losing or repeating a byte. Agents use the same
//! terminals by handle: see `agent`.
//!
//! ```text
//!  program ─► pty ─► history (raw output, screen on demand) ─► viewers
//!     ▲               └► signals ─► commands, title, answers     agents
//!     └──────────────────────── input ◄───────────────────────────┘
//! ```

mod agent;
mod commands;
mod history;
mod journal;
mod os;
mod pty;
mod scripts;
mod services;
mod shell;
mod signals;
mod terminal;
mod terminals;
mod viewer;
mod vt;

pub use agent::{Actor, LastCommand, Look, Page, Program, ReadRequest, RunRequest, RunRow, Until};
pub use commands::{Command, CommandPage};
pub use scripts::{Script, scripts};
pub use services::{Protocol, Service};
pub use shell::{Integration, Profile};
pub use terminal::{AgentRow, Keyboard, RunState, Status, TerminalId, TerminalRow};
pub use terminals::{Create, PER_TASK, TerminalList, Terminals};
pub use viewer::{Frame, Message, Viewer};
pub use vt::{Position, Size, View};

#[cfg(test)]
mod tests;

pub(crate) use vt::{Act, Conpty, Csi, Parser, Query, SCROLLBACK, Screen};
