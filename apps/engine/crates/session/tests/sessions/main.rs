//! Conversations as their callers see them, with a scripted agent and a real
//! database.
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "a test fails by panicking")]

mod delegation;
mod fake;
mod inbox;
mod lifetime;
mod managed;
mod prompts;
mod recovery;
mod rows;
mod settings;
mod storm;
mod turns;
mod world;
