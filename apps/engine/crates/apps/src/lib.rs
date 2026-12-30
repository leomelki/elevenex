//! Apps with windows that agents start for a task: a desktop program they are
//! working on, or an Android device. People see and use them from anywhere.
//!
//! Each run has a *helper*, a small native program that is started with it and
//! ends with it. The helper starts the app in a process tree of its own. As long
//! as somebody looks, it also makes a video of the app's windows and passes on
//! what they do with mouse and keyboard.
//!
//! ```text
//!  agent ── start ──► Apps ──► Run ──► helper ──► app and all it starts
//!                               │        │ pictures, already encoded
//!  person ── Viewer ◄── Screen ◄┴────────┘
//!               └──────── input ────────►
//! ```
//!
//! A run is on record before anything is started, so a repeated request finds
//! the first one, and one that ended with the engine says so (`lost`).

mod android;
mod apps;
mod input;
mod journal;
mod launch;
mod output;
mod problem;
mod run;
mod screen;
mod system;
mod wire;

pub use apps::{Apps, Asking, Later, Options, Row, World};
pub use input::Input;
pub use journal::State;
pub use launch::{Display, Launch, What};
pub use output::Printed;
pub use problem::Problem;
pub use screen::{Packet, Refusal, Sight, View, Viewer};
pub use system::{Program, System};
pub use wire::HEADER;
