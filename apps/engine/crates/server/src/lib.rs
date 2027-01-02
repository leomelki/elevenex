//! The engine as one running thing.
//!
//! [`Engine::start`] opens the database, connects the crates with each other
//! (`glue`) and serves them over HTTP (`web` for the rules, `routes` for the
//! surface). [`Engine::close`] ends everything in the opposite order.
//!
//! ```text
//!  listen ─► web::entry ─► web::route::Table ─► routes ─► work, session, chat, …
//!             who, may they, how long            │
//!                                                └─ one table, in routes/mod.rs
//! ```

mod app;
mod config;
mod engine;
mod glue;
mod leads;
mod listen;
mod lock;
pub mod log;
mod routes;
#[cfg(target_os = "linux")]
pub mod service;
mod start;
mod web;

pub use config::{Config, built_at, built_from, try_browser};
pub use engine::Engine;
